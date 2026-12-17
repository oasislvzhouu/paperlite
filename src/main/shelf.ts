/** 书架相关的数据读写：论文列表（带元数据与分类）、分类、论文元数据、讨论记录 */
import type { Category, ChatMessage, ChatSummary, PaperMeta, ShelfItem } from '../shared/types'
import { getDb } from './db'
import { journalInfoFor, issnKeys } from './journal'

const META_COLS = [
  'doi', 'title', 'title_zh', 'title_en', 'journal', 'issn', 'issns', 'publisher', 'year', 'authors', 'is_oa', 'oa_url',
  'abstract', 'keywords', 'impact_factor', 'jcr_quartile', 'cas_zone', 'zone_tags', 'cited_by', 'field', 'summary',
  'lookup_status', 'lookup_error', 'lookup_at', 'summary_at'
] as const
type MetaCol = (typeof META_COLS)[number]
export type MetaPatch = Partial<Record<MetaCol, unknown>>

/** 存成 JSON 字符串的那几列 */
const JSON_COLS = ['authors', 'keywords', 'zone_tags', 'issns'] as const
interface MetaRow extends Omit<PaperMeta, (typeof JSON_COLS)[number] | 'is_oa' | 'busy' | 'journalInfo'> {
  authors: string | null
  keywords: string | null
  zone_tags: string | null
  issns: string | null
  is_oa: number | null
}

const parseList = (s: string | null): string[] => {
  try {
    const v = JSON.parse(s ?? '[]') as unknown
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []
  } catch {
    return []
  }
}

const rowToMeta = (row: MetaRow): PaperMeta => ({
  ...row,
  authors: parseList(row.authors),
  keywords: parseList(row.keywords),
  zone_tags: parseList(row.zone_tags),
  // 升级前导入的论文只有一列 issn
  issns: parseList(row.issns).length > 0 || !row.issn ? parseList(row.issns) : issnKeys([row.issn]),
  is_oa: row.is_oa === null ? null : row.is_oa !== 0
})

/** 期刊指标按 ISSN 现合成后挂上去（不存库） */
export const withJournal = (m: PaperMeta): PaperMeta =>
  m.issns.length > 0 ? { ...m, journalInfo: journalInfoFor(m.issns, m.journal) } : m

const toDb = (v: unknown): string | number | null => {
  if (v === null) return null
  if (Array.isArray(v)) return JSON.stringify(v)
  if (typeof v === 'boolean') return v ? 1 : 0
  return v as string | number
}

/* ── 书架 ── */

export function listShelf(): ShelfItem[] {
  const db = getDb()
  const metas = new Map<number, PaperMeta>()
  for (const row of db.prepare('SELECT * FROM paper_meta').all() as MetaRow[]) metas.set(row.reading_id, withJournal(rowToMeta(row)))
  const cats = new Map<number, number[]>()
  for (const r of db.prepare('SELECT reading_id, category_id FROM reading_categories ORDER BY category_id').all() as Array<{
    reading_id: number
    category_id: number
  }>) {
    const list = cats.get(r.reading_id) ?? []
    list.push(r.category_id)
    cats.set(r.reading_id, list)
  }
  const rows = db
    .prepare(`SELECT * FROM readings ORDER BY (last_opened_at IS NULL), last_opened_at DESC, added_at DESC`)
    .all() as ShelfItem[]
  return rows.map((r) => ({ ...r, meta: metas.get(r.id) ?? null, categoryIds: cats.get(r.id) ?? [] }))
}

export function getMeta(readingId: number): PaperMeta | null {
  const row = getDb().prepare('SELECT * FROM paper_meta WHERE reading_id = ?').get(readingId) as MetaRow | undefined
  return row ? withJournal(rowToMeta(row)) : null
}

/** 更新（或补建）一篇论文的元数据，只动给出的字段 */
export function updateMeta(readingId: number, patch: MetaPatch): PaperMeta {
  const db = getDb()
  db.prepare('INSERT OR IGNORE INTO paper_meta (reading_id) VALUES (?)').run(readingId)
  const keys = META_COLS.filter((k) => patch[k] !== undefined)
  if (keys.length > 0) {
    db.prepare(`UPDATE paper_meta SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE reading_id = ?`).run(
      ...keys.map((k) => toDb(patch[k])),
      readingId
    )
  }
  return getMeta(readingId) as PaperMeta
}

/** 还没有元数据、或上次没查成的论文 id */
export function pendingMetaIds(): number[] {
  return (
    getDb()
      .prepare(
        `SELECT r.id FROM readings r LEFT JOIN paper_meta m ON m.reading_id = r.id
         WHERE m.reading_id IS NULL OR m.lookup_status IN ('pending', 'offline', 'failed')`
      )
      .all() as Array<{ id: number }>
  ).map((r) => r.id)
}

/** 查过元数据、但标题翻译或简介还缺的论文 id（上次没配模型或中途失败，启动后补做） */
export function aiPendingIds(): number[] {
  return (
    getDb()
      .prepare(
        `SELECT reading_id FROM paper_meta
         WHERE lookup_status != 'offline' AND (title_zh IS NULL OR title_en IS NULL OR summary IS NULL)`
      )
      .all() as Array<{ reading_id: number }>
  ).map((r) => r.reading_id)
}

/** 移出书架时把挂在阅读记录上的数据一并清掉（译文按原文哈希存，是共用的，不动） */
export function deleteReadingExtras(readingId: number): void {
  const db = getDb()
  const tx = db.transaction((id: number) => {
    db.prepare('DELETE FROM chat_messages WHERE chat_id IN (SELECT id FROM chats WHERE reading_id = ?)').run(id)
    for (const t of ['chats', 'paper_meta', 'reading_categories', 'highlights', 'page_parses'])
      db.prepare(`DELETE FROM ${t} WHERE reading_id = ?`).run(id)
  })
  tx(readingId)
}

