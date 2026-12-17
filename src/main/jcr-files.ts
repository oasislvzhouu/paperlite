/**
 * 解析 ShowJCR 导出的期刊数据文件（CSV）：JCR（影响因子、各学科分区与排名）、中科院分区表、
 * 新锐期刊分区表、CCF 推荐目录。这些文件用户自己从 ShowJCR 的发布页下载后导入，不随应用分发。
 *
 * 纯函数，不联网、不依赖 Electron，可以拿文件直接测。
 */

export type JcrKind = 'jcr' | 'cas' | 'xr' | 'ccf'

/** 一行数据：key 是规范化后的 ISSN（去掉连字符，校验位大写），CCF 没有 ISSN，用的是 "name:" + 规范化刊名 */
export interface JcrFileRow {
  key: string
  data: unknown
}

export interface ParsedJcrFile {
  kind: JcrKind
  year: string
  /** CCF 目录是国际的还是中文的；其它文件为空串 */
  scope: '' | 'intl' | 'zh'
  rows: JcrFileRow[]
}

/* ── CSV ── */

/** 解析 CSV：引号里的逗号、换行不算分隔，两个连着的双引号是一个双引号 */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = []
  let row: string[] = []
  let field = ''
  let quoted = false
  const s = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
  for (let i = 0; i < s.length; i++) {
    const c = s[i] as string
    if (quoted) {
      if (c === '"') {
        if (s[i + 1] === '"') {
          field += '"'
          i++
        } else quoted = false
      } else field += c
    } else if (c === '"' && field.trim() === '') quoted = true
    else if (c === ',') {
      row.push(field)
      field = ''
    } else if (c === '\n' || c === '\r') {
      if (c === '\r' && s[i + 1] === '\n') i++
      row.push(field)
      field = ''
      rows.push(row)
      row = []
    } else field += c
  }
  if (field !== '' || row.length > 0) {
    row.push(field)
    rows.push(row)
  }
  return rows
}

/* ── 公共小工具 ── */

/** "0888-3270" → "08883270"；不是 ISSN 的样子就返回空串 */
export const issnKey = (s: string | undefined | null): string => {
  const v = (s ?? '').replace(/[^0-9Xx]/g, '').toUpperCase()
  return /^\d{7}[\dX]$/.test(v) ? v : ''
}

/** 刊名规范化：大写，只留字母数字和汉字。
 *  "IEEE Transactions on Instrumentation and Measurement" → "IEEETRANSACTIONSONINSTRUMENTATIONANDMEASUREMENT" */
export const nameKey = (s: string | null | undefined): string =>
  (s ?? '')
    .toUpperCase()
    .replace(/[^A-Z0-9\u3400-\u9fff\uf900-\ufaff]/g, '')

/** "1 [42/1437]"、"3 [168/495]"、"1 区" → { zone: "1区", rank: "42/1437" } */
const parseZone = (s: string | undefined): { zone: string | null; rank: string | null } => {
  const t = (s ?? '').trim()
  const m = /^([1-4])\s*(?:区)?\s*(?:\[([^\]]*)\])?/.exec(t)
  if (!m) return { zone: null, rank: null }
  return { zone: `${m[1]}区`, rank: (m[2] ?? '').replace(/\s+/g, '').trim() || null }
}

const clean = (s: string | undefined): string => (s ?? '').replace(/\s+/g, ' ').trim()
const yes = (s: string): boolean => clean(s) === '是'
const num = (s: string): number | null => {
  const t = clean(s)
  return t && Number.isFinite(Number(t)) ? Number(t) : null
}

/** 按表头取一格；没有这一列返回空串 */
const celler = (header: string[]) => {
  const names = header.map((h) => h.trim())
  const idx = (name: string): number => names.indexOf(name)
  return {
    cell: (r: string[], name: string): string => {
      const i = idx(name)
      return i >= 0 ? (r[i] ?? '') : ''
    },
    idx,
    has: (name: string): boolean => names.includes(name),
    from: (prefix: string): string[] => names.filter((n) => n.startsWith(prefix)),
    /** 表头里以这段开头的第一列的位置（"CCF推荐类别（…）"后面的括注每年可能不同） */
    idxStarts: (prefix: string): number => names.findIndex((n) => n.startsWith(prefix))
  }
}

/** 识别文件类型 */
const kindOf = (header: string[]): { kind: JcrKind; ifYear: string } | null => {
  const c = celler(header)
  if (c.has('Web of Science') && c.from('IF(').length > 0 && c.has('ISSN') && c.has('EISSN'))
    return { kind: 'jcr', ifYear: /IF\((\d{4})\)/.exec(c.from('IF(')[0] ?? '')?.[1] ?? '' }
  if (c.has('ISSN/EISSN') && c.has('大类分区')) return { kind: 'cas', ifYear: '' }
  if (c.has('大类新锐分区')) return { kind: 'xr', ifYear: '' }
  if (c.from('CCF').length > 0 && (c.has('Journal') || c.has('刊物名称'))) return { kind: 'ccf', ifYear: '' }
  return null
}

const unique = (rows: JcrFileRow[]): JcrFileRow[] => {
  const seen = new Set<string>()
  return rows.filter((r) => {
    if (seen.has(r.key)) return false
    seen.add(r.key)
    return true
  })
}

