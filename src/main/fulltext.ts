/** 全文检索：把每篇 PDF 每页的文字提出来存进 page_text，再分词进 FTS5（page_fts）。
 *
 * 分词（学 Zotero 的中文做法）：西文按单词（小写），中文没有空格，按相邻两个字切（重叠二元组）。
 * 查中文词时把词切成二元组做短语查询（"故障 障诊 诊断"），在索引里是相邻的 token，能精确命中原文里的连续子串；
 * 查西文用前缀匹配（bear* 能搜到 bearing）。
 *
 * 取字在后台线程里做（ft-worker），主进程只存结果和查索引。启动后把没索引的论文一篇篇补上。 */
import { join } from 'node:path'
import { Worker } from 'node:worker_threads'
import { getDb } from './db'
import { buildMatch, queryTerms, tokenize } from './ft-core'
import type { FtHit, FtResult, ReadingMeta } from '../shared/types'

export { buildMatch, queryTerms, tokenize } from './ft-core'

/* ── 后台取字 ── */

interface Pending {
  resolve: (v: unknown) => void
  reject: (e: Error) => void
}
let worker: Worker | null = null
const pending = new Map<number, Pending>()
let seq = 0

function spawn(): Worker {
  const w = new Worker(join(__dirname, 'ft-worker.js'))
  w.on('message', (msg: { id?: number; ok?: boolean; result?: unknown; error?: string }) => {
    const p = typeof msg.id === 'number' ? pending.get(msg.id) : undefined
    if (!p) return
    pending.delete(msg.id as number)
    if (msg.ok) p.resolve(msg.result)
    else p.reject(new Error(msg.error ?? '全文取字失败'))
  })
  w.on('exit', (code) => {
    if (worker !== w) return
    worker = null
    for (const p of pending.values()) p.reject(new Error(`全文取字线程已退出（${code}）`))
    pending.clear()
  })
  w.on('error', (err) => console.warn('[paperlite-ft] worker 异常：', err))
  return w
}

function extractPages(path: string): Promise<{ pages: string[] }> {
  const w = worker ?? (worker = spawn())
  return new Promise((resolve, reject) => {
    const id = ++seq
    pending.set(id, { resolve: resolve as (v: unknown) => void, reject })
    try {
      w.postMessage({ id, type: 'extract', path })
    } catch (err) {
      pending.delete(id)
      reject(err instanceof Error ? err : new Error(String(err)))
    }
  })
}

/* ── 建索引 ── */

let running: Promise<void> | null = null
let queuedIds: number[] = []
let progress: { done: number; total: number } = { done: 0, total: 0 }

export const ftProgress = (): { done: number; total: number } => progress

const removeIndex = (readingId: number): void => {
  const db = getDb()
  db.prepare('DELETE FROM page_fts WHERE rowid IN (SELECT id FROM page_text WHERE reading_id = ?)').run(readingId)
  db.prepare('DELETE FROM page_text WHERE reading_id = ?').run(readingId)
  db.prepare('DELETE FROM ft_meta WHERE reading_id = ?').run(readingId)
}

/** 给一篇建全文索引（已经建过会先清掉旧的）。失败时记一条日志，不影响别的论文 */
export async function indexReading(readingId: number): Promise<boolean> {
  const db = getDb()
  const row = db.prepare('SELECT * FROM readings WHERE id = ?').get(readingId) as ReadingMeta | undefined
  if (!row) return false
  let pages: string[]
  try {
    pages = (await extractPages(row.file_path)).pages
  } catch (err) {
    console.warn(`[paperlite-ft] 取字失败（id=${readingId}）：`, String(err).slice(0, 200))
    return false
  }
  const now = new Date().toISOString()
  const insText = db.prepare('INSERT INTO page_text (reading_id, page, text) VALUES (?, ?, ?)')
  const insFts = db.prepare('INSERT INTO page_fts (rowid, tokens) VALUES (?, ?)')
  const insMeta = db.prepare('INSERT OR REPLACE INTO ft_meta (reading_id, pages, chars, indexed_at) VALUES (?, ?, ?, ?)')
  let chars = 0
  db.transaction(() => {
    removeIndex(readingId)
    pages.forEach((text, i) => {
      const clean = text.replace(/\u0000/g, '')
      chars += clean.length
      const info = insText.run(readingId, i + 1, clean)
      const id = Number(info.lastInsertRowid)
      const tokens = tokenize(clean)
      if (tokens) insFts.run(id, tokens)
    })
    insMeta.run(readingId, pages.length, chars, now)
  })()
  return true
}

/** 还没建过索引的论文 id */
export function unindexedIds(): number[] {
  return (
    getDb()
      .prepare(
        `SELECT r.id FROM readings r LEFT JOIN ft_meta m ON m.reading_id = r.id
         WHERE r.deleted_at IS NULL AND m.reading_id IS NULL ORDER BY r.id`
      )
      .all() as Array<{ id: number }>
  ).map((r) => r.id)
}

const indexing = new Set<number>()
const isIndexing = (id: number): boolean => indexing.has(id)

/** 把几篇排进后台队列（去重） */
export function queueIndex(ids: number[]): void {
  const fresh = ids.filter((id) => !queuedIds.includes(id) && !isIndexing(id))
  if (fresh.length === 0) return
  queuedIds.push(...fresh)
  if (!running) {
    progress = { done: 0, total: queuedIds.length }
    running = pump().finally(() => {
      running = null
      progress = { done: 0, total: 0 }
    })
  } else {
    progress = { done: progress.done, total: progress.total + fresh.length }
  }
}

