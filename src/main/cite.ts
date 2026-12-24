/** 引文格式化：GB/T 7714-2015 顺序编码制、BibTeX。纯函数，不碰数据库也不读文件。
 *
 * GB/T 7714 的几条规则按学位论文里常见的那套写法（也是 Zotero 的 gb-t-7714-2015 样式家族的默认行为）：
 * - 作者写成 "姓 名字首字母"，姓不全大写，缩写之间空一格：Smith J B；中文姓名原样
 * - 4 个及以上作者只列前 3 个，再加 ", 等"（中文文献）或 ", et al"（西文文献）
 * - 题名后加文献类型标识：期刊 [J]、会议论文 [C]、学位论文 [D]、专著 [M]、报告 [R]、软件 [CP]；
 *   纯电子资源加 "/OL" 并带引用日期和网址
 * - 标点用半角，后跟一个空格 */
import type { CiteStyle, PaperMeta, PubType } from '../shared/types'

export type CiteInput = Pick<
  PaperMeta,
  'title' | 'authors' | 'journal' | 'year' | 'pub_date' | 'volume' | 'issue' | 'pages' | 'publisher' | 'url' | 'doi' | 'pub_type'
>

const CJK = /[\u3400-\u9fff\uf900-\ufaff]/

export interface Person {
  family: string
  given: string
}

/** 名在前、姓在后时可能出现在姓前面的介词，它们跟着姓走（Ludwig van Beethoven → van Beethoven L） */
const PARTICLES = new Set([
  'van', 'von', 'de', 'der', 'del', 'della', 'di', 'da', 'la', 'le', 'li', 'du', 'dos', 'das', 'den', 'ten', 'ter',
  'bin', 'ibn', 'al', 'el', 'af', 'op', 'ver', 'vander', 'vanden'
])

/** 把一个作者名拆成姓和名。认得 "Jean-Paul van der Berg"（名在前）、"Smith, John"（姓在前带逗号）、
 *  以及只有一个词的（机构名、中文全名） */
export function splitName(raw: string): Person {
  const name = raw.replace(/\s+/g, ' ').trim()
  if (!name) return { family: '', given: '' }
  const comma = name.indexOf(',')
  if (comma >= 0) return { family: name.slice(0, comma).trim(), given: name.slice(comma + 1).trim() }
  const parts = name.split(' ')
  if (parts.length === 1) return { family: parts[0] ?? '', given: '' }
  // 从第二个词起找第一个小写的介词：它和后面的词都是姓
  let at = -1
  for (let i = 1; i < parts.length; i++) {
    const p = parts[i] ?? ''
    if (p && p === p.toLowerCase() && PARTICLES.has(p)) {
      at = i
      break
    }
  }
  if (at < 0) at = parts.length - 1
  return { family: parts.slice(at).join(' '), given: parts.slice(0, at).join(' ') }
}

/** 名字首字母："Jean-Paul" → "J P"，"J. B." → "J B" */
const initials = (given: string): string =>
  given
    .split(/[\s.\-–]+/)
    .filter(Boolean)
    .map((w) => (CJK.test(w) ? w : (w[0] ?? '').toUpperCase()))
    .join(' ')

/** GB/T 7714 的作者写法 */
export const gbtName = (raw: string): string => {
  const p = splitName(raw)
  // 中文：姓和名连着写，中间不空
  if (p.family && CJK.test(p.family) && (!p.given || CJK.test(p.given))) return p.family + p.given
  const g = initials(p.given)
  return g ? `${p.family} ${g}` : p.family
}

/** 一串作者的 GB/T 7714 写法（有的来源会把 "et al." 也塞进作者里，不算） */
export const gbtAuthors = (authors: string[], chinese: boolean): string => {
  const names = authors.filter((a) => !/^et\s*al\.?$/i.test(a.trim())).map(gbtName).filter(Boolean)
  if (names.length === 0) return ''
  const head = names.slice(0, 3).join(', ')
  return names.length >= 4 ? `${head}, ${chinese ? '等' : 'et al'}` : head
}

