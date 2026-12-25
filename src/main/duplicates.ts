/** 查重与合并：找出可能是同一篇的论文（规则见 dup-core.ts），
 *  合并时把被合并那篇的高亮（按文字重新对位到保留那篇的块上）、讨论、分类、标签、阅读记录、
 *  元数据里空着的字段都并到保留的那篇；被合并的那篇移进回收站（30 天内可以找回）。 */
import { getDb } from './db'
import { libraryChanged, trashReading } from './library'
import { getMeta, updateMeta, type MetaPatch } from './shelf'
import { findDuplicateGroups, normDoi, normTitle } from './dup-core'
import type { DupGroup, DupGroupItem, MergeResult, MovedHighlight } from '../shared/types'

/* ── 从数据库取候选、组详情 ── */

export function listDuplicates(): DupGroup[] {
  const db = getDb()
  const rows = db
    .prepare(
      `SELECT r.id AS id, r.title AS rtitle, r.size_bytes AS size_bytes, r.page_count AS page_count, r.last_page AS last_page,
              r.last_opened_at AS last_opened_at, r.added_at AS added_at,
              m.title AS mtitle, m.title_zh AS title_zh, m.doi AS doi, m.year AS year, m.authors AS authors, m.journal AS journal,
              m.pages AS pages, m.lookup_status AS lookup_status
       FROM readings r LEFT JOIN paper_meta m ON m.reading_id = r.id WHERE r.deleted_at IS NULL`
    )
    .all() as Array<Record<string, unknown>>
  const notes = new Map<number, number>()
  for (const h of db.prepare('SELECT reading_id, COUNT(*) AS c FROM highlights GROUP BY reading_id').all() as Array<{
    reading_id: number
    c: number
  }>)
    notes.set(h.reading_id, h.c)

  const items = rows.map((r) => {
    let authors: string[] = []
    try {
      const a = JSON.parse(String(r.authors ?? '[]')) as unknown
      if (Array.isArray(a)) authors = a.filter((x): x is string => typeof x === 'string')
    } catch {
      /* 没有作者 */
    }
    const doi = typeof r.doi === 'string' ? (normDoi(r.doi) ? r.doi : null) : null
    return {
      id: Number(r.id),
      title: (r.mtitle as string | null) ?? (r.rtitle as string | null),
      titleAlt: (r.title_zh as string | null) ?? null,
      doi,
      year: typeof r.year === 'string' ? r.year : null,
      authors,
      journal: (r.journal as string | null) ?? null,
      pages: (r.pages as string | null) ?? null,
      size: Number(r.size_bytes ?? 0),
      pagesCount: r.page_count === null ? null : Number(r.page_count),
      lastPage: Number(r.last_page ?? 1),
      opened: r.last_opened_at !== null && r.last_opened_at !== undefined,
      addedAt: String(r.added_at ?? ''),
      lookupOk: r.lookup_status === 'ok',
      notes: notes.get(Number(r.id)) ?? 0
    }
  })
  const byId = new Map(items.map((x) => [x.id, x]))
  const groups = findDuplicateGroups(items)
  return groups.map((g) => {
    const members = g.map((id) => byId.get(id)!).filter(Boolean)
    // 建议保留哪篇：笔记多的优先，其次读过的、出版信息查到的、文件大的；都一样就留最早加入的
    const score = (m: (typeof members)[number]): number =>
      m.notes * 100 + (m.opened || m.lastPage > 1 ? 20 : 0) + (m.lookupOk ? 5 : 0) + m.size / 1e9
    const keep = [...members].sort((a, b) => score(b) - score(a) || a.addedAt.localeCompare(b.addedAt))[0]
    const detail = members.map((m) => ({
      id: m.id,
      title: m.title ?? '',
      titleAlt: m.titleAlt,
      authors: m.authors,
      journal: m.journal,
      year: m.year,
      doi: m.doi,
      pages: m.pages,
      size_bytes: m.size,
      page_count: m.pagesCount,
      notes: m.notes,
      last_page: m.lastPage,
      opened: m.opened,
      suggested: m.id === keep?.id
    })) as DupGroupItem[]
    // 原因：有相同的 DOI 就是 'doi'，规范化标题相同是 'title'，否则 'similar'
    let reason: DupGroup['reason'] = 'similar'
    const dois = detail.map((d) => normDoi(d.doi)).filter(Boolean)
    const titles = detail.map((d) => normTitle(d.title))
    if (new Set(dois).size < dois.length) reason = 'doi'
    else if (new Set(titles).size < titles.length) reason = 'title'
    return { reason, items: detail.sort((a, b) => Number(b.suggested) - Number(a.suggested)), suggest: keep?.id ?? detail[0]?.id ?? 0 }
  })
}

/* ── 合并 ── */

const FILLABLE = [
  'doi', 'title', 'title_zh', 'title_en', 'journal', 'issn', 'issns', 'publisher', 'year', 'pub_date', 'volume', 'issue', 'pages', 'url',
  'pub_type', 'authors', 'abstract', 'keywords', 'is_oa', 'oa_url', 'cited_by', 'field', 'summary', 'impact_factor', 'jcr_quartile',
  'cas_zone', 'zone_tags'
] as const

