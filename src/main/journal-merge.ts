/**
 * 把几路期刊数据合成界面要的一份：LetPub 的公开页面（搜索结果行 + 详情页）、用户导入的数据文件
 * （JCR、中科院分区表、新锐分区表、CCF）、以及上次查询的状态。纯函数，不碰数据库。
 */
import type { JcrEntry, JournalInfo, JournalZone } from '../shared/types'
import { nameKey, type JcrKind } from './jcr-files.ts'
import type { LetPubDetail, LetPubPartition, LetPubSearchRow } from './letpub-parse.ts'

/** journal_cache.data 里存的：搜索结果的那一行 + 详情页解析出来的内容（详情页取不到时为 null） */
export interface LetPubCache {
  search: LetPubSearchRow | null
  detail: LetPubDetail | null
}

export interface CacheRow {
  status: 'ok' | 'not_found' | 'error'
  data: LetPubCache | null
  error: string | null
  fetched_at: string
}

export interface FileRow {
  key: string
  kind: JcrKind
  year: string
  data: unknown
}

/* 文件里的各种行（见 jcr-files.ts） */
interface CasData {
  major: string | null
  majorZone: string | null
  majorRank: string | null
  top: boolean
  review: boolean
  oa: boolean
  wos: string | null
  minors: Array<{ name: string; zone: string | null }>
}
interface XrData {
  majors: Array<{ en: string | null; zh: string | null; zone: string | null; top: boolean }>
  minors: Array<{ en: string | null; zh: string | null; zone: string | null }>
  warning: string | null
}
interface JcrData {
  if: number | null
  wos: string | null
  categories: Array<{ category: string; quartile: string | null; rank: string | null }>
}
interface CcfData {
  journal: string
  type: string
}

/** 版本说明里的年份："2025年3月升级版" → 2025 */
const yearOf = (s: string | null | undefined): number => Number(/(20\d{2})/.exec(s ?? '')?.[1] ?? 0) || 0

const yn = (s: string | null): boolean | null => (s === '是' ? true : s === '否' ? false : null)

const zoneFromLetPub = (p: LetPubPartition): JournalZone => ({
  table: p.title.includes('新锐') ? '新锐期刊分区表' : '中科院分区表',
  edition: p.edition,
  major: p.major,
  majorZone: p.majorZone,
  top: yn(p.top),
  review: yn(p.review),
  minors: p.minors
})

const zoneFromCas = (year: string, d: CasData): JournalZone => ({
  table: '中科院分区表',
  edition: `${year}年`,
  major: d.major,
  majorZone: d.majorZone,
  top: d.top,
  review: d.review,
  minors: d.minors
})

const zoneFromXr = (year: string, d: XrData): JournalZone => {
  // 个别期刊同属两个大类：名字都列出来，分区取靠前的
  const majors = d.majors.filter((m) => m.zone)
  const best = majors.reduce<XrData['majors'][number] | null>((a, m) => (!a || (m.zone ?? '9') < (a.zone ?? '9') ? m : a), null)
  return {
    table: '新锐期刊分区表',
    edition: `${year}年`,
    major: majors.map((m) => m.zh || m.en).filter(Boolean).join(' / ') || null,
    majorZone: best?.zone ?? null,
    top: majors.length ? majors.some((m) => m.top) : null,
    review: null,
    minors: d.minors.map((m) => ({ name: [m.en, m.zh].filter(Boolean).join(' '), zone: m.zone }))
  }
}

/** 同一张分区表的几个来源，留最新的一版；一样新留排在前面的（LetPub，页面上正在显示的那版） */
const latest = (cands: Array<{ zone: JournalZone; from: string } | null>): { zone: JournalZone; from: string } | null =>
  cands.reduce<{ zone: JournalZone; from: string } | null>((best, c) =>
    c && (!best || yearOf(c.zone.edition) > yearOf(best.zone.edition)) ? c : best
  , null)

