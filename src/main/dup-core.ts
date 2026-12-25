/** 查重的纯规则（不依赖 Electron，可单测）：标题规范化、DOI 规范化、相似度、并查集分组 */

export interface DupInput {
  id: number
  title: string | null
  doi: string | null
  year: string | null
  authors: string[]
}

/** 标题规范化：小写、去变音符号、去掉标点和空白，只留字母数字和汉字 */
export function normTitle(s: string | null | undefined): string {
  return (s ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9\u3400-\u9fff]+/g, '')
}

export function normDoi(s: string | null | undefined): string {
  const d = (s ?? '').trim().toLowerCase().replace(/^https?:\/\/(?:dx\.)?doi\.org\//, '').replace(/^doi:\s*/, '')
  return /^10\.\d{4,9}\//.test(d) ? d : ''
}

/** 第一作者的"姓"：两字段名的最后一个词；中文名取前两个字作为姓氏的近似；都没有返回空串 */
export function firstAuthorKey(authors: string[]): string {
  const a = (authors[0] ?? '').trim()
  if (!a) return ''
  if (/[\u3400-\u9fff]/.test(a)) return a.slice(0, 2)
  const parts = a.split(/\s+/)
  return (parts[parts.length - 1] ?? '').toLowerCase().replace(/[^a-z]/g, '')
}

const tokens = (s: string): string[] =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9\u3400-\u9fff]+/g, ' ')
    .split(/\s+/)
    .filter((t) => t.length > 1 || /[\u3400-\u9fff]/.test(t))

/** 两个标题的贴合程度：西文按词重合、含汉字按相邻两字的重合（Dice） */
export function titleSim(a: string | null | undefined, b: string | null | undefined): number {
  const x0 = a ?? ''
  const y0 = b ?? ''
  if (!x0 || !y0) return 0
  if (/[\u3400-\u9fff]/.test(x0) || /[\u3400-\u9fff]/.test(y0)) {
    const bg = (s: string): string[] => {
      const c = [...s.replace(/\s+/g, '')]
      const out: string[] = []
      for (let i = 0; i + 1 < c.length; i++) out.push((c[i] ?? '') + (c[i + 1] ?? ''))
      return out
    }
    const x = bg(x0)
    const y = bg(y0)
    if (x.length === 0 || y.length === 0) return 0
    const m = new Map<string, number>()
    for (const g of x) m.set(g, (m.get(g) ?? 0) + 1)
    let common = 0
    for (const g of y) {
      const c = m.get(g) ?? 0
      if (c > 0) {
        common++
        m.set(g, c - 1)
      }
    }
    return (2 * common) / (x.length + y.length)
  }
  const ta = new Set(tokens(x0))
  const tb = new Set(tokens(y0))
  if (ta.size === 0 || tb.size === 0) return 0
  let common = 0
  for (const t of ta) if (tb.has(t)) common++
  return common / Math.min(ta.size, tb.size)
}

/** 找出重复的组（每组至少两篇）：DOI 相同、规范化标题相同且够长、
 *  或标题贴合度 ≥ 0.9 且第一作者相同、年份相差不超过 1 */
export function findDuplicateGroups(items: DupInput[]): number[][] {
  const parent = new Map<number, number>()
  const find = (x: number): number => {
    let r = x
    while (parent.get(r) !== r) r = parent.get(r) as number
    let c = x
    while (parent.get(c) !== r) {
      const n = parent.get(c) as number
      parent.set(c, r)
      c = n
    }
    return r
  }
  const union = (a: number, b: number): void => {
    const ra = find(a)
    const rb = find(b)
    if (ra !== rb) parent.set(rb, ra)
  }
  for (const it of items) parent.set(it.id, it.id)

  // 1) DOI
  const byDoi = new Map<string, number>()
  for (const it of items) {
    const d = normDoi(it.doi)
    if (!d) continue
    const prev = byDoi.get(d)
    if (prev !== undefined) union(prev, it.id)
    else byDoi.set(d, it.id)
  }
  // 2) 规范化标题相同的
  const byTitle = new Map<string, number>()
  for (const it of items) {
    const t = normTitle(it.title)
    if (t.length < 12) continue
    const prev = byTitle.get(t)
    if (prev !== undefined) union(prev, it.id)
    else byTitle.set(t, it.id)
  }
  // 3) 标题很像 + 第一作者相同 + 年份差 ≤ 1：只在"第一作者相同"或"标题前 10 个字相同"的候选里两两比
  const bucket = new Map<string, number[]>()
  for (const it of items) {
    const keys = new Set<string>()
    const a = firstAuthorKey(it.authors)
    if (a.length >= 2) keys.add(`a:${a}`)
    const t = normTitle(it.title)
    if (t.length >= 10) keys.add(`t:${t.slice(0, 10)}`)
    for (const k of keys) {
      const arr = bucket.get(k) ?? []
      arr.push(it.id)
      bucket.set(k, arr)
    }
  }
  const byId = new Map(items.map((x) => [x.id, x]))
  const seen = new Set<string>()
  for (const ids of bucket.values()) {
    if (ids.length < 2 || ids.length > 400) continue
    for (let i = 0; i < ids.length; i++) {
      for (let j = i + 1; j < ids.length; j++) {
        const a = ids[i] as number
        const b = ids[j] as number
        const key = a < b ? `${a}:${b}` : `${b}:${a}`
        if (seen.has(key)) continue
        seen.add(key)
        const x = byId.get(a) as DupInput
        const y = byId.get(b) as DupInput
        const fa = firstAuthorKey(x.authors)
        if (!fa || fa !== firstAuthorKey(y.authors)) continue
        const ya = Number(x.year)
        const yb = Number(y.year)
        if (Number.isFinite(ya) && Number.isFinite(yb) && Math.abs(ya - yb) > 1) continue
        if (titleSim(x.title, y.title) >= 0.9) union(a, b)
      }
    }
  }

  const groups = new Map<number, number[]>()
  for (const it of items) {
    const r = find(it.id)
    const arr = groups.get(r) ?? []
    arr.push(it.id)
    groups.set(r, arr)
  }
  return [...groups.values()].filter((g) => g.length > 1)
}
