/**
 * 论文下载的纯逻辑：用户的一行输入怎么读、DOI 归哪个库、标题是不是同一篇、现在是不是自动任务的时段。
 * 纯函数，不联网、不依赖 Electron，可以直接在 Node 里测。
 */
import type { FetchDb } from '../shared/types'

export const DOI_ANY = /10\.\d{4,9}\/[^\s"'<>)\]};,]+/i

/** 末尾的句点、逗号去掉之后，像不像一个 DOI */
export const cleanDoi = (s: string | undefined): string | null => {
  const m = s?.trim().replace(/[.,;]+$/, '')
  return m && /^10\.\d{4,9}\/\S+$/i.test(m) ? m : null
}

/** DOI 的前缀对应哪家出版社（只是给界面先标个大概；到底走哪个适配器由「论文下载」系统按 doi.org 的跳转决定） */
export const dbOf = (doi: string): FetchDb =>
  /^10\.1109\//i.test(doi) ? 'ieee'
  : /^10\.1016\//i.test(doi) ? 'sciencedirect'
  : /^(10\.1007|10\.1038|10\.1186)\//i.test(doi) ? 'springer'
  : 'other'

export interface Parsed {
  kind: 'doi' | 'url' | 'title'
  doi: string | null
  /** ScienceDirect 的 PII（S 开头）、IEEE 的文章号 */
  ident: string | null
  db: FetchDb
  /** 认不出时的说明 */
  error: string | null
}

/** 一行输入像什么：DOI、链接还是标题。链接里能直接读出 DOI / 文章号的就地读出来 */
export function parseLine(raw: string): Parsed {
  const s = raw.trim()
  if (/^10\.\d{4,9}\/\S+$/i.test(s)) return { kind: 'doi', doi: cleanDoi(s), ident: null, db: dbOf(s), error: null }
  if (/^https?:\/\//i.test(s)) {
    let m = /doi\.org\/(10\.\d{4,9}\/[^\s?#]+)/i.exec(s) ?? /[?&]doi=(10\.\d{4,9}\/[^&#\s]+)/i.exec(s)
    if (m) {
      const doi = cleanDoi(m[1])
      if (doi) return { kind: 'url', doi, ident: null, db: dbOf(doi), error: null }
    }
    if ((m = /link\.springer\.com\/(?:article|chapter)\/(10\.\d{4,9}\/[^\s?#]+)/i.exec(s))) {
      const doi = cleanDoi(m[1])
      if (doi) return { kind: 'url', doi, ident: null, db: 'springer', error: null }
    }
    if ((m = /(?:www\.)?nature\.com\/articles\/([a-z0-9-]+)/i.exec(s))) return { kind: 'url', doi: `10.1038/${m[1]}`, ident: null, db: 'springer', error: null }
    if ((m = /sciencedirect\.com\/.*\/pii\/(S[\dA-Za-z]+)/i.exec(s))) return { kind: 'url', doi: null, ident: m[1] as string, db: 'sciencedirect', error: null }
    // IEEE 的链接有两种：/document/<号> 和 /abstract/document/<号>
    if ((m = /ieeexplore\.ieee\.org\/(?:abstract\/)?document\/(\d+)/i.exec(s))) return { kind: 'url', doi: null, ident: m[1] as string, db: 'ieee', error: null }
    if ((m = /arxiv\.org\/(?:abs|pdf|html)\/([\d.]+(?:v\d+)?)/i.exec(s))) {
      const doi = `10.48550/arXiv.${(m[1] as string).replace(/v\d+$/, '')}`
      return { kind: 'url', doi, ident: null, db: 'other', error: null }
    }
    const loose = DOI_ANY.exec(s)
    if (loose) {
      const doi = cleanDoi(loose[0])
      if (doi) return { kind: 'url', doi, ident: null, db: dbOf(doi), error: null }
    }
    return { kind: 'url', doi: null, ident: null, db: 'other', error: '这个链接里认不出 DOI，请粘贴 DOI 或论文标题' }
  }
  const tokens = s.match(/[a-z0-9]+|[\u3400-\u9fff]/gi) ?? []
  if (tokens.length < 4) return { kind: 'title', doi: null, ident: null, db: 'other', error: '认不出这是 DOI 还是标题' }
  return { kind: 'title', doi: null, ident: null, db: 'other', error: null }
}

const normTitle = (t: string | null | undefined): string => (t ?? '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()

/** 两个标题说的是不是同一篇：规范化后一样，或者一个被截短了（短的那个够长，并且截在词与词之间）。
 *  不能只看前几十个字符——"…, Part I" 和 "…, Part II" 开头完全一样 */
export function sameTitle(a: string | null | undefined, b: string | null | undefined): boolean {
  const x = normTitle(a)
  const y = normTitle(b)
  if (x.length < 20 || y.length < 20) return false
  if (x === y) return true
  const [short, long] = x.length <= y.length ? [x, y] : [y, x]
  return short.length >= 40 && long.startsWith(short) && !/[a-z0-9]/.test(long[short.length] ?? '')
}

/** 自动任务的时段（那套系统每天 04:00–07:30 跑日报、周一 09:00 起跑每周下载）。
 *  这时登录 VPN 会把它们挤掉线：同一个账号只有一个会话 */
export function scheduleWarning(now: Date = new Date()): string | null {
  const mins = now.getHours() * 60 + now.getMinutes()
  if (mins >= 4 * 60 && mins < 7 * 60 + 30) return '现在是每天 04:00–07:30 的日报自动化时段'
  if (now.getDay() === 1 && mins >= 9 * 60 && mins < 11 * 60) return '现在是周一 09:00 起的每周自动下载时段'
  return null
}
