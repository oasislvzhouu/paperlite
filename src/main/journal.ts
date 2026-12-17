/** 期刊指标：按 ISSN 自动查 LetPub 的公开页面（不用登录、不用密钥），再用用户导入的数据文件补充。
 *
 * 只取页面上不登录就能看到的部分。"最新影响因子"的精确值和 JCR 分区 LetPub 要登录才给，这两样不取
 * （列表页上公开的一位小数可以用；JCR 分区和精确值由用户导入 JCR 数据文件补上）。
 * 两次请求之间至少隔 5 秒，按 ISSN 缓存：查到的和没查到的留 30 天，出错的一天后再试。 */
import { BrowserWindow } from 'electron'
import type { JournalInfo } from '../shared/types'
import { getDb } from './db'
import { issnKey, nameKey, type JcrKind } from './jcr-files'
import { mergeJournal, type CacheRow, type FileRow, type LetPubCache } from './journal-merge'
import { HttpFail, Offline, UA, bodyText, fetchAny } from './net'
import { parseLetPubDetail, parseLetPubSearch, type LetPubDetail, type LetPubSearchRow } from './letpub-parse'

const BASE = 'https://www.letpub.com.cn/index.php'
/** 检索要写带连字符的 ISSN："00189456" 检索不到，"0018-9456" 才行 */
const prettyIssn = (k: string): string => `${k.slice(0, 4)}-${k.slice(4)}`
const searchUrl = (issn: string): string => `${BASE}?page=journalapp&view=search&searchname=&searchissn=${prettyIssn(issn)}`
const detailUrl = (id: number): string => `${BASE}?journalid=${id}&page=journalapp&view=detail`

/** 两次请求之间的最小间隔 */
const GAP = 5000
/** 详情页有 400 多 KB，网络慢时给足时间 */
const PAGE_TIMEOUT = 25_000
const FRESH_OK = 30 * 86400_000
const FRESH_ERR = 86400_000
/** 一次启动最多补查多少本期刊（升级前导入的论文没有查过） */
const STARTUP_BUDGET = 30

/* ── 读 ── */

interface RawCache {
  issn: string
  status: 'ok' | 'not_found' | 'error'
  data: string | null
  error: string | null
  fetched_at: string
}

const parseJson = <T>(s: string | null): T | null => {
  try {
    return s ? (JSON.parse(s) as T) : null
  } catch {
    return null
  }
}

const toCacheRow = (r: RawCache): CacheRow => ({
  status: r.status,
  data: parseJson<LetPubCache>(r.data),
  error: r.error,
  fetched_at: r.fetched_at
})

/** 这几个 ISSN 里任意一个的缓存；查到过的优先 */
const cacheRow = (issns: string[]): CacheRow | null => {
  if (issns.length === 0) return null
  const stmt = getDb().prepare('SELECT * FROM journal_cache WHERE issn = ?')
  const found = issns.map((i) => stmt.get(i) as RawCache | undefined).filter((r): r is RawCache => !!r)
  return found.length ? toCacheRow(found.find((r) => r.status === 'ok') ?? (found[0] as RawCache)) : null
}

const fileRows = (keys: string[]): FileRow[] => {
  const db = getDb()
  const out: FileRow[] = []
  for (let i = 0; i < keys.length; i += 300) {
    const chunk = keys.slice(i, i + 300)
    const stmt = db.prepare(`SELECT key, kind, year, data FROM journal_rows WHERE key IN (${chunk.map(() => '?').join(',')})`)
    for (const r of stmt.all(...chunk) as Array<{ key: string; kind: JcrKind; year: string; data: string }>) {
      const data = parseJson<unknown>(r.data)
      if (data !== null) out.push({ key: r.key, kind: r.kind, year: r.year, data })
    }
  }
  return out
}

/** 一篇论文的期刊指标：缓存 + 导入的文件，现合成（不存） */
export function journalInfoFor(issns: string[], journalName: string | null): JournalInfo {
  const nk = nameKey(journalName)
  const rows = fileRows([...issns, ...(nk ? [`name:${nk}`] : [])])
  return mergeJournal(issns, cacheRow(issns), rows, journalName)
}

/* ── 查 ── */

