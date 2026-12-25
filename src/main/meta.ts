/**
 * 论文元数据：从 PDF 里认出 DOI 和标题，联网查 Crossref / OpenAlex，再用 AI 写标题翻译和简介。
 *
 * 查询顺序：DOI → Crossref（题目、期刊、作者、年份、被引）+ OpenAlex（开放获取、摘要、关键词、学科）；
 * 没有 DOI 或对不上时，拿标题去 OpenAlex、Crossref 搜。期刊的分区、影响因子另走一路（见 journal.ts）：
 * 拿期刊的 ISSN 去 LetPub 的公开页面查，再并上用户导入的数据文件；配了 EasyScholar 密钥的还能补 JCR 分区。
 * 连不上时记为 offline，下次启动再查。
 */
import { BrowserWindow, ipcMain } from 'electron'
import { readFileSync } from 'node:fs'
import type { PaperMeta, PubType } from '../shared/types'
import { aiChat, extractJson } from './ai'
import { resolveReadingById } from './db'
import { readPdfHints, type PdfHints } from './pdf-hints'
import { lookupJournal, issnKeys, startJournalJobs } from './journal'
import { AnyRec, HttpFail, Offline, fetchAny, getJson, isOffline } from './net'
import { aiPendingIds, biblioMissingIds, getMeta, pendingMetaIds, updateMeta, type MetaPatch } from './shelf'
import { loadSettings, profileFor } from './settings'

const now = (): string => new Date().toISOString()

/* ── 标题比对 ── */

const STOP = new Set(['a', 'an', 'the', 'of', 'for', 'and', 'in', 'on', 'to', 'with', 'by', 'via', 'using', 'based', 'from', 'at', 'as'])
const tokens = (s: string): string[] =>
  (s.toLowerCase().match(/[a-z0-9]+|[\u4e00-\u9fff]/g) ?? [])
    .filter((t) => t.length > 1 || /[\u4e00-\u9fff]/.test(t))
    .filter((t) => !STOP.has(t))

/** 中日韩文字之间没有空格，按相邻两个字切开再比 */
const bigrams = (s: string): string[] => {
  const chars = [...s.replace(/\s+/g, '')]
  const out: string[] = []
  for (let i = 0; i + 1 < chars.length; i++) out.push((chars[i] ?? '') + (chars[i + 1] ?? ''))
  return out
}

/** 两个标题的贴合程度。西文：共同词占较短那个的比例；
 *  含中文的：相邻两字的重合度（Dice）——按单字算太宽松，"基于深度学习的轴承故障诊断"和"基于域泛化的轴承故障诊断"会被当成同一篇 */
export const titleSim = (a: string | null | undefined, b: string | null | undefined): number => {
  if (!a || !b) return 0
  if (/[\u3400-\u9fff\uf900-\ufaff]/.test(a) || /[\u3400-\u9fff\uf900-\ufaff]/.test(b)) {
    const x = bigrams(a)
    const y = bigrams(b)
    if (x.length === 0 || y.length === 0) return 0
    const left = new Map<string, number>()
    for (const g of x) left.set(g, (left.get(g) ?? 0) + 1)
    let common = 0
    for (const g of y) {
      const c = left.get(g) ?? 0
      if (c > 0) {
        common++
        left.set(g, c - 1)
      }
    }
    return (2 * common) / (x.length + y.length)
  }
  const ta = [...new Set(tokens(a))]
  const tb = new Set(tokens(b))
  if (ta.length === 0 || tb.size === 0) return 0
  return ta.filter((t) => tb.has(t)).length / Math.min(ta.length, tb.size)
}

const firstStr = (v: unknown): string | null => {
  if (Array.isArray(v)) {
    const s = v.find((x) => typeof x === 'string' && x.trim())
    return typeof s === 'string' ? s.trim() : null
  }
  return typeof v === 'string' && v.trim() ? v.trim() : null
}

/** Crossref 的摘要带 JATS 标签 */
const stripTags = (s: unknown): string | null => {
  if (typeof s !== 'string' || !s.trim()) return null
  return s
    .replace(/<\/jats:(p|title)>|<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{2,}/g, '\n')
    .trim()
    .slice(0, 3000)
}

/* ── 各接口的返回 → 元数据字段 ── */

/** 出版日期（年-月-日，知道到哪一位写到哪一位） */
const isoDate = (p: unknown): string | undefined => {
  if (!Array.isArray(p) || !p[0]) return undefined
  return p
    .slice(0, 3)
    .map((n: unknown, i: number) => (i === 0 ? String(n) : String(n).padStart(2, '0')))
    .join('-')
}

