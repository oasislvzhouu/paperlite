/** 书架相关的数据读写：论文列表（带元数据与分类）、分类、论文元数据、讨论记录 */
import type { Category, ChatMessage, ChatSummary, MetaEdit, PaperMeta, ShelfItem, TagCount } from '../shared/types'
import { getDb } from './db'
import { journalInfoFor, issnKeys } from './journal'

const META_COLS = [
  'doi', 'title', 'title_zh', 'title_en', 'journal', 'issn', 'issns', 'publisher', 'year', 'pub_date', 'volume', 'issue',
  'pages', 'url', 'pub_type', 'authors', 'is_oa', 'oa_url',
  'abstract', 'keywords', 'impact_factor', 'jcr_quartile', 'cas_zone', 'zone_tags', 'cited_by', 'field', 'summary', 'remarks',
  'edited',
  'lookup_status', 'lookup_error', 'lookup_at', 'summary_at'
] as const
type MetaCol = (typeof META_COLS)[number]
export type MetaPatch = Partial<Record<MetaCol, unknown>>

/** 存成 JSON 字符串的那几列 */
const JSON_COLS = ['authors', 'keywords', 'zone_tags', 'issns', 'edited'] as const
interface MetaRow extends Omit<PaperMeta, (typeof JSON_COLS)[number] | 'is_oa' | 'busy' | 'journalInfo'> {
  authors: string | null
  keywords: string | null
  zone_tags: string | null
  issns: string | null
  edited: string | null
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
  edited: parseList(row.edited),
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

/** 读一批论文（书架上的，或者回收站里的），带上元数据、分类、标签 */
function loadItems(trashed: boolean): ShelfItem[] {
  const db = getDb()
  const rows = db
    .prepare(
      `SELECT * FROM readings WHERE deleted_at IS ${trashed ? 'NOT ' : ''}NULL
       ORDER BY (last_opened_at IS NULL), last_opened_at DESC, added_at DESC`
    )
    .all() as ShelfItem[]
  if (rows.length === 0) return []
  const ids = new Set(rows.map((r) => r.id))
  const metas = new Map<number, PaperMeta>()
  for (const row of db.prepare('SELECT * FROM paper_meta').all() as MetaRow[]) {
    if (ids.has(row.reading_id)) metas.set(row.reading_id, withJournal(rowToMeta(row)))
  }
  const cats = new Map<number, number[]>()
  for (const r of db.prepare('SELECT reading_id, category_id FROM reading_categories ORDER BY category_id').all() as Array<{
    reading_id: number
    category_id: number
  }>) {
    const list = cats.get(r.reading_id) ?? []
    list.push(r.category_id)
    cats.set(r.reading_id, list)
  }
  const tags = new Map<number, string[]>()
  // 手动打的排前面，各自按字母顺序
  for (const r of db
    .prepare('SELECT reading_id, tag FROM reading_tags ORDER BY kind, tag COLLATE NOCASE')
    .all() as Array<{ reading_id: number; tag: string }>) {
    const list = tags.get(r.reading_id) ?? []
    list.push(r.tag)
    tags.set(r.reading_id, list)
  }
  const notes = new Map<number, number>()
  for (const r of db.prepare('SELECT reading_id, COUNT(*) AS c FROM highlights GROUP BY reading_id').all() as Array<{
    reading_id: number
    c: number
  }>)
    notes.set(r.reading_id, r.c)
  return rows.map((r) => ({
    ...r,
    deleted_at: r.deleted_at ?? null,
    meta: metas.get(r.id) ?? null,
    categoryIds: cats.get(r.id) ?? [],
    tags: tags.get(r.id) ?? [],
    notes: notes.get(r.id) ?? 0
  }))
}

export function listShelf(): ShelfItem[] {
  return loadItems(false)
}

/** 回收站里的论文，最近移出的在前 */
export function listTrash(): ShelfItem[] {
  return loadItems(true)
}

/** 某几篇论文（不管在书架上还是回收站里），带上元数据、分类、标签 */
export function loadItemsByIds(ids: number[]): ShelfItem[] {
  const all = [...listShelf(), ...listTrash()]
  const want = new Set(ids)
  return all.filter((r) => want.has(r.id))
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

/** 可以手动改的字段 */
const EDIT_FIELDS = [
  'title', 'title_zh', 'title_en', 'journal', 'publisher', 'year', 'pub_date', 'volume', 'issue', 'pages', 'url', 'doi',
  'pub_type', 'authors', 'keywords', 'abstract', 'remarks'
] as const
const PUB_TYPES = new Set(['journal', 'conference', 'preprint', 'thesis', 'book', 'chapter', 'report', 'software', 'webpage', 'other'])

const cleanText = (v: unknown): string | null => {
  const s = typeof v === 'string' ? v.replace(/\r\n?/g, '\n').trim() : ''
  return s ? s : null
}
const cleanList = (v: unknown): string[] | null => {
  const raw = Array.isArray(v) ? v.map(String) : typeof v === 'string' ? v.split(/[\n;；]+/) : []
  const out = [...new Set(raw.map((s) => s.replace(/\s+/g, ' ').trim()).filter(Boolean))]
  return out.length > 0 ? out : null
}

/** 用户手动改论文信息。改到的字段记进 edited：以后「重新获取论文信息」时不覆盖它们。
 *  doi 规范化成小写、去掉 https://doi.org/ 前缀；空字符串按清空处理 */
export function saveMetaEdit(readingId: number, edits: MetaEdit): PaperMeta | null {
  const before = getMeta(readingId)
  if (!before) return null
  const edited = new Set(before.edited)
  for (const u of edits.unlock ?? []) edited.delete(u)
  const patch: MetaPatch = {}
  for (const k of EDIT_FIELDS) {
    if (!(k in edits)) continue
    const v = edits[k]
    if (k === 'authors' || k === 'keywords') patch[k] = cleanList(v)
    else if (k === 'pub_type') patch[k] = typeof v === 'string' && PUB_TYPES.has(v) ? v : null
    else if (k === 'doi') {
      const d = cleanText(v)
      patch[k] = d ? d.replace(/^https?:\/\/(?:dx\.)?doi\.org\//i, '').replace(/^doi:\s*/i, '').trim().toLowerCase() || null : null
    } else if (k === 'pub_date' || k === 'year') {
      const t = cleanText(v)
      patch[k] = t ? t.replace(/[./]/g, '-') : null
    } else patch[k] = cleanText(v)
    edited.add(k)
  }
  // 改了 DOI 而新 DOI 的刊物数据还没有：保留原样，不动 lookup_status
  return updateMeta(readingId, { ...patch, edited: [...edited] })
}

/** 还没有元数据、或上次没查成的论文 id（回收站里的不算） */
export function pendingMetaIds(): number[] {
  return (
    getDb()
      .prepare(
        `SELECT r.id FROM readings r LEFT JOIN paper_meta m ON m.reading_id = r.id
         WHERE r.deleted_at IS NULL AND (m.reading_id IS NULL OR m.lookup_status IN ('pending', 'offline', 'failed'))`
      )
      .all() as Array<{ id: number }>
  ).map((r) => r.id)
}

/** 查过元数据、但标题翻译或简介还缺的论文 id（上次没配模型或中途失败，启动后补做） */
export function aiPendingIds(): number[] {
  return (
    getDb()
      .prepare(
        `SELECT m.reading_id FROM paper_meta m JOIN readings r ON r.id = m.reading_id
         WHERE r.deleted_at IS NULL AND m.lookup_status != 'offline' AND (m.title_zh IS NULL OR m.title_en IS NULL OR m.summary IS NULL)`
      )
      .all() as Array<{ reading_id: number }>
  ).map((r) => r.reading_id)
}

/** 查过元数据、有 DOI，但还没有卷期页码的论文 id（引文要用；升级前查的论文没有这几项） */
export function biblioMissingIds(): number[] {
  return (
    getDb()
      .prepare(
        `SELECT m.reading_id FROM paper_meta m JOIN readings r ON r.id = m.reading_id
         WHERE r.deleted_at IS NULL AND m.lookup_status = 'ok' AND m.doi IS NOT NULL
           AND m.pages IS NULL AND m.volume IS NULL`
      )
      .all() as Array<{ reading_id: number }>
  ).map((r) => r.reading_id)
}

/* ── 标签 ── */

/** 替换一篇论文的标签。kind 0 是手动打的，1 是来源自动带的 */
export function setReadingTags(readingId: number, tags: string[], kind = 0): void {
  const db = getDb()
  const tx = db.transaction(() => {
    db.prepare('DELETE FROM reading_tags WHERE reading_id = ? AND kind = ?').run(readingId, kind)
    const ins = db.prepare('INSERT OR IGNORE INTO reading_tags (reading_id, tag, kind) VALUES (?, ?, ?)')
    for (const tag of [...new Set(tags.map((t) => t.trim()).filter(Boolean))]) ins.run(readingId, tag.slice(0, 60), kind)
  })
  tx()
}

/** 给几篇论文加标签，已有的不动。返回新加上的个数 */
export function addReadingTags(readingId: number, tags: Array<{ tag: string; kind?: number }>): number {
  const db = getDb()
  const ins = db.prepare('INSERT OR IGNORE INTO reading_tags (reading_id, tag, kind) VALUES (?, ?, ?)')
  return db.transaction(() => {
    let n = 0
    for (const t of tags) {
      const tag = t.tag.trim().slice(0, 60)
      if (tag) n += ins.run(readingId, tag, t.kind ?? 0).changes
    }
    return n
  })()
}

/** 从一篇论文上去掉一个标签 */
export function removeReadingTag(readingId: number, tag: string): number {
  return getDb().prepare('DELETE FROM reading_tags WHERE reading_id = ? AND tag = ?').run(readingId, tag).changes
}

/** 书架上用到的全部标签。手动打的排在前面，各自按字母顺序 */
export function listTags(): TagCount[] {
  return getDb()
    .prepare(
      `SELECT t.tag, MIN(t.kind) AS kind, COUNT(*) AS count FROM reading_tags t
       JOIN readings r ON r.id = t.reading_id WHERE r.deleted_at IS NULL
       GROUP BY t.tag ORDER BY MIN(t.kind), t.tag COLLATE NOCASE`
    )
    .all() as TagCount[]
}

const cleanTag = (s: string): string => s.replace(/[,，、;；]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60)

/** 把一个标签全部改成另一个名字（已经有新名字的论文不重复加）。返回受影响的论文数 */
export function renameTag(oldName: string, newName: string): number {
  const next = cleanTag(newName)
  if (!next) throw new Error('标签名不能为空')
  const db = getDb()
  return db.transaction(() => {
    const ids = (db.prepare('SELECT DISTINCT reading_id FROM reading_tags WHERE tag = ?').all(oldName) as Array<{
      reading_id: number
    }>).map((r) => r.reading_id)
    db.prepare('DELETE FROM reading_tags WHERE tag = ?').run(oldName)
    const ins = db.prepare('INSERT OR IGNORE INTO reading_tags (reading_id, tag, kind) VALUES (?, ?, 0)')
    for (const id of ids) ins.run(id, next)
    return ids.length
  })()
}

/** 删掉一个标签（所有论文上）。返回受影响的论文数 */
export function deleteTag(name: string): number {
  return getDb().prepare('DELETE FROM reading_tags WHERE tag = ?').run(name).changes
}

/** 移出书架时把挂在阅读记录上的数据一并清掉（译文按原文哈希存，是共用的，不动） */
export function deleteReadingExtras(readingId: number): void {
  const db = getDb()
  const tx = db.transaction((id: number) => {
    db.prepare('DELETE FROM chat_messages WHERE chat_id IN (SELECT id FROM chats WHERE reading_id = ?)').run(id)
    for (const t of ['chats', 'paper_meta', 'reading_categories', 'reading_tags', 'zotero_items', 'highlights', 'page_parses', 'reading_log', 'ft_meta'])
      db.prepare(`DELETE FROM ${t} WHERE reading_id = ?`).run(id)
    // 全文索引的 FTS 表按 rowid 对应 page_text.id
    db.prepare('DELETE FROM page_fts WHERE rowid IN (SELECT id FROM page_text WHERE reading_id = ?)').run(id)
    db.prepare('DELETE FROM page_text WHERE reading_id = ?').run(id)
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

/** 给几篇论文加上分类（原有的保留） */
export function addReadingCategories(readingId: number, ids: number[]): void {
  const db = getDb()
  const ins = db.prepare('INSERT OR IGNORE INTO reading_categories (reading_id, category_id) VALUES (?, ?)')
  const tx = db.transaction(() => {
    for (const cid of ids) ins.run(readingId, Number(cid))
  })
  tx()
}

/** 按名字找分类，没有就新建 */
export function ensureCategory(name: string): Category {
  const clean = name.trim().slice(0, 40)
  const found = getDb().prepare('SELECT * FROM categories WHERE name = ?').get(clean) as Category | undefined
  return found ?? addCategory(clean)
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