class Miss extends Error {}
class Blocked extends Error {}

let lastRequest = 0
let queue: Promise<unknown> = Promise.resolve()

/** 排队执行，保证两次请求之间至少隔 GAP 毫秒 */
function polite<T>(fn: () => Promise<T>): Promise<T> {
  const task = queue.then(async () => {
    const wait = lastRequest + GAP - Date.now()
    if (wait > 0) await new Promise((r) => setTimeout(r, wait))
    lastRequest = Date.now()
    return fn()
  })
  queue = task.catch(() => undefined)
  return task
}

async function fetchPage(url: string): Promise<string> {
  const t0 = Date.now()
  const res = await fetchAny(url, PAGE_TIMEOUT, { ...UA, accept: 'text/html,application/xhtml+xml' })
  if (!res.ok) throw new HttpFail(res.status, `HTTP ${res.status}`)
  const html = await bodyText(res)
  const what = new URL(url).searchParams.get('searchissn') ? `检索 ${new URL(url).searchParams.get('searchissn')}` : `详情 ${new URL(url).searchParams.get('journalid')}`
  console.log(`[paperlite-journal] ${what} → HTTP ${res.status}，${html.length} 字符，${Date.now() - t0} ms`)
  return html
}

/** 页面不对劲（要登录、被拦截）就停下，不去猜 */
function checkPage(html: string): void {
  const title = /<title>([^<]*)<\/title>/i.exec(html)?.[1] ?? ''
  if (/登陆|登录/.test(title)) throw new Blocked('这个页面 LetPub 要登录才能看')
  if (html.length < 2000) throw new Blocked('LetPub 返回的不是期刊页面')
}

async function fetchJournal(issns: string[]): Promise<LetPubCache> {
  // 按 ISSN 搜不用登录（按刊名搜要）
  let hit: LetPubSearchRow | null = null
  for (const issn of issns) {
    const html = await polite(() => fetchPage(searchUrl(issn)))
    checkPage(html)
    const rows = parseLetPubSearch(html)
    hit = rows.find((r) => issnKey(r.issn) === issn) ?? rows[0] ?? null
    if (hit) break
  }
  if (!hit) throw new Miss('LetPub 上没有这本期刊')
  let detail: LetPubDetail | null = null
  try {
    const html = await polite(() => fetchPage(detailUrl(hit.id)))
    checkPage(html)
    detail = parseLetPubDetail(html)
  } catch (err) {
    // 网络、状态码、要登录：这些是要重试的，照常往上抛；只有页面拿到了却解析不出来，才算详情页这一半没取到
    if (err instanceof Offline || err instanceof HttpFail || err instanceof Blocked) throw err
    // 列表页上的分区、影响因子、收录、OA 已经有了；缺的详情页明天再补
    console.warn(`[paperlite-journal] LetPub 详情页（${hit.id}）解析失败：`, String(err).slice(0, 120))
  }
  return { search: hit, detail }
}

function saveCache(issns: string[], data: LetPubCache | null, status: 'ok' | 'not_found' | 'error', error: string | null): void {
  const db = getDb()
  const keys = new Set(issns)
  // 详情页上的 ISSN、E-ISSN 也记上：别的论文可能只拿到其中一个
  for (const s of [data?.detail?.issn, data?.detail?.eIssn, data?.search?.issn]) {
    const k = issnKey(s)
    if (k) keys.add(k)
  }
  const stmt = db.prepare('INSERT OR REPLACE INTO journal_cache (issn, status, data, error, fetched_at) VALUES (?, ?, ?, ?, ?)')
  const at = new Date().toISOString()
  db.transaction(() => {
    for (const k of keys) stmt.run(k, status, data ? JSON.stringify(data) : null, error, at)
  })()
}

interface IssnRow {
  reading_id: number
  issn: string | null
  issns: string | null
}

const withIssn = (): IssnRow[] =>
  getDb().prepare('SELECT reading_id, issn, issns FROM paper_meta WHERE issn IS NOT NULL OR issns IS NOT NULL').all() as IssnRow[]