/** 解析一个文件。认不出格式时抛错 */
export function parseJcrFile(text: string, fileName = ''): ParsedJcrFile {
  const table = parseCsv(text).filter((r) => r.some((x) => x.trim() !== ''))
  const header = table[0] ?? []
  const detected = kindOf(header)
  if (!detected) throw new Error(`认不出「${fileName}」的格式：不是 JCR、分区表或 CCF 目录的数据文件`)
  const c = celler(header)
  const { cell } = c
  const body = table.slice(1)
  // 表头里没有年份的文件（CCF 目录）从文件名取："CCFT2025-UTF8.csv" → "2025"
  const fileYear = /(?:JCR|FQBJCR|XR|CCFT|CCF(?:Chinese)?)(\d{4})/i.exec(fileName)?.[1] ?? ''
  const yearCol = header.map((h) => h.trim()).indexOf('年份')

  if (detected.kind === 'jcr') {
    const y = detected.ifYear
    const rows: JcrFileRow[] = []
    for (const r of body) {
      const categories = [1, 2, 3, 4, 5, 6].flatMap((i) => {
        const category = clean(cell(r, `Category_${i}`))
        return category
          ? [{ category, quartile: clean(cell(r, `IF Quartile(${y})_${i}`)) || null, rank: clean(cell(r, `IF Rank(${y})_${i}`)) || null }]
          : []
      })
      const data = { if: num(cell(r, `IF(${y})`)), wos: clean(cell(r, 'Web of Science')) || null, categories }
      for (const k of [issnKey(cell(r, 'ISSN')), issnKey(cell(r, 'EISSN'))]) if (k) rows.push({ key: k, data })
    }
    return { kind: 'jcr', year: y, scope: '', rows: unique(rows) }
  }

  if (detected.kind === 'cas') {
    const rows: JcrFileRow[] = []
    for (const r of body) {
      const zone = parseZone(cell(r, '大类分区'))
      const minors = [1, 2, 3, 4, 5, 6].flatMap((i) => {
        const name = clean(cell(r, `小类${i}`))
        return name ? [{ name, ...parseZone(cell(r, `小类${i}分区`)) }] : []
      })
      const data = {
        major: clean(cell(r, '大类')) || null,
        majorZone: zone.zone,
        majorRank: zone.rank,
        top: yes(cell(r, 'Top')),
        review: yes(cell(r, 'Review')),
        oa: yes(cell(r, 'Open Access')),
        wos: clean(cell(r, 'Web of Science')) || null,
        note: clean(cell(r, '标注')) || null,
        minors
      }
      for (const k of cell(r, 'ISSN/EISSN').split('/').map(issnKey)) if (k) rows.push({ key: k, data })
    }
    return { kind: 'cas', year: clean(body[0]?.[yearCol]) || fileYear, scope: '', rows: unique(rows) }
  }

  if (detected.kind === 'xr') {
    const rows: JcrFileRow[] = []
    for (const r of body) {
      const majors = ['', '2'].flatMap((n) => {
        const en = clean(cell(r, `大类${n}英文名`))
        const zh = clean(cell(r, `大类${n}中文名`))
        // 第一个大类的 Top 列就叫 "Top"，第二个是 "大类2Top"
        return en || zh
          ? [{ en: en || null, zh: zh || null, zone: parseZone(cell(r, `大类${n}新锐分区`)).zone, top: clean(cell(r, n ? `大类${n}Top` : 'Top')) === 'Top' }]
          : []
      })
      const minors = [1, 2, 3, 4, 5, 6].flatMap((i) => {
        const en = clean(cell(r, `小类${i}英文名`))
        const zh = clean(cell(r, `小类${i}中文名`))
        return en || zh ? [{ en: en || null, zh: zh || null, zone: parseZone(cell(r, `小类${i}新锐分区`)).zone }] : []
      })
      const data = {
        majors,
        minors,
        warning: clean(cell(r, '预警标记')) || null,
        name: clean(cell(r, '刊名')) || null,
        nameZh: clean(cell(r, '中文刊名')) || null,
        databases: clean(cell(r, '数据库')) || null
      }
      for (const k of [issnKey(cell(r, 'ISSN')), issnKey(cell(r, 'EISSN'))]) if (k) rows.push({ key: k, data })
    }
    return { kind: 'xr', year: clean(body[0]?.[yearCol]) || fileYear, scope: '', rows: unique(rows) }
  }

  // CCF：国际目录按英文刊名；中文目录（CCFT、CCFChinese）表头里有"主办单位"或"CN号"，按中文刊名。
  // 等级在 "CCF推荐类型" 列，计算领域分级目录（CCFT）在 "T分区" 列（T1 / T2 / T3）
  const zh = c.has('主办单位') || c.has('CN号')
  const typeCol = c.idxStarts('CCF推荐类型') >= 0 ? c.idxStarts('CCF推荐类型') : c.idx('T分区')
  const catCol = c.idxStarts('CCF推荐类别')
  const rows: JcrFileRow[] = []
  for (const r of body) {
    const type = clean(r[typeCol]) || null
    if (!type) continue
    // 国际目录里会议和刊物混在一张表里，只留刊物
    if (!zh && clean(r[catCol]).includes('会议')) continue
    const names = zh ? [clean(cell(r, '中文刊名') || r[0]), clean(cell(r, 'Journal'))].filter(Boolean) : [clean(cell(r, 'Journal'))].filter(Boolean)
    const data = zh
      ? { journal: (names[0] ?? '').replace(/^the\s+/i, ''), type }
      : { journal: clean(cell(r, 'Journal')), name: clean(cell(r, '刊物名称')) || null, field: clean(cell(r, '领域')) || null, type }
    for (const n of names) {
      const k = nameKey(n)
      if (k) rows.push({ key: `name:${k}`, data })
    }
  }
  return { kind: 'ccf', year: fileYear, scope: zh ? 'zh' : 'intl', rows: unique(rows) }
}