async function pump(): Promise<void> {
  while (queuedIds.length > 0) {
    const id = queuedIds.shift() as number
    indexing.add(id)
    try {
      const ok = await indexReading(id)
      progress = { done: progress.done + 1, total: progress.total }
      if (!ok) console.warn(`[paperlite-ft] 这篇的全文索引没建成（id=${id}）`)
    } finally {
      indexing.delete(id)
    }
    // 每篇之间歇一下，别把 CPU 占满
    await new Promise((r) => setTimeout(r, 50))
  }
}

/** 启动后调用：等一会儿，把还没索引的论文慢慢补上 */
export function startFulltextJobs(): void {
  setTimeout(() => {
    const todo = unindexedIds()
    if (todo.length === 0) return
    console.log(`[paperlite-ft] 后台建全文索引：${todo.length} 篇`)
    queueIndex(todo)
  }, 4000)
}

/* ── 查询 ── */

const SNIPPET_BEFORE = 40
const SNIPPET_AFTER = 90

const ftResult = (partial: Omit<FtResult, 'indexed' | 'totalPapers' | 'building' | 'progress'>): FtResult => {
  const db = getDb()
  const indexed = (
    db.prepare('SELECT COUNT(*) AS c FROM ft_meta m JOIN readings r ON r.id = m.reading_id WHERE r.deleted_at IS NULL').get() as { c: number }
  ).c
  const totalPapers = (db.prepare('SELECT COUNT(*) AS c FROM readings WHERE deleted_at IS NULL').get() as { c: number }).c
  const building = !!running || progress.total > 0
  return { ...partial, indexed, totalPapers, building, progress: building ? { ...progress } : null }
}

/** 全文搜索。中文按二元组短语匹配，西文按前缀；多个词是"都要有"。返回按论文分组的命中页 */
export function searchFulltext(query: string, limit = 80): FtResult {
  const db = getDb()
  const terms = queryTerms(query)
  if (terms.length === 0) return ftResult({ hits: [], total: 0 })
  const ftsTerms = terms.filter((t) => (t.bigrams && t.bigrams.length > 0) || /^[a-z0-9\-']+$/.test(t.term))
  const match = buildMatch(ftsTerms)
  let rows: Array<{ id: number; readingId: number; page: number; text: string }> = []
  try {
    if (match) {
      rows = db
        .prepare(
          `SELECT p.id AS id, p.reading_id AS readingId, p.page AS page, p.text AS text
           FROM page_fts f JOIN page_text p ON p.id = f.rowid
           WHERE page_fts MATCH ? ORDER BY p.reading_id, p.page LIMIT 400`
        )
        .all(match) as typeof rows
    } else {
      // 只有单个汉字这类没法走 FTS 的查询：按 LIKE 找候选页（很少见，慢一点没关系）
      const like = terms[0]!.term
      rows = db
        .prepare(
          `SELECT p.id AS id, p.reading_id AS readingId, p.page AS page, p.text AS text
           FROM page_text p WHERE lower(p.text) LIKE ? ORDER BY p.reading_id, p.page LIMIT 400`
        )
        .all(`%${like}%`) as typeof rows
    }
  } catch (err) {
    console.warn('[paperlite-ft] 查询失败：', String(err).slice(0, 160))
    return ftResult({ hits: [], total: 0 })
  }
  // 多个词都要出现（FTS 的短语只保证大致匹配）
  const lowerTerms = terms.map((t) => t.term)
  const hits: FtHit[] = []
  let total = 0
  for (const r of rows) {
    const lower = r.text.toLowerCase()
    const positions: Array<{ term: string; at: number }> = []
    let all = true
    for (const term of lowerTerms) {
      const at = lower.indexOf(term)
      if (at < 0) {
        all = false
        break
      }
      positions.push({ term, at })
    }
    if (!all) continue
    total++
    if (hits.length >= limit) continue
    // 以最先出现的查询词为中心截一段
    positions.sort((a, b) => a.at - b.at)
    const center = positions[0]!.at
    const from = Math.max(0, center - SNIPPET_BEFORE)
    const to = Math.min(r.text.length, center + SNIPPET_AFTER)
    const snippet = r.text.slice(from, to).replace(/\s+/g, ' ').trim()
    // 在 snippet 里找每个查询词
    const marks: Array<[number, number]> = []
    for (const term of lowerTerms) {
      const re = new RegExp(term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi')
      for (const m of snippet.matchAll(re)) {
        if (m.index !== undefined) marks.push([m.index, m.index + m[0].length])
      }
    }
    hits.push({ readingId: r.readingId, page: r.page, snippet, marks })
  }
  return ftResult({ hits, total })
}

/** 全文索引状态（没搜索时窗口上显示"正在建索引"用） */
export function fulltextStatus(): FtResult {
  return ftResult({ hits: [], total: 0 })
}

/** 重建全部索引（用户手动点"重建索引"） */
export function reindexAll(): void {
  const db = getDb()
  db.prepare('DELETE FROM page_fts').run()
  db.prepare('DELETE FROM page_text').run()
  db.prepare('DELETE FROM ft_meta').run()
  queueIndex(unindexedIds())
}