export function mergeJournal(issns: string[], cache: CacheRow | null, rows: FileRow[], journalName: string | null): JournalInfo {
  const ok = cache?.status === 'ok' && !!cache.data
  const search = ok ? (cache.data?.search ?? null) : null
  const detail = ok ? (cache.data?.detail ?? null) : null

  // 同一种数据导入了几个年份时取最新的
  const newest = <T extends { year: string }>(list: T[]): T | null =>
    list.reduce<T | null>((best, r) => (!best || Number(r.year) > Number(best.year) ? r : best), null)
  const of = (kind: JcrKind): FileRow[] => rows.filter((r) => r.kind === kind)
  const casFile = newest(of('cas'))
  const xrFile = newest(of('xr'))
  const jcrFile = newest(of('jcr'))
  const casData = casFile?.data as CasData | undefined
  const xrData = xrFile?.data as XrData | undefined
  const jcrData = jcrFile?.data as JcrData | undefined

  // 分区表：LetPub 详情页上的几张表，加上文件里的
  const parts = detail?.partitions ?? []
  const fromLetPub = (xinrui: boolean): Array<{ zone: JournalZone; from: string } | null> =>
    parts.filter((p) => p.title.includes('新锐') === xinrui).map((p) => ({ zone: zoneFromLetPub(p), from: 'LetPub' }))
  const casPick = latest([
    ...fromLetPub(false),
    casFile && casData ? { zone: zoneFromCas(casFile.year, casData), from: `中科院分区表 ${casFile.year}` } : null
  ])
  const xrPick = latest([
    ...fromLetPub(true),
    xrFile && xrData ? { zone: zoneFromXr(xrFile.year, xrData), from: `新锐期刊分区表 ${xrFile.year}` } : null
  ])

  // JCR：只有导入的文件里有（LetPub 把它放在登录之后）
  const jcr: JcrEntry | null =
    jcrFile && jcrData ? { year: jcrFile.year, impactFactor: jcrData.if, categories: jcrData.categories } : null
  const impactFactor = jcr?.impactFactor ?? search?.impactFactor ?? null
  const impactFactorApprox = impactFactor !== null && jcr?.impactFactor == null

  // CCF：按刊名对（文件里没有 ISSN）。Crossref 给的刊名优先，没有就用 LetPub 上的
  const nk = nameKey(journalName ?? search?.name ?? null)
  const ccfRows = nk ? of('ccf').filter((r) => r.key === `name:${nk}`) : []
  const ccfTypes = [...new Set(ccfRows.map((r) => (r.data as CcfData).type))]

  // 预警名单：详情页上的说明优先（"不在预警名单中" 也是一条说明）；详情页没有时看新锐分区文件里的预警标记
  const warn = detail?.warning && detail.warning !== '不在预警名单中' ? detail.warning : (xrData?.warning ? `预警期刊（${xrData.warning}）` : (detail?.warning ?? null))

  const source = [
    search || detail ? 'LetPub' : '',
    casPick?.from ?? '',
    xrPick?.from ?? '',
    jcr ? `JCR ${jcr.year}` : '',
    ...[...new Set(ccfRows.map((r) => r.year))].map((y) => `CCF ${y}`)
  ]

  return {
    state: issns.length === 0 ? 'none' : cache ? cache.status : 'pending',
    // 列表页上的刊名是干净的；详情页的刊名后面跟着缩写
    name: search?.name ?? detail?.name ?? null,
    letpubId: search?.id ?? null,
    cas: casPick?.zone ?? null,
    xr: xrPick?.zone ?? null,
    jcr,
    impactFactor,
    impactFactorApprox,
    if5: detail?.if5 ?? null,
    hIndex: detail?.hIndex ?? search?.hIndex ?? null,
    citeScore: detail?.citeScore ?? search?.citeScore ?? null,
    sjr: detail?.sjr ?? null,
    snip: detail?.snip ?? null,
    scopus: detail?.scopus.map((s) => ({ subject: s.subject, quartile: s.q, rank: s.rank })) ?? [],
    selfCite: detail?.selfCite ?? null,
    perYear: detail?.perYear ?? null,
    goldOa: detail?.goldOa ?? null,
    oa: detail?.oa ?? search?.oa ?? (casData ? (casData.oa ? 'Yes' : 'No') : null),
    indexed: search?.indexed ?? jcrData?.wos ?? casData?.wos ?? null,
    ccf: ccfTypes.length ? ccfTypes.join('、') : null,
    warning: warn ?? null,
    field: detail?.field ?? null,
    publisher: detail?.publisher ?? null,
    country: detail?.country ?? null,
    source: [...new Set(source.filter(Boolean))],
    fetchedAt: cache?.fetched_at ?? null,
    error: cache?.status === 'error' ? cache.error : null
  }
}