const isBlank = (v: unknown): boolean => v === null || v === undefined || (Array.isArray(v) && v.length === 0)

/** 把 otherIds 这些论文合并到 keepId：高亮（moved 里给出的那些按新位置挪过去）、讨论、分类、标签、
 *  阅读记录、Zotero 对应关系、元数据里空着的字段；合并完的论文移进回收站 */
export function mergeReadings(keepId: number, otherIds: number[], moved: MovedHighlight[]): MergeResult {
  const db = getDb()
  const keep = getMeta(keepId)
  if (!keep) return { ok: false, error: '要保留的那篇不在书架上', movedHighlights: 0, lostHighlights: 0, movedChats: 0, trashed: [] }
  const others = otherIds.filter((id) => id !== keepId && db.prepare('SELECT 1 FROM readings WHERE id = ? AND deleted_at IS NULL').get(id))
  if (others.length === 0) return { ok: false, error: '没有要合并进来的论文', movedHighlights: 0, lostHighlights: 0, movedChats: 0, trashed: [] }

  let movedHighlights = 0
  let lostHighlights = 0
  let movedChats = 0
  const trashed: number[] = []

  const tx = db.transaction(() => {
    const updHl = db.prepare('UPDATE highlights SET reading_id = ?, block_index = ?, start_offset = ?, end_offset = ? WHERE id = ? AND reading_id = ?')
    const movedIds = new Set(moved.map((m) => m.hlId))
    for (const other of others) {
      for (const m of moved) {
        if (!Number.isInteger(m.block_index) || m.block_index < 0 || m.start < 0 || m.end <= m.start) continue
        const r = updHl.run(keepId, m.block_index, m.start, m.end, m.hlId, other)
        movedHighlights += r.changes
      }
      // 没搬走的高亮留在回收站里的原篇上（没有丢，放回来还能看到）
      const left = db.prepare('SELECT id FROM highlights WHERE reading_id = ?').all(other) as Array<{ id: number }>
      lostHighlights += left.filter((h) => !movedIds.has(h.id)).length

      // 讨论记录
      movedChats += db.prepare('UPDATE chats SET reading_id = ? WHERE reading_id = ?').run(keepId, other).changes

      // 分类、标签
      db.prepare('INSERT OR IGNORE INTO reading_categories (reading_id, category_id) SELECT ?, category_id FROM reading_categories WHERE reading_id = ?').run(keepId, other)
      db.prepare('INSERT OR IGNORE INTO reading_tags (reading_id, tag, kind) SELECT ?, tag, kind FROM reading_tags WHERE reading_id = ?').run(keepId, other)

      // 阅读记录：同一天的时长加起来
      for (const row of db.prepare('SELECT day, seconds FROM reading_log WHERE reading_id = ?').all(other) as Array<{ day: string; seconds: number }>) {
        db.prepare(
          `INSERT INTO reading_log (day, reading_id, seconds) VALUES (?, ?, ?)
           ON CONFLICT(day, reading_id) DO UPDATE SET seconds = seconds + excluded.seconds`
        ).run(row.day, keepId, row.seconds)
      }
      db.prepare('DELETE FROM reading_log WHERE reading_id = ?').run(other)

      // Zotero 对应关系：挪过来，重复的忽略
      try {
        db.prepare(
          'INSERT OR IGNORE INTO zotero_items (library_id, item_key, reading_id, imported_at) SELECT library_id, item_key, ?, imported_at FROM zotero_items WHERE reading_id = ?'
        ).run(keepId, other)
        db.prepare('DELETE FROM zotero_items WHERE reading_id = ?').run(other)
      } catch {
        /* 老库还没这张表也无妨 */
      }

      // 元数据：保留那篇空着的字段从这篇补上（用户手动改过的字段不动）
      const om = getMeta(other)
      if (om) {
        const cur = getMeta(keepId) as NonNullable<ReturnType<typeof getMeta>>
        const edited = new Set(cur.edited)
        const patch: MetaPatch = {}
        const curRec = cur as unknown as Record<string, unknown>
        const oRec = om as unknown as Record<string, unknown>
        for (const k of FILLABLE) {
          if (!edited.has(k) && isBlank(curRec[k]) && !isBlank(oRec[k])) patch[k] = oRec[k]
        }
        // 备注：两边都有就接在后面
        if (!edited.has('remarks') && om.remarks) {
          patch.remarks = cur.remarks && cur.remarks.trim() ? `${cur.remarks.trim()}\n\n${om.remarks.trim()}` : om.remarks
        }
        if (cur.lookup_status !== 'ok' && om.lookup_status === 'ok') {
          patch.lookup_status = 'ok'
          patch.lookup_error = null
        }
        if (Object.keys(patch).length > 0) updateMeta(keepId, patch)
      }
    }
  })
  try {
    tx()
  } catch (err) {
    console.warn('[paperlite-dups] 合并失败：', String(err).slice(0, 200))
    return { ok: false, error: `合并失败：${String(err).slice(0, 120)}`, movedHighlights: 0, lostHighlights: 0, movedChats: 0, trashed: [] }
  }
  for (const other of others) {
    if (trashReading(other)) trashed.push(other)
  }
  libraryChanged()
  return { ok: true, movedHighlights, lostHighlights, movedChats, trashed }
}
