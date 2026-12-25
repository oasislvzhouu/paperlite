/** 参考文献面板用到的两件事：
 *  1) 把文后参考文献里解析出的条目和书架上的论文对上（已在书架的标出来）
 *  2) 查"引用它的论文"（OpenAlex，按这篇的 DOI 查 cites） */
import { ipcMain } from 'electron'
import { getDb } from './db'
import { getJson, isOffline } from './net'
import { normDoi, normTitle, titleSim } from './dup-core'
import type { CitingEntry, CitingResult } from '../shared/types'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyRec = Record<string, any>

interface LibRow {
  id: number
  doi: string | null
  title: string | null
  title_zh: string | null
}

function libraryRows(): LibRow[] {
  return getDb()
    .prepare(
      `SELECT r.id AS id, m.doi AS doi, COALESCE(m.title, r.title) AS title, m.title_zh AS title_zh
       FROM readings r LEFT JOIN paper_meta m ON m.reading_id = r.id WHERE r.deleted_at IS NULL`
    )
    .all() as LibRow[]
}

/** 把一组条目和书架对上：先比 DOI，再比规范化后的题名（或贴合度 ≥ 0.9 且够长） */
export function matchRefs(entries: Array<{ doi?: string | null; title?: string | null }>): Array<number | null> {
  const rows = libraryRows()
  const byDoi = new Map<string, number>()
  for (const r of rows) {
    const d = normDoi(r.doi)
    if (d && !byDoi.has(d)) byDoi.set(d, r.id)
  }
  const titled = rows
    .map((r) => ({ id: r.id, norm: normTitle(r.title), zh: normTitle(r.title_zh), title: r.title ?? '' }))
    .filter((x) => x.norm.length >= 12)
  return entries.map((e) => {
    const d = normDoi(e.doi)
    if (d && byDoi.has(d)) return byDoi.get(d) as number
    const tn = normTitle(e.title)
    if (tn.length < 12 || !e.title) return null
    for (const x of titled) {
      if (x.norm === tn || x.zh === tn) return x.id
    }
    for (const x of titled) {
      if (titleSim(x.title, e.title) >= 0.9) return x.id
    }
    return null
  })
}

function matchOne(e: { doi?: string | null; title?: string | null }): number | null {
  return matchRefs([e])[0] ?? null
}

export async function citingWorks(readingId: number): Promise<CitingResult> {
  const row = getDb()
    .prepare('SELECT m.doi AS doi FROM readings r LEFT JOIN paper_meta m ON m.reading_id = r.id WHERE r.id = ? AND r.deleted_at IS NULL')
    .get(readingId) as { doi: string | null } | undefined
  const doi = normDoi(row?.doi ?? '')
  if (!doi) return { ok: false, noDoi: true, total: 0, entries: [] }
  const enc = doi.split('/').map(encodeURIComponent).join('/')
  try {
    const work = (await getJson(`https://api.openalex.org/works/doi:${enc}?select=id,cited_by_count`, 15_000)) as AnyRec
    const wid = typeof work.id === 'string' ? (work.id.split('/').pop() ?? '') : ''
    const total = Number(work.cited_by_count ?? 0)
    if (!wid) return { ok: false, error: 'OpenAlex 没认出这篇论文', total: 0, entries: [] }
    if (total === 0) return { ok: true, total: 0, entries: [] }
    const list = (await getJson(
      `https://api.openalex.org/works?filter=cites:${wid}&sort=publication_date:desc&per-page=40&select=id,doi,display_name,publication_year,authorships,primary_location`,
      20_000
    )) as AnyRec
    const rows = (Array.isArray(list.results) ? list.results : []) as AnyRec[]
    const entries: CitingEntry[] = rows.map((w) => {
      const rawDoi = typeof w.doi === 'string' ? w.doi.replace(/^https?:\/\/doi\.org\//i, '') : null
      const authors = Array.isArray(w.authorships)
        ? (w.authorships as AnyRec[]).map((a) => String(a?.author?.display_name ?? '')).filter(Boolean)
        : []
      const authorStr = authors.length > 3 ? `${authors.slice(0, 3).join(', ')} 等` : authors.join(', ')
      const title = String(w.display_name ?? w.title ?? '')
      return {
        title,
        doi: rawDoi,
        year: typeof w.publication_year === 'number' ? String(w.publication_year) : null,
        journal: w.primary_location?.source?.display_name ? String(w.primary_location.source.display_name) : null,
        authors: authorStr,
        readingId: matchOne({ doi: rawDoi, title })
      } as CitingEntry
    })
    return { ok: true, total, entries }
  } catch (err) {
    if (isOffline(err)) return { ok: false, error: '连不上 OpenAlex（断网或代理问题）', total: 0, entries: [] }
    const status = (err as { status?: number }).status
    return { ok: false, error: status === 404 ? 'OpenAlex 没收录这篇论文' : `查询失败：${String(err).slice(0, 120)}`, total: 0, entries: [] }
  }
}

export function registerRefsIpc(): void {
  ipcMain.handle('refs:match', (_e, entries: Array<{ doi?: string | null; title?: string | null }>): Array<number | null> =>
    matchRefs(Array.isArray(entries) ? entries : [])
  )
  ipcMain.handle('refs:citing', (_e, readingId: number): Promise<CitingResult> => citingWorks(readingId))
}
