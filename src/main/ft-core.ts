/** 全文检索的纯函数（不依赖 Electron，可单测）：分词与查询表达式 */

const CJK_RUN = /[\u3400-\u9fff\uf900-\ufaff\u3040-\u30ff\uac00-\ud7af]+/g
const WORD_RUN = /[a-z0-9][a-z0-9\-']*/g

/** 一段文字 → 索引里的 token 串：中文（及日文假名、韩文）按相邻两字、西文按单词（小写） */
export function tokenize(text: string): string {
  const out: string[] = []
  if (!text) return ''
  const lower = text.toLowerCase()
  for (const m of lower.matchAll(CJK_RUN)) {
    const run = m[0]
    const chars = [...run]
    for (let i = 0; i + 1 < chars.length; i++) out.push(chars[i] + chars[i + 1])
  }
  const latin = lower.replace(CJK_RUN, ' ')
  for (const m of latin.matchAll(WORD_RUN)) {
    const w = m[0]
    if (w.length >= 1) out.push(w)
  }
  return out.join(' ')
}

export interface QueryTerm {
  /** 用来在原文里找位置、做高亮的那个词（小写） */
  term: string
  /** 中文：切成二元组 */
  bigrams?: string[]
}

/** 用户输入的查询 → 用空格分开的几个词（保留中文、英文、数字） */
export function queryTerms(q: string): QueryTerm[] {
  const terms: QueryTerm[] = []
  for (const raw of q.toLowerCase().split(/\s+/)) {
    const t = raw.trim()
    if (!t) continue
    if (/[\u3400-\u9fff\uf900-\ufaff\u3040-\u30ff\uac00-\ud7af]/.test(t)) {
      const runs = t.match(CJK_RUN) ?? []
      const bigrams: string[] = []
      for (const run of runs) {
        const chars = [...run]
        for (let i = 0; i + 1 < chars.length; i++) bigrams.push(chars[i] + chars[i + 1])
      }
      if (bigrams.length > 0) terms.push({ term: t, bigrams })
      else terms.push({ term: t })
    } else {
      // 去掉 FTS5 查询里的特殊字符
      const clean = t.replace(/["*():^{}\[\]]/g, '')
      if (clean) terms.push({ term: clean })
    }
  }
  return terms
}

/** 查哪些页匹配：FTS5 的 MATCH 表达式。中文用二元组短语（相邻 token），西文用前缀匹配 */
export function buildMatch(terms: QueryTerm[]): string {
  const parts: string[] = []
  for (const t of terms) {
    if (t.bigrams && t.bigrams.length > 0) parts.push(`"${t.bigrams.join(' ')}"`)
    else if (/^[a-z0-9\-']+$/.test(t.term)) parts.push(`"${t.term}"*`)
  }
  return parts.join(' AND ')
}