/** Crossref 的类型 → 文献类型 */
const PUB_TYPE_CR: Record<string, PubType> = {
  'journal-article': 'journal',
  'proceedings-article': 'conference',
  'posted-content': 'preprint',
  book: 'book',
  monograph: 'book',
  'edited-book': 'book',
  'reference-book': 'book',
  'book-chapter': 'chapter',
  'reference-entry': 'chapter',
  report: 'report',
  'report-component': 'report',
  software: 'software'
}

/** OpenAlex 的类型 → 文献类型。它的 "article" 分不清期刊论文和会议论文，不在这里定，留给 Crossref */
const PUB_TYPE_OA: Record<string, PubType> = {
  preprint: 'preprint',
  dissertation: 'thesis',
  book: 'book',
  'book-chapter': 'chapter',
  report: 'report'
}

const fromCrossref = (m: AnyRec): MetaPatch => {
  const dp = m.published?.['date-parts']?.[0] ?? m.issued?.['date-parts']?.[0] ?? null
  const authors = (Array.isArray(m.author) ? m.author : [])
    .map((a: AnyRec) => [a?.given, a?.family].filter(Boolean).join(' ') || a?.name || '')
    .filter(Boolean)
  // 正式版（vor）带 CC 许可才算开放获取；出版商给的 text-mining 许可（tdm）不算
  const open = (Array.isArray(m.license) ? m.license : []).find(
    (l: AnyRec) => /creativecommons\.org\/(licenses|publicdomain)/i.test(String(l?.URL ?? '')) && l?.['content-version'] !== 'tdm'
  )
  return {
    doi: typeof m.DOI === 'string' ? m.DOI.toLowerCase() : undefined,
    title: firstStr(m.title) ?? firstStr(m.subtitle) ?? undefined,
    journal: firstStr(m['container-title']) ?? undefined,
    issn: firstStr(m.ISSN) ?? undefined,
    issns: issnKeys(Array.isArray(m.ISSN) ? m.ISSN : []),
    publisher: typeof m.publisher === 'string' ? m.publisher : undefined,
    year: dp?.[0] ? String(dp[0]) : undefined,
    pub_date: isoDate(dp),
    volume: firstStr([m.volume]) ?? undefined,
    issue: firstStr([m.issue]) ?? undefined,
    pages: firstStr([m.page, m['article-number']]) ?? undefined,
    url: typeof m.URL === 'string' && m.URL ? m.URL : undefined,
    pub_type: typeof m.type === 'string' ? PUB_TYPE_CR[m.type] : undefined,
    authors: authors.length ? authors : undefined,
    is_oa: open ? true : undefined,
    oa_url: open ? (typeof open.URL === 'string' ? open.URL : undefined) : undefined,
    abstract: stripTags(m.abstract) ?? undefined,
    cited_by: typeof m['is-referenced-by-count'] === 'number' ? m['is-referenced-by-count'] : undefined
  }
}

/** OpenAlex 的摘要是倒排表：词 → 出现在哪些位置 */
const invertIndex = (inv: AnyRec): string | null => {
  if (!inv || typeof inv !== 'object') return null
  const slots: string[] = []
  for (const [word, poses] of Object.entries(inv)) {
    if (!Array.isArray(poses)) continue
    for (const p of poses) slots[Number(p)] = word
  }
  const s = slots.filter(Boolean).join(' ')
  return s.length > 40 ? s.slice(0, 3000) : null
}