/* ── 分类 ── */

/** 新建分类时轮流使用的颜色 */
export const CATEGORY_COLORS = ['#8b84ff', '#4f9cf9', '#2fb38a', '#e0a63a', '#e2725b', '#d96bb1', '#46b8d6', '#8f9bb3', '#b58b5a', '#7cc043']

const nextColor = (): string => {
  const n = (getDb().prepare('SELECT COUNT(*) AS c FROM categories').get() as { c: number }).c
  return CATEGORY_COLORS[n % CATEGORY_COLORS.length] ?? CATEGORY_COLORS[0]
}

export function listCategories(): Category[] {
  return getDb().prepare('SELECT * FROM categories ORDER BY position, id').all() as Category[]
}

export function addCategory(name: string): Category {
  const clean = name.trim().slice(0, 40)
  if (!clean) throw new Error('分类名不能为空')
  const db = getDb()
  if (db.prepare('SELECT 1 FROM categories WHERE name = ?').get(clean)) throw new Error('已经有同名的分类了')
  const pos = (db.prepare('SELECT COALESCE(MAX(position), -1) + 1 AS p FROM categories').get() as { p: number }).p
  const info = db
    .prepare('INSERT INTO categories (name, color, position, created_at) VALUES (?, ?, ?, ?)')
    .run(clean, nextColor(), pos, new Date().toISOString())
  return db.prepare('SELECT * FROM categories WHERE id = ?').get(Number(info.lastInsertRowid)) as Category
}

export function updateCategory(id: number, patch: { name?: string; color?: string }): Category | null {
  const db = getDb()
  if (patch.name !== undefined) {
    const clean = patch.name.trim().slice(0, 40)
    if (!clean) throw new Error('分类名不能为空')
    db.prepare('UPDATE categories SET name = ? WHERE id = ?').run(clean, id)
  }
  if (patch.color !== undefined) db.prepare('UPDATE categories SET color = ? WHERE id = ?').run(patch.color, id)
  return (db.prepare('SELECT * FROM categories WHERE id = ?').get(id) as Category | undefined) ?? null
}

/** 删除分类只是取消这个分组，论文本身还在书架上 */
export function deleteCategory(id: number): boolean {
  const db = getDb()
  const tx = db.transaction((cid: number) => {
    db.prepare('DELETE FROM reading_categories WHERE category_id = ?').run(cid)
    db.prepare('DELETE FROM categories WHERE id = ?').run(cid)
  })
  tx(id)
  return true
}

export function setReadingCategories(readingId: number, ids: number[]): void {
  const db = getDb()
  const tx = db.transaction(() => {
    db.prepare('DELETE FROM reading_categories WHERE reading_id = ?').run(readingId)
    const ins = db.prepare('INSERT OR IGNORE INTO reading_categories (reading_id, category_id) VALUES (?, ?)')
    for (const cid of [...new Set(ids)]) ins.run(readingId, Number(cid))
  })
  tx()
}

/* ── 讨论记录 ── */

const chatTitle = (s: string): string => s.replace(/\s+/g, ' ').trim().slice(0, 40)

const summaryOf = (row: ChatSummary): ChatSummary => ({
  ...row,
  title: row.title || '新对话'
})

export function listChats(readingId: number): ChatSummary[] {
  return (
    getDb().prepare('SELECT * FROM chats WHERE reading_id = ? ORDER BY updated_at DESC, id DESC').all(readingId) as ChatSummary[]
  ).map(summaryOf)
}

export function createChat(readingId: number): ChatSummary {
  const db = getDb()
  const now = new Date().toISOString()
  const info = db.prepare('INSERT INTO chats (reading_id, title, created_at, updated_at) VALUES (?, ?, ?, ?)').run(readingId, '', now, now)
  return db.prepare('SELECT * FROM chats WHERE id = ?').get(Number(info.lastInsertRowid)) as ChatSummary
}

export function deleteChat(id: number): boolean {
  const db = getDb()
  const tx = db.transaction((cid: number) => {
    db.prepare('DELETE FROM chat_messages WHERE chat_id = ?').run(cid)
    db.prepare('DELETE FROM chats WHERE id = ?').run(cid)
  })
  tx(id)
  return true
}

export function listMessages(chatId: number): ChatMessage[] {
  return getDb().prepare('SELECT * FROM chat_messages WHERE chat_id = ? ORDER BY id').all(chatId) as ChatMessage[]
}

/** 存一条消息；对话还没有标题时用第一句提问当标题 */
export function appendMessage(chatId: number, role: 'user' | 'assistant', content: string): ChatMessage {
  const db = getDb()
  const now = new Date().toISOString()
  const info = db.prepare('INSERT INTO chat_messages (chat_id, role, content, created_at) VALUES (?, ?, ?, ?)').run(chatId, role, content, now)
  const chat = db.prepare('SELECT title FROM chats WHERE id = ?').get(chatId) as { title: string } | undefined
  if (role === 'user' && chat && !chat.title) db.prepare('UPDATE chats SET title = ? WHERE id = ?').run(chatTitle(content), chatId)
  db.prepare('UPDATE chats SET updated_at = ? WHERE id = ?').run(now, chatId)
  return { id: Number(info.lastInsertRowid), role, content, created_at: now }
}

/** 删掉某条消息之后的所有消息（让模型重新回答时用） */
export function truncateAfter(chatId: number, messageId: number): void {
  getDb().prepare('DELETE FROM chat_messages WHERE chat_id = ? AND id > ?').run(chatId, messageId)
}