/** 这几个 ISSN 对应哪些论文（查完要通知界面刷新） */
const readingsWith = (issns: string[]): number[] => {
  const set = new Set(issns)
  return withIssn()
    .filter((r) => {
      const list = parseJson<string[]>(r.issns) ?? []
      return [...list, r.issn ?? ''].some((i) => set.has(issnKey(i)))
    })
    .map((r) => r.reading_id)
}

/** 通知界面刷新：给 ISSN 就只刷新这些 ISSN 的论文，不给就刷新所有知道期刊的论文 */
export function notifyJournal(issns: string[] | null): void {
  const ids = issns ? readingsWith(issns) : withIssn().map((r) => r.reading_id)
  for (const w of BrowserWindow.getAllWindows()) {
    if (w.isDestroyed()) continue
    for (const id of ids) w.webContents.send('meta:updated', id)
  }
}

/** 这条缓存算不算查完整了：查到且有详情页才算；只有列表页的（详情页解析失败）留一天就再试 */
const complete = (r: CacheRow): boolean => r.status === 'not_found' || (r.status === 'ok' && !!r.data?.detail)

/** 缓存还能不能用 */
const fresh = (r: CacheRow): boolean => Date.now() - Date.parse(r.fetched_at) < (complete(r) ? FRESH_OK : FRESH_ERR)

const inflight = new Map<string, Promise<void>>()

/** 查一本期刊（按它的几个 ISSN）。同一本期刊同时只查一次；缓存没过期就直接返回 */
export function lookupJournal(issns: string[], opts: { refresh?: boolean } = {}): Promise<void> {
  const list = [...new Set(issns.map(issnKey).filter(Boolean))].slice(0, 4)
  if (list.length === 0) return Promise.resolve()
  const key = list.join(',')
  const running = inflight.get(key)
  if (running && !opts.refresh) return running
  const task = run(list, opts).finally(() => inflight.delete(key))
  inflight.set(key, task)
  return task
}

async function run(issns: string[], opts: { refresh?: boolean }): Promise<void> {
  const cached = cacheRow(issns)
  if (!opts.refresh && cached && fresh(cached)) return
  let data: LetPubCache | null = null
  let status: 'ok' | 'not_found' | 'error' = 'ok'
  let error: string | null = null
  try {
    data = await fetchJournal(issns)
  } catch (err) {
    data = null
    if (err instanceof Miss) {
      status = 'not_found'
    } else {
      status = 'error'
      const why = err instanceof HttpFail ? `LetPub 回了 HTTP ${err.status}` : err instanceof Blocked ? err.message : `连不上 LetPub（${String(err).slice(0, 80)}）`
      error = why
      console.warn(`[paperlite-journal] ${issns[0]}：${why}`)
    }
  }
  saveCache(issns, data, status, error)
  console.log(`[paperlite-journal] ${issns[0]} → ${status}${data?.detail ? '' : data ? '（只有列表页，明天再补详情页）' : ''}`)
  notifyJournal(issns)
}

/** 把一串 ISSN（论文元数据里的）规范成去重后的键 */
export const issnKeys = (list: Array<string | null | undefined>): string[] => [...new Set(list.map(issnKey).filter(Boolean))]

/** 升级前导入的论文没有查过期刊指标：挑出还没查的，启动后慢慢补 */
export function startJournalJobs(): void {
  const has = getDb().prepare('SELECT * FROM journal_cache WHERE issn = ?')
  const done = new Set<string>()
  const todo: string[][] = []
  for (const r of withIssn()) {
    const keys = issnKeys([...(parseJson<string[]>(r.issns) ?? []), r.issn])
    // 查完整了的（查到、或者确认没有）不算；出错的和只有一半的再查
    const settled = (k: string): boolean => {
      const row = has.get(k) as RawCache | undefined
      return !!row && row.status !== 'error' && complete(toCacheRow(row))
    }
    if (keys.length === 0 || keys.some((k) => done.has(k) || settled(k))) continue
    keys.forEach((k) => done.add(k))
    todo.push(keys)
  }
  const batch = todo.slice(0, STARTUP_BUDGET)
  if (batch.length > 0) console.log(`[paperlite-journal] 启动补查 ${batch.length} 本期刊（共 ${todo.length} 本没查过）`)
  for (const keys of batch) void lookupJournal(keys)
}