const fromOpenAlex = (w: AnyRec): MetaPatch => {
  const src = w.primary_location?.source ?? null
  const topic = Array.isArray(w.topics) ? w.topics[0] : null
  const kws = (Array.isArray(w.keywords) ? w.keywords : [])
    .filter((k: AnyRec) => typeof k?.display_name === 'string' && Number(k.score ?? 0) >= 0.3)
    .sort((a: AnyRec, b: AnyRec) => Number(b.score ?? 0) - Number(a.score ?? 0))
    .map((k: AnyRec) => k.display_name as string)
  const field = topic?.field?.display_name ?? topic?.display_name ?? null
  const name = w.display_name || w.title
  const b = w.biblio ?? {}
  const first = typeof b.first_page === 'string' ? b.first_page : null
  const last = typeof b.last_page === 'string' ? b.last_page : null
  return {
    doi: typeof w.doi === 'string' ? w.doi.replace(/^https?:\/\/doi\.org\//i, '').toLowerCase() : undefined,
    title: typeof name === 'string' && name.trim() ? name.trim() : undefined,
    journal: typeof src?.display_name === 'string' ? src.display_name : undefined,
    issn: src?.issn_l ?? firstStr(src?.issn) ?? undefined,
    issns: issnKeys([src?.issn_l, ...(Array.isArray(src?.issn) ? src.issn : [])]),
    publisher: typeof src?.host_organization_name === 'string' ? src.host_organization_name : undefined,
    year: typeof w.publication_year === 'number' ? String(w.publication_year) : undefined,
    pub_date: typeof w.publication_date === 'string' ? w.publication_date : undefined,
    volume: firstStr([b.volume]) ?? undefined,
    issue: firstStr([b.issue]) ?? undefined,
    pages: first && last && first !== last ? `${first}-${last}` : first ?? undefined,
    pub_type: typeof w.type === 'string' ? PUB_TYPE_OA[w.type] : undefined,
    authors: Array.isArray(w.authorships)
      ? w.authorships.map((a: AnyRec) => a?.raw_author_name ?? a?.author?.display_name ?? '').filter(Boolean)
      : undefined,
    is_oa: typeof w.open_access?.is_oa === 'boolean' ? w.open_access.is_oa : undefined,
    oa_url: (typeof w.best_oa_location?.pdf_url === 'string' && w.best_oa_location.pdf_url) || w.open_access?.oa_url || undefined,
    abstract: invertIndex(w.abstract_inverted_index) ?? undefined,
    keywords: kws.length ? [...new Set([field, ...kws].filter(Boolean))].slice(0, 8) : undefined,
    cited_by: typeof w.cited_by_count === 'number' ? w.cited_by_count : undefined,
    field: field ?? undefined
  }
}

const stripEmpty = (p: MetaPatch): MetaPatch =>
  Object.fromEntries(Object.entries(p).filter(([, v]) => v !== undefined && v !== null && !(Array.isArray(v) && v.length === 0)))

/* ── 各接口 ── */

/** OpenAlex 不带密钥时额度很小、可能被用光；用光了只当没有这路补充，不算断网 */
const openAlex = async (path: string): Promise<AnyRec | null> => {
  const key = loadSettings().keys.openalex
  const url = `https://api.openalex.org/${path}${key ? `${path.includes('?') ? '&' : '?'}api_key=${encodeURIComponent(key)}` : ''}`
  try {
    return await getJson(url)
  } catch (err) {
    if (isOffline(err)) throw err
    console.warn('[paperlite-meta] OpenAlex 没有返回：', String(err).slice(0, 100))
    return null
  }
}

const crossrefByDoi = async (doi: string): Promise<AnyRec | null> => {
  try {
    return (await getJson(`https://api.crossref.org/works/${encodeURIComponent(doi)}`)).message ?? null
  } catch (err) {
    if (isOffline(err)) throw err
    return null
  }
}

/** 按标题搜 Crossref，返回 (贴合度, 记录) 里最像的一个 */
const crossrefSearch = async (title: string): Promise<{ sim: number; item: AnyRec } | null> => {
  const q = encodeURIComponent(title.split(/\s+/).slice(0, 24).join(' '))
  let items: AnyRec[]
  try {
    const r = await getJson(
      `https://api.crossref.org/works?query.title=${q}&rows=4&select=DOI,title,subtitle,container-title,ISSN,publisher,published,issued,author,is-referenced-by-count,license,abstract,type,URL,volume,issue,page,article-number`
    )
    items = Array.isArray(r.message?.items) ? r.message.items : []
  } catch (err) {
    if (isOffline(err)) throw err
    return null
  }
  let best: { sim: number; item: AnyRec } | null = null
  for (const item of items) {
    const sim = titleSim(firstStr(item.title) ?? firstStr(item.subtitle), title)
    if (!best || sim > best.sim) best = { sim, item }
  }
  return best
}

/** 这一步是连不上（要记 offline）还是没查到 */
async function attempt<T>(fn: () => Promise<T>): Promise<{ value: T | null; offline: boolean }> {
  try {
    return { value: await fn(), offline: false }
  } catch (err) {
    if (isOffline(err)) {
      console.warn('[paperlite-meta] 连不上接口：', String(err).slice(0, 120))
      return { value: null, offline: true }
    }
    throw err
  }
}

/** 文件名像标题时（词够多）拿它当参照，比从首页猜的标题可靠 */
const filenameTitle = (name: string): string | null => {
  const s = name
    .replace(/\.pdf$/i, '')
    .replace(/[-_]+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim()
  return tokens(s).length >= 5 ? s : null
}

export async function lookupMeta(readingId: number, opts: { refresh?: boolean } = {}): Promise<PaperMeta | null> {
  const row = resolveReadingById(readingId)
  if (!row) return null
  const before = getMeta(readingId)
  if (before?.lookup_status === 'ok' && !opts.refresh) return before
  // 用户手动改过的字段：联网查到什么、重新查时都不覆盖它们
  const edited = new Set(before?.edited ?? [])
  const keepEdited = (p: MetaPatch): MetaPatch =>
    Object.fromEntries(Object.entries(p).filter(([k]) => !edited.has(k))) as MetaPatch

  let hints: PdfHints
  try {
    hints = await readPdfHints(row.file_path)
  } catch (err) {
    console.warn(`[paperlite-meta] 读不了 ${row.original_name}：`, String(err).slice(0, 120))
    hints = { xmpDois: [], textDois: [], title: null, firstPage: '' }
  }
  // 用户改过 DOI（PDF 里认不出、或者认错了）：按他填的 DOI 查
  if (edited.has('doi') && before?.doi) hints.xmpDois = [before.doi]
  if (opts.refresh && before) {
    // 重新查：清掉上次联网查到的内容（AI 写的简介跟着重做）。手动改过的字段不清
    updateMeta(readingId, keepEdited({
      doi: null, title_zh: null, title_en: null, journal: null, issn: null, issns: [], publisher: null, year: null,
      pub_date: null, volume: null, issue: null, pages: null, url: null, pub_type: null,
      authors: [], is_oa: null,
      oa_url: null, abstract: null, keywords: [], impact_factor: null, jcr_quartile: null, cas_zone: null, zone_tags: [],
      cited_by: null, field: null, summary: null, lookup_error: null
    }))
  }

  const fromName = filenameTitle(row.original_name)
  // 首页猜的标题词太少多半是猜错了（把页眉当成了标题）：有像样的文件名就用文件名
  const hintOk = !!hints.title && tokens(hints.title).length >= 4
  const refTitle = (hintOk ? hints.title : null) ?? fromName
  let patch: MetaPatch = {}
  let status: PaperMeta['lookup_status'] = 'not_found'
  let offline = false
  let error: string | null = null

  // 1) DOI → Crossref，再用 OpenAlex 补开放获取、摘要、关键词
  const byDoi = async (doi: string, record?: AnyRec | null): Promise<boolean> => {
    const cr = record === undefined ? await attempt(() => crossrefByDoi(doi)) : { value: record, offline: false }
    if (cr.offline) {
      offline = true
      return false
    }
    const cand = cr.value ? fromCrossref(cr.value) : null
    if (!cand?.title) return false
    const oa = await attempt(() => openAlex(`works/doi:${doi}`))
    offline ||= oa.offline
    patch = { ...cand, ...(oa.value ? stripEmpty(fromOpenAlex(oa.value)) : {}), doi }
    return true
  }
  // 文件自带的 XMP 元数据里的 DOI 基本就是这篇论文的，直接认。个别出版商（PLOS）会把相关
  // 文章的 DOI 也列进去，列了好几个时还是要标题对得上
  if (hints.xmpDois.length === 1) {
    if (await byDoi(hints.xmpDois[0] ?? '')) status = 'ok'
  } else {
    for (const doi of hints.xmpDois.slice(0, 3)) {
      const cr = await attempt(() => crossrefByDoi(doi))
      if (cr.offline) {
        offline = true
        break
      }
      const title = cr.value ? fromCrossref(cr.value).title : null
      if (title && titleSim(title as string, refTitle) >= 0.5 && (await byDoi(doi, cr.value))) {
        status = 'ok'
        break
      }
      if (offline) break
    }
  }
  // 首页正文里的 DOI 也可能是正文提到的别的论文，标题要对得上才算。标题是从首页猜的，
  // 不保证准（偶尔会把页眉的期刊名当成标题）：整页只找到一个 DOI 时，对不上也认
  if (status !== 'ok' && !offline) {
    for (const doi of hints.textDois.slice(0, 6)) {
      const cr = await attempt(() => crossrefByDoi(doi))
      if (cr.offline) {
        offline = true
        break
      }
      const title = cr.value ? fromCrossref(cr.value).title : null
      const need = hints.textDois.length === 1 ? 0 : 0.5
      if (title && titleSim(title as string, refTitle) >= need && (await byDoi(doi, cr.value))) {
        status = 'ok'
        break
      }
      if (offline) break
    }
  }

  // 2) 没有对得上的 DOI：按标题搜，先 OpenAlex 再 Crossref
  if (status !== 'ok' && !offline && refTitle && tokens(refTitle).length >= 4) {
    const need = 0.75
    // 题名里的 * 和 ? 在 OpenAlex 的搜索里是通配符，带着会被拒
    const q = encodeURIComponent(refTitle.split(/\s+/).slice(0, 24).join(' ').replace(/[*?]/g, ' ').replace(/\s+/g, ' ').trim())
    const found = await attempt(() => openAlex(`works?search=${q}&per-page=5`))
    offline = found.offline
    const list: AnyRec[] = Array.isArray(found.value?.results) ? found.value.results : []
    let best: AnyRec | null = null
    let bestSim = 0
    for (const w of list) {
      const sim = titleSim(w.display_name || w.title, refTitle)
      if (sim > bestSim) {
        bestSim = sim
        best = w
      }
    }
    if (best && bestSim >= need) {
      const oaPart = stripEmpty(fromOpenAlex(best))
      const cr = oaPart.doi ? await attempt(() => crossrefByDoi(oaPart.doi as string)) : { value: null, offline: false }
      offline ||= cr.offline
      patch = { ...(cr.value ? fromCrossref(cr.value) : {}), ...oaPart }
      status = 'ok'
    } else if (!offline) {
      const hit = await attempt(() => crossrefSearch(refTitle))
      offline = hit.offline
      if (hit.value && hit.value.sim >= need) {
        const cand = fromCrossref(hit.value.item)
        const oa = cand.doi ? await attempt(() => openAlex(`works/doi:${cand.doi}`)) : { value: null, offline: false }
        patch = { ...cand, ...(oa.value ? stripEmpty(fromOpenAlex(oa.value)) : {}) }
        status = 'ok'
      }
    }
  }

  if (offline) {
    status = 'offline'
    error = '连不上元数据接口，下次启动再试'
  } else if (status === 'not_found' && hints.xmpDois.length + hints.textDois.length > 0) {
    patch = { doi: hints.xmpDois[0] ?? hints.textDois[0] }
    error = '按 DOI 没查到这篇论文'
  }

  const meta = updateMeta(readingId, {
    ...keepEdited({ ...patch, ...(refTitle && !patch.title ? { title: refTitle } : {}) }),
    lookup_status: status,
    lookup_error: error,
    lookup_at: now()
  })
  // 重新获取没成功（没查到或连不上）：刚才清掉的旧信息恢复回来——一次失败的刷新不该把原来查到的内容弄没
  if (opts.refresh && before && status !== 'ok' && before.lookup_status === 'ok') {
    const restore: MetaPatch = {}
    const src = before as unknown as Record<string, unknown>
    for (const k of [
      'doi', 'title', 'title_zh', 'title_en', 'journal', 'issn', 'issns', 'publisher', 'year', 'pub_date', 'volume', 'issue', 'pages',
      'url', 'pub_type', 'authors', 'is_oa', 'oa_url', 'abstract', 'keywords', 'impact_factor', 'jcr_quartile', 'cas_zone', 'zone_tags',
      'cited_by', 'field', 'summary'
    ]) {
      if (!edited.has(k)) (restore as Record<string, unknown>)[k] = src[k]
    }
    updateMeta(readingId, { ...restore, lookup_status: 'ok', lookup_error: '重新获取没查到，保留了原来的信息' })
    notify(readingId)
    return getMeta(readingId)
  }
  notify(readingId)

  // 3) 期刊的分区、影响因子：拿 ISSN 去 LetPub 查（不用配置），并上导入的数据文件。
  //    不等它：它有自己的队列（两次请求间隔 5 秒），查完会通知书架刷新；别耽误下面的标题翻译和简介。
  //    期刊指标也不跟着这里的 offline 走：它有自己的缓存和重试
  if (meta.issns.length > 0) void lookupJournal(meta.issns)
  // 配了 EasyScholar 密钥的，用它补 JCR 分区（LetPub 的公开页面和导入的文件之外的一路）
  const journalName = meta.journal
  if (journalName && loadSettings().keys.easyscholar) {
    const zone = await attempt(() => lookupZone(journalName))
    if (zone.value) updateMeta(readingId, zone.value)
  }
  // 4) 标题翻译与简介
  runAi(readingId)
  return getMeta(readingId)
}

/* ── 期刊分区 ── */

/** EasyScholar 开放接口：可选的一路。中科院分区和新锐分区已经从 LetPub 的公开页面查到，
 *  这里查到的用来补 JCR 分区（Q1–Q4）和 EI、CCF、北大核心这些标记。
 *  密钥要用户在 easyscholar.cc 自己申请（免费），没配就跳过。接口限每秒 2 次 */
async function lookupZone(journal: string): Promise<MetaPatch | null> {
  const key = loadSettings().keys.easyscholar
  if (!key) return null
  const url = `https://www.easyscholar.cc/open/getPublicationRank?secretKey=${encodeURIComponent(key)}&publicationName=${encodeURIComponent(journal)}`
  const res = await fetchAny(url, 10_000)
  if (!res.ok) throw new HttpFail(res.status, `HTTP ${res.status}`)
  const data = (await res.json()) as AnyRec
  // 出错时 HTTP 仍是 200，错误在 code 里：40002 密钥错误，40005 密钥为空
  if (data.code !== 200) throw new Error(`EasyScholar ${data.code}：${String(data.msg ?? '')}`)
  const all = data.data?.officialRank?.all
  if (!all || typeof all !== 'object') return null
  const num = (v: unknown): number | undefined =>
    typeof v === 'number' ? v : typeof v === 'string' && v.trim() && Number.isFinite(Number(v)) ? Number(v) : undefined
  const yes = (v: unknown): boolean => v === true || v === 1 || v === '1' || v === '是'
  const jcr = typeof all.sci === 'string' ? all.sci.trim() : ''
  const cas = typeof all.sciUp === 'string' ? all.sciUp.trim() : ''
  const tags = [
    yes(all.eii) ? 'EI' : '',
    yes(all.sciUpTop) ? '中科院 Top' : '',
    typeof all.ccf === 'string' && all.ccf.trim() ? `CCF ${all.ccf.trim()}` : '',
    yes(all.pku) ? '北大核心' : '',
    yes(all.cssci) ? 'CSSCI' : '',
    yes(all.sciwarn) ? '中科院预警' : ''
  ].filter(Boolean)
  return {
    impact_factor: num(all.sciif),
    jcr_quartile: jcr ? (/^[1-4]$/.test(jcr) ? `Q${jcr}` : jcr) : undefined,
    cas_zone: cas || undefined,
    zone_tags: tags.length ? tags : undefined
  }
}

/* ── AI：标题翻译与简介 ── */

const busy = { title: new Set<number>(), summary: new Set<number>() }
export const aiBusy = (readingId: number): { title: boolean; summary: boolean } => ({
  title: busy.title.has(readingId),
  summary: busy.summary.has(readingId)
})

function notify(readingId: number): void {
  for (const w of BrowserWindow.getAllWindows()) if (!w.isDestroyed()) w.webContents.send('meta:updated', readingId)
}

const TITLE_PROMPT =
  '把下面的论文标题翻译成地道的学术中文，并给出对应的英文标题。原文是中文的，就译成英文并保留原中文标题；原文是英文的，就译成中文并保留原英文标题。专有名词和方法名用学界通行的译法，没有通行译法的术语保留英文原词。输入是 JSON 数组 [{"id":数字,"title":"标题"}]，只输出 JSON 数组 [{"id":数字,"zh":"中文标题","en":"英文标题"}]，不要解释。'

const SUMMARY_PROMPT =
  '根据给出的论文信息，用中文写一段论文简介，全文不超过 160 个字（这是硬性上限，宁可少写）。依次用一两句话说清楚：研究什么问题、用什么方法、主要结果或结论。写成连贯的一段话，不分点、不加小标题、不换行、不作评价；专业术语可以保留英文原词。只输出简介本身。'

/** 模型常常越写越长：合成一段，超过 260 字就在最后一个句号处截断 */
const tidySummary = (text: string): string => {
  const s = text.replace(/\s*\n+\s*/g, '').trim()
  if (s.length <= 260) return s
  const cut = s.lastIndexOf('。', 260)
  return cut > 100 ? s.slice(0, cut + 1) : s.slice(0, 260)
}

const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim().slice(0, 500) : null)

const jobs: Array<() => Promise<void>> = []
let pumping = false

async function pump(): Promise<void> {
  if (pumping) return
  pumping = true
  try {
    while (jobs.length > 0) {
      const job = jobs.shift()
      if (!job) break
      try {
        await job()
      } catch (err) {
        console.warn('[paperlite-meta] 后台任务失败：', String(err).slice(0, 160))
      }
      await new Promise((r) => setTimeout(r, 400))
    }
  } finally {
    pumping = false
    if (jobs.length > 0) void pump()
  }
}

let titleQueue: number[] = []
let titleTimer: ReturnType<typeof setTimeout> | null = null

/** 标题翻译攒一批一起做（一次请求翻多篇，省时间也省钱） */
function queueTitle(readingId: number): void {
  if (busy.title.has(readingId)) return
  busy.title.add(readingId)
  titleQueue.push(readingId)
  if (titleTimer) clearTimeout(titleTimer)
  titleTimer = setTimeout(() => {
    titleTimer = null
    void runTitleBatch()
  }, 1500)
}

async function runTitleBatch(): Promise<void> {
  const ids = titleQueue.splice(0, 30)
  if (ids.length === 0) return
  const profile = profileFor('light')
  try {
    if (!profile) return
    const items = ids
      .map((id) => ({ id, title: getMeta(id)?.title ?? resolveReadingById(id)?.title ?? '' }))
      .filter((x) => x.title)
    if (items.length === 0) return
    const text = await aiChat(
      [
        { role: 'system', content: TITLE_PROMPT },
        { role: 'user', content: JSON.stringify(items) }
      ],
      { profile, temperature: 0.1, maxTokens: 4096, timeoutMs: 90_000, purpose: 'title' }
    )
    const out = extractJson<Array<{ id?: unknown; zh?: unknown; en?: unknown }>>(text)
    for (const it of out) {
      const id = Number(it?.id)
      if (!Number.isInteger(id) || !ids.includes(id)) continue
      const edited = new Set(getMeta(id)?.edited ?? [])
      const patch: MetaPatch = {}
      if (!edited.has('title_zh')) patch.title_zh = str(it.zh)
      if (!edited.has('title_en')) patch.title_en = str(it.en)
      if (Object.keys(patch).length > 0) updateMeta(id, patch)
    }
  } catch (err) {
    console.warn('[paperlite-meta] 标题翻译失败：', String(err).slice(0, 160))
  } finally {
    for (const id of ids) {
      busy.title.delete(id)
      notify(id)
    }
    if (titleQueue.length > 0) void runTitleBatch()
  }
}

async function runSummary(readingId: number): Promise<void> {
  const row = resolveReadingById(readingId)
  const meta = getMeta(readingId)
  const profile = profileFor('chat')
  if (!row || !meta || !profile || busy.summary.has(readingId)) return
  busy.summary.add(readingId)
  notify(readingId)
  try {
    // 没有摘要就把论文开头带给模型
    let body = ''
    if (!meta.abstract) {
      try {
        body = (await readPdfHints(row.file_path, 2)).firstPage.slice(0, 5000)
      } catch {
        body = ''
      }
    }
    if (!meta.abstract && !body) return
    const info = [
      `标题：${meta.title ?? row.title}`,
      meta.title_zh && meta.title_zh !== meta.title ? `中文标题：${meta.title_zh}` : '',
      meta.journal ? `期刊：${meta.journal}${meta.year ? `，${meta.year}` : ''}` : '',
      meta.keywords?.length ? `关键词：${meta.keywords.slice(0, 6).join('、')}` : '',
      `摘要：${meta.abstract ?? '（没有找到摘要，以下是论文的开头部分）'}`,
      body
    ]
      .filter(Boolean)
      .join('\n')
    const text = await aiChat(
      [
        { role: 'system', content: SUMMARY_PROMPT },
        { role: 'user', content: info }
      ],
      { profile, temperature: 0.3, maxTokens: 2048, timeoutMs: 120_000, purpose: 'summary' }
    )
    updateMeta(readingId, { summary: tidySummary(text), summary_at: now() })
  } catch (err) {
    console.warn(`[paperlite-meta] 简介（id=${readingId}）生成失败：`, String(err).slice(0, 160))
  } finally {
    busy.summary.delete(readingId)
    notify(readingId)
  }
}

/** 元数据齐了之后该做的 AI 部分：缺标题翻译的排队翻译，缺简介的生成简介 */
function runAi(readingId: number, withSummary = true): void {
  const m = getMeta(readingId)
  if (!m || m.lookup_status === 'offline') return
  if (!m.title_zh || !m.title_en) queueTitle(readingId)
  if (withSummary && !m.summary) {
    jobs.push(() => runSummary(readingId))
    void pump()
  }
}

/** 一次启动最多补做多少篇简介。书架很大（或者刚升级、一篇简介都还没有）时，不要一开机就连着
 *  调上百次接口；没轮到的下次启动接着做。新导入的论文不占这个名额 */
const SUMMARY_BUDGET = 30

/* ── 任务队列与 IPC ── */

let chain: Promise<unknown> = Promise.resolve()

/** 排队查一篇论文的元数据。逐篇做，免得把接口打爆；前面一篇失败不影响后面 */
export function enqueueMeta(readingId: number, opts: { refresh?: boolean } = {}): Promise<PaperMeta | null> {
  const task = chain
    .then(() => lookupMeta(readingId, opts))
    .catch((err) => {
      console.warn(`[paperlite-meta] 元数据（id=${readingId}）查询失败：`, String(err).slice(0, 160))
      try {
        updateMeta(readingId, { lookup_status: 'failed', lookup_error: String(err).slice(0, 200), lookup_at: now() })
        notify(readingId)
      } catch {
        /* 论文已经被移出书架 */
      }
      return null
    })
  chain = task
  return task
}

export function afterImport(ids: number[]): void {
  for (const id of ids) void enqueueMeta(id)
}

/* ── 已经有元数据的论文：只补缺的 ── */

/** 这些字段缺了才补，已有的（用户在 Zotero 里整理过的）不动。前一组以 Crossref 为准，后一组只有 OpenAlex 有 */
const CR_KEYS = ['issn', 'issns', 'publisher', 'pub_date', 'volume', 'issue', 'pages', 'url', 'pub_type'] as const
const OA_KEYS = ['abstract', 'is_oa', 'oa_url', 'keywords', 'cited_by', 'field'] as const

/** 补全一篇之后歇多久再补下一篇。Crossref 对连着来的请求会回 429，书架大的时候这里就是一长串 */
const FILL_GAP_MS = 1200

const isBlank = (v: unknown): boolean => v === null || v === undefined || (Array.isArray(v) && v.length === 0)

/** 拿 DOI 去补这一篇缺的字段：卷期页码、开放获取、被引次数、关键词……只填空着的，已有的不覆盖。
 *  只问用得上的那一家：卷期页码齐了的就不碰 Crossref。断网或查不到都静默返回（不改 lookup_status，
 *  那是给"整篇没查过"用的） */
async function fillMissing(readingId: number): Promise<void> {
  const m = getMeta(readingId)
  if (!m?.doi) return
  const cur = m as unknown as Record<string, unknown>
  const edited = new Set(m.edited ?? [])
  const needCr = CR_KEYS.some((k) => !edited.has(k) && isBlank(cur[k]))
  const needOa = OA_KEYS.some((k) => !edited.has(k) && isBlank(cur[k]))
  if (!needCr && !needOa) return
  const cr = needCr ? await attempt(() => crossrefByDoi(m.doi as string)) : { value: null, offline: false }
  if (cr.offline) return
  // OpenAlex 本来就要问的，或者 Crossref 没给出卷期页码、想拿它顶上的
  const oa = needOa || (needCr && !cr.value) ? await attempt(() => openAlex(`works/doi:${m.doi as string}`)) : { value: null, offline: false }
  if (oa.offline) return
  const cand: MetaPatch = {
    ...(cr.value ? stripEmpty(fromCrossref(cr.value)) : {}),
    ...(oa.value ? stripEmpty(fromOpenAlex(oa.value)) : {})
  }
  const fill: MetaPatch = {}
  for (const k of [...CR_KEYS, ...OA_KEYS]) {
    if (!edited.has(k) && isBlank(cur[k]) && !isBlank(cand[k])) fill[k] = cand[k]
  }
  if (Object.keys(fill).length > 0) {
    updateMeta(readingId, fill)
    notify(readingId)
  }
}

const pause = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

/** 导入时元数据已经带齐了（比如从 Zotero 导入）：不重新联网查出版信息。排队用 DOI 补上缺的几项
 *  （被引次数、开放获取……），一篇一篇来、中间留间隔；查期刊的分区；再做标题翻译和简介 */
export function afterImportWithMeta(ids: number[]): void {
  let queue: Promise<void> = chain.then(() => undefined).catch(() => undefined)
  for (const id of ids) {
    const m = getMeta(id)
    if (!m) continue
    queue = queue
      .then(() => fillMissing(id))
      .catch((err) => console.warn(`[paperlite-meta] 补全（id=${id}）失败：`, String(err).slice(0, 160)))
      .then(() => pause(FILL_GAP_MS))
    if (m.issns.length > 0) void lookupJournal(m.issns)
    runAi(id)
  }
}

/** 启动后过几秒再补做：上次没查成的，以及查过但标题翻译、简介还缺的。元数据都过一遍之后，
 *  给升级前导入的论文补查卷期页码，再给升级前导入的论文补查期刊指标 */
export function startMetaJobs(): void {
  setTimeout(() => {
    for (const id of pendingMetaIds()) void enqueueMeta(id)
    const backlog = aiPendingIds()
    console.log(`[paperlite-meta] 启动补做：${backlog.length} 篇缺标题翻译或简介，这次最多做 ${SUMMARY_BUDGET} 篇简介`)
    backlog.forEach((id, i) => runAi(id, i < SUMMARY_BUDGET))
    const biblio = biblioMissingIds()
    void chain
      .then(async () => {
        if (biblio.length === 0) return
        console.log(`[paperlite-meta] 给 ${biblio.length} 篇补卷期页码`)
        for (const id of biblio) {
          await fillMissing(id).catch((err) => console.warn(`[paperlite-meta] 补全（id=${id}）失败：`, String(err).slice(0, 160)))
          await pause(FILL_GAP_MS)
        }
      })
      .then(() => startJournalJobs())
  }, 3000)
}

export function registerMetaIpc(): void {
  ipcMain.handle('meta:refresh', (_e, readingId: number): Promise<PaperMeta | null> => enqueueMeta(readingId, { refresh: true }))
  ipcMain.handle('summary:regenerate', (_e, readingId: number): boolean => {
    jobs.push(() => runSummary(readingId))
    void pump()
    return true
  })
}