const TYPE_CODE: Record<PubType, string> = {
  journal: 'J',
  conference: 'C',
  thesis: 'D',
  book: 'M',
  chapter: 'M',
  report: 'R',
  software: 'CP',
  webpage: 'EB',
  preprint: 'A',
  other: 'Z'
}

const clean = (s: string | null | undefined): string => (s ?? '').replace(/\s+/g, ' ').trim()

/** 没记文献类型的（这个版本之前查的论文）：有期刊名就是期刊论文，有网址没页码的当电子资源 */
export const guessType = (m: CiteInput): PubType =>
  m.journal ? 'journal' : m.url && !m.pages && !m.publisher ? 'webpage' : 'other'

export const pubTypeOf = (m: CiteInput): PubType => m.pub_type ?? guessType(m)

export interface CiteOptions {
  /** 参考文献表里的序号：给了就在最前面写 [n] */
  number?: number
  /** 引用日期（YYYY-MM-DD），电子资源要写；不给就用今天 */
  today?: string
}

const today = (): string => new Date().toISOString().slice(0, 10)

/** GB/T 7714-2015 的一条参考文献 */
export function gbt7714(m: CiteInput, opts: CiteOptions = {}): string {
  const title = clean(m.title).replace(/[.\s]+$/, '')
  const chinese = CJK.test(title) || m.authors.some((a) => CJK.test(a))
  const type = pubTypeOf(m)
  const year = clean(m.year)
  const journal = clean(m.journal)
  const publisher = clean(m.publisher)
  const pages = clean(m.pages)
  const url = clean(m.url)

  // "OL" 只加在纯电子资源上：本身就是电子资源的，或者没有出版者和页码却有网址的
  const electronic = type === 'preprint' || type === 'webpage' || type === 'software' || type === 'report' || type === 'other'
  const online = !!url && (electronic || (!publisher && !pages))
  const code = online ? `${TYPE_CODE[type]}/OL` : TYPE_CODE[type]

  // 出版项："出版者, 年: 页码"，缺哪项省哪项
  const publishing = [[publisher, year].filter(Boolean).join(', '), pages].filter(Boolean).join(': ')
  // 卷期页："刊名, 年, 卷(期): 页码"
  const volumeIssue = [journal, year, clean(m.volume)].filter(Boolean).join(', ') + (m.issue ? `(${clean(m.issue)})` : '')
  const loc = [volumeIssue, pages].filter(Boolean).join(': ')

  // 纯电子资源：发表日期和引用日期 "(2023-12-14)[2026-12-25]"，只知道年份时 "(2023)[2026-12-25]"
  const detail = clean(m.pub_date)
  const dated = online ? `(${detail || year})[${opts.today ?? today()}]` : year

  let entry: string
  if (type === 'journal') entry = [`${title}[${code}]`, loc].filter(Boolean).join('. ')
  else if (type === 'conference') entry = [`${title}[${code}]${journal ? `//${journal}` : ''}`, publishing].filter(Boolean).join('. ')
  else if (type === 'chapter') entry = [`${title}[${code}]${journal ? `//${journal}` : ''}`, publishing].filter(Boolean).join('. ')
  else if (online) entry = [`${title}[${code}]`, dated, url].filter(Boolean).join('. ')
  else entry = [`${title}[${code}]`, publishing].filter(Boolean).join('. ')

  const out = [gbtAuthors(m.authors, chinese), entry].filter(Boolean).join('. ')
  const text = `${opts.number ? `[${opts.number}] ` : ''}${out}`
  return text.endsWith('.') || text.endsWith('?') ? text : `${text}.`
}

/* ── BibTeX ── */

const BIB_TYPE: Record<PubType, string> = {
  journal: 'article',
  conference: 'inproceedings',
  preprint: 'misc',
  thesis: 'phdthesis',
  book: 'book',
  chapter: 'incollection',
  report: 'techreport',
  software: 'misc',
  webpage: 'misc',
  other: 'misc'
}

/** BibTeX 里的作者："Wang, Yuting and Liu, Feng"；一个词的名字原样 */
export const bibName = (raw: string): string => {
  const p = splitName(raw)
  return p.given ? `${p.family}, ${p.given}` : p.family
}

/** BibTeX 里的特殊字符转义（先记下反斜杠，最后再换回去，免得把刚加的转义符又转一遍） */
export const tex = (s: string): string =>
  s
    .replace(/\\/g, '\u0000')
    .replace(/([&#$%{}_])/g, '\\$1')
    .replace(/~/g, '\\textasciitilde{}')
    .replace(/\^/g, '\\textasciicircum{}')
    .replace(/\u0000/g, '\\textbackslash{}')

/** 引用键：第一作者的姓 + 年 + 题名里第一个够长的英文词，如 wang2025data */
export function citeKey(m: CiteInput): string {
  const first = m.authors.map((a) => splitName(a).family).find(Boolean) ?? ''
  const family = first.toLowerCase().replace(/[^a-z]/g, '') || 'paper'
  const word = clean(m.title)
    .split(/\s+/)
    .find((w) => /^[A-Za-z]{4,}[.:,;?]?$/.test(w))
  return `${family}${clean(m.year) || 'nd'}${(word ?? 'untitled').toLowerCase().replace(/[^a-z]/g, '')}`
}

/** 一篇论文的 BibTeX 条目 */
export function bibtex(m: CiteInput, key: string): string {
  const type = pubTypeOf(m)
  const fields: Array<[string, string]> = []
  const add = (name: string, value: string | null | undefined): void => {
    const v = clean(value)
    if (v) fields.push([name, tex(v)])
  }
  add('author', m.authors.map(bibName).filter(Boolean).join(' and '))
  add('title', m.title)
  if (type === 'conference' || type === 'chapter') add('booktitle', m.journal)
  else if (type === 'journal') add('journal', m.journal)
  add('year', m.year)
  add('volume', m.volume)
  add('number', m.issue)
  add('pages', m.pages)
  if (type !== 'journal' && type !== 'conference') add(type === 'thesis' ? 'school' : type === 'report' ? 'institution' : 'publisher', m.publisher)
  const arxiv = /arxiv\.org\/(?:abs|pdf)\/([\d.]+v?\d*)/i.exec(m.url ?? '')?.[1] ?? /10\.48550\/arxiv\.(\d+\.\d+)/i.exec(m.doi ?? '')?.[1]
  if (type === 'preprint' && arxiv) add('note', `arXiv:${arxiv}`)
  add('doi', m.doi)
  add('url', m.url)
  const lines = fields.map(([name, value], i) => `  ${name.padEnd(9)}= {${value}}${i < fields.length - 1 ? ',' : ''}`)
  return [`@${BIB_TYPE[type]}{${key},`, ...lines, '}'].join('\n')
}

/** 几篇论文的参考文献表：GB/T 7714 按顺序编号（只有一篇时不编号）；BibTeX 一条空一行，引用键不重复 */
export function bibliography(items: CiteInput[], style: CiteStyle, opts: CiteOptions = {}): string {
  if (style === 'gbt7714') {
    const numbered = items.length > 1
    return items.map((m, i) => gbt7714(m, { ...opts, number: numbered ? i + 1 : undefined })).join('\n')
  }
  const used = new Set<string>()
  return items
    .map((m) => {
      let key = citeKey(m)
      for (let n = 1; used.has(key); n++) key = `${citeKey(m)}${String.fromCharCode(96 + n)}`
      used.add(key)
      return bibtex(m, key)
    })
    .join('\n\n')
}
