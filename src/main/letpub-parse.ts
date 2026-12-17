/**
 * 解析 LetPub 期刊页的 HTML：搜索结果页（按 ISSN 或期刊名搜）和期刊详情页。
 *
 * 只取页面上公开显示的内容。LetPub 把"最新影响因子"的精确值和 JCR 分区（Q1–Q4）放在登录之后，
 * 这两样这里不取；列表页公开的影响因子（一位小数）可以用。
 * 纯函数，不联网、不依赖 Electron，可以用保存下来的页面直接测。
 */

export interface LetPubSearchRow {
  /** LetPub 的期刊编号，拼详情页地址用 */
  id: number
  name: string
  issn: string
  impactFactor: number | null
  hIndex: number | null
  citeScore: number | null
  /** 新锐期刊分区表（2026 年起接替中科院分区表）的大类分区，如 "1区" */
  xrZone: string | null
  major: string | null
  minors: string[]
  /** 收录类型：SCIE / SSCI / ESCI / AHCI … */
  indexed: string | null
  oa: string | null
}

export interface LetPubPartition {
  /** 表名："新锐期刊分区表" 或 "期刊分区表" */
  title: string
  /** 版本："2026年3月发布" / "2025年3月升级版" … */
  edition: string
  major: string | null
  majorZone: string | null
  top: string | null
  review: string | null
  minors: Array<{ name: string; zone: string | null }>
}

export interface LetPubDetail {
  name: string | null
  issn: string | null
  eIssn: string | null
  partitions: LetPubPartition[]
  if5: number | null
  ifRealtime: number | null
  hIndex: number | null
  citeScore: number | null
  sjr: number | null
  snip: number | null
  /** Scopus 的学科四分位与排名（每个学科一行） */
  scopus: Array<{ subject: string; q: string; rank: string }>
  /** 自引率，百分数 */
  selfCite: number | null
  perYear: number | null
  /** Gold OA 文章占比，百分数 */
  goldOa: number | null
  oa: string | null
  field: string | null
  publisher: string | null
  country: string | null
  /** 收录情况，如 "Science Citation Index Expanded (SCIE)" */
  coverage: string | null
  /** 在不在期刊分区表的预警名单里 */
  warning: string | null
}

/* ── 文本 ── */

const ENTITIES: Record<string, string> = { '&nbsp;': ' ', '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#39;': "'" }

/** 去标签、解实体、压空白 */
export const plain = (s: string): string =>
  s
    .replace(/<[^>]+>/g, ' ')
    .replace(/&(?:nbsp|amp|lt|gt|quot|#39);/g, (e) => ENTITIES[e] ?? e)
    .replace(/\s+/g, ' ')
    .trim()

/** `<br>` 分隔的几行文字 */
const lines = (s: string): string[] =>
  s
    .split(/<br\s*\/?>/i)
    .map(plain)
    .filter(Boolean)

const num = (s: string | undefined | null): number | null => {
  const m = s ? /-?\d+(?:\.\d+)?/.exec(s) : null
  return m ? Number(m[0]) : null
}

/** 一句话里的最后一个数（"截止2026年9月20日：6.606" 取 6.606） */
const lastNum = (s: string): number | null => {
  const all = s.match(/-?\d+(?:\.\d+)?/g)
  return all ? Number(all[all.length - 1]) : null
}

/** 一个格子里当前显示的分区："1区"。页面把其它年份的分区放在 display:none 的 span 里 */
const visibleZone = (cell: string): string | null => {
  const spans = [...cell.matchAll(/<span([^>]*)>([^<]*\d区[^<]*)<\/span>/gi)]
  const shown = spans.find((m) => !/display\s*:\s*none/i.test(m[1] ?? ''))
  if (shown) return plain(shown[2] ?? '')
  const m = /(\d区)/.exec(plain(cell))
  return m ? (m[1] ?? null) : null
}

/** 学科名：去掉格子里的分区标记，"工程技术 1区 2区" → "工程技术" */
const nameOnly = (cell: string): string => plain(cell.replace(/<span[\s\S]*?<\/span>/gi, ''))

const yesNo = (cell: string): string | null => {
  const t = plain(cell).toUpperCase()
  return t === '是' || t === '否' ? t : t === 'N/A' ? 'N/A' : null
}

/** 0 当作没有（没进 JCR 的期刊，页面上这几项写的是 0） */
const nz = (v: number | null): number | null => (v === 0 ? null : v)

/** 详情页的 OA 一栏写成 "Yes (Hybrid，可自选是否OA)"、"Yes"、"No"：统一成 Yes / No / 混合OA */
const oaNorm = (s: string): string | null => {
  if (!s) return null
  if (/hybrid|混合/i.test(s)) return '混合OA'
  if (/^yes/i.test(s)) return 'Yes'
  if (/^no/i.test(s)) return 'No'
  return null
}

export const normIssn = (s: string | null | undefined): string => (s ?? '').replace(/[^0-9Xx]/g, '').toUpperCase()

/* ── 把页面解析成表格树 ── */

interface Cell {
  /** 格子里的原始 HTML（内嵌的表还在里面） */
  html: string
  tables: Table[]
}
interface Row {
  cells: Cell[]
}
interface Table {
  rows: Row[]
  /** 这张表开始之前的一小段 HTML：有些表的标题和版本写在紧挨着的上一行 */
  before: string
}

/** 一张表的解析状态：当前行、还没闭合的格子 */
interface Frame {
  table: Table
  row: Row | null
  open: { cell: Cell; from: number } | null
}

/** 解析页面里所有的表格，内嵌的表挂在所在格子上。每张表各管各的行和格子，互不干扰 */
export function parseTables(html: string): Table[] {
  const top: Table[] = []
  const stack: Frame[] = []
  const cur = (): Frame | undefined => stack[stack.length - 1]
  const closeCell = (end: number): void => {
    const f = cur()
    if (!f || !f.open) return
    f.open.cell.html = clean.slice(f.open.from, end)
    if (!f.row) f.row = { cells: [] }
    f.row.cells.push(f.open.cell)
    f.open = null
  }
  const closeRow = (): void => {
    const f = cur()
    if (f && f.row && f.row.cells.length > 0) f.table.rows.push(f.row)
    if (f) f.row = null
  }
  // 先清掉脚本、样式和带悬浮说明的 <i>（它的属性里有大于号，会搅乱标签边界）
  const clean = html
    .replace(/<script\b[\s\S]*?<\/script>|<style\b[\s\S]*?<\/style>/gi, '')
    .replace(/<i\b(?:[^>"]|"[^"]*")*>[\s\S]*?<\/i>/gi, '')
  for (const m of clean.matchAll(/<(\/?)(table|tr|td|th)\b[^>]*>/gi)) {
    const closing = m[1] === '/'
    const name = (m[2] ?? '').toLowerCase()
    if (name === 'table') {
      if (closing) {
        if (stack.length > 0) {
          closeCell(m.index)
          closeRow()
          stack.pop()
        }
      } else {
        const t: Table = { rows: [], before: clean.slice(Math.max(0, m.index - 1500), m.index) }
        ;(cur()?.open?.cell.tables ?? top).push(t)
        stack.push({ table: t, row: null, open: null })
      }
    } else if (name === 'tr') {
      closeCell(m.index)
      closeRow()
      if (!closing) {
        const f = cur()
        if (f) f.row = { cells: [] }
      }
    } else {
      closeCell(m.index)
      if (!closing) {
        const f = cur()
        if (f) f.open = { cell: { html: '', tables: [] }, from: m.index + m[0].length }
      }
    }
  }
  return top
}

/** 页面里所有的表（含内嵌的） */
function allTables(tables: Table[]): Table[] {
  const out: Table[] = []
  const walk = (ts: Table[]): void => {
    for (const t of ts) {
      out.push(t)
      for (const r of t.rows) for (const c of r.cells) walk(c.tables)
    }
  }
  walk(tables)
  return out
}

/** 所有表格（含内嵌的）里的所有行 */
function allRows(tables: Table[]): Row[] {
  return allTables(tables).flatMap((t) => t.rows)
}

/* ── 搜索结果页 ── */

const INDEX_NAME = /^(?:SCI|SCIE|SSCI|ESCI|AHCI)$/

/** 收录类型那一格："SCIE"、"SCI SCIE"（前面是图标说明）取最后一个词；"无" 表示没有收录 */
const indexedOf = (texts: string[]): string | null => {
  const cell = texts.find((t) => t.split(/\s+/).every((w) => INDEX_NAME.test(w)))
  if (!cell) return null
  const words = cell.split(/\s+/)
  return words[words.length - 1] ?? null
}

/** 是否 OA 那一格：Yes / No / Hybrid（混合 OA） */
const oaOf = (texts: string[]): string | null => {
  const t = texts.find((x) => /^(Yes|No|Hybrid|混合OA)$/.test(x))
  return t === 'Hybrid' ? '混合OA' : (t ?? null)
}

export function parseLetPubSearch(html: string): LetPubSearchRow[] {
  return allRows(parseTables(html)).flatMap((row) => {
    const joined = row.cells.map((c) => c.html).join('\u0001')
    const id = Number(/journalid=(\d+)&page=journalapp&view=detail/.exec(joined)?.[1])
    if (!Number.isInteger(id) || row.cells.length < 6) return []
    const texts = row.cells.map((c) => plain(c.html))
    const field = row.cells.find((c) => plain(c.html).includes('大类：'))?.html ?? ''
    const fieldLines = lines(field)
    // "未录"是不在分区表里，"无"是没有 SCI 收录：这时列表上的 "IF: 0" "h-index: 0" 不是真的数
    const listed = !texts.some((t) => t === '未录' || t === '无')
    const strip = (prefix: string): string[] => fieldLines.filter((t) => t.startsWith(prefix)).map((t) => t.slice(prefix.length).trim()).filter(Boolean)
    return [
      {
        id,
        name: plain(/<a[^>]*journalid=\d+[^>]*>([\s\S]*?)<\/a>/i.exec(joined)?.[1] ?? ''),
        issn: texts[0]?.match(/\d{4}-\d{3}[\dXx]/)?.[0]?.toUpperCase() ?? '',
        impactFactor: listed ? num(/IF:\s*(-?[\d.]+)/i.exec(plain(joined))?.[1]) : null,
        hIndex: listed ? num(/h-index:\s*(\d+)/i.exec(plain(joined))?.[1]) : null,
        citeScore: num(/CiteScore:\s*(-?[\d.]+)/i.exec(plain(joined))?.[1]),
        xrZone: texts.find((t) => /^[1-4]区$/.test(t)) ?? null,
        major: strip('大类：')[0] ?? null,
        minors: strip('小类：'),
        indexed: indexedOf(texts),
        oa: oaOf(texts)
      }
    ]
  })
}

/* ── 详情页 ── */

function parsePartitionTable(table: Table): LetPubPartition | null {
  const headIdx = table.rows.findIndex((r) => {
    const t = r.cells.map((c) => plain(c.html))
    return t.includes('大类学科') && t.includes('Top期刊')
  })
  if (headIdx < 0) return null
  const row = table.rows[headIdx + 1]
  if (!row || row.cells.length < 2) return null
  // 表名和版本紧挨着写在表的前面："《新锐期刊分区表》 （ 2026年3月发布 ）"、"期刊分区表 （ 2025年3月升级版 ）"
  const captions = [...plain(table.before).matchAll(/(《[^》]*》|期刊分区表)\s*[（(]\s*([^（）()]{2,40}?)\s*[）)]/g)]
  const last = captions[captions.length - 1]
  const title = last ? (last[1] ?? '').replace(/[《》]/g, '') : '期刊分区表'
  const edition = last ? (last[2] ?? '') : ''
  const majorCell = row.cells[0]!.html
  const small = row.cells[1]?.tables[0]
  return {
    title,
    edition,
    major: nameOnly(majorCell) || null,
    majorZone: visibleZone(majorCell),
    top: yesNo(row.cells[row.cells.length - 2]?.html ?? ''),
    review: yesNo(row.cells[row.cells.length - 1]?.html ?? ''),
    minors: small
      ? small.rows.flatMap((r) => {
          const name = lines(r.cells[0]?.html ?? '').join(' ')
          return name ? [{ name, zone: visibleZone(r.cells[1]?.html ?? '') }] : []
        })
      : []
  }
}

export function parseLetPubDetail(html: string): LetPubDetail {
  const tables = allTables(parseTables(html))
  const rows = tables.flatMap((t) => t.rows)
  // "标签 | 内容"两格一行的，就是详情页的基本信息和指标（个别行后面还多一格广告之类；
  // 四格以上的都是别的表的表头，像 "CiteScore | SJR | SNIP | 排名"）
  const fields = new Map<string, Cell>()
  for (const r of rows) {
    if (r.cells.length < 2 || r.cells.length > 3) continue
    const k = plain(r.cells[0]!.html)
    if (!k || k.length > 40 || /^[\d.\s]+$/.test(k) || fields.has(k)) continue
    fields.set(k, r.cells[1]!)
  }
  // 先找以这个标签结尾的（"2025-2026自引率" 对 "自引率"），找不到再放宽到"包含"
  const pick = (label: string): Cell | undefined => {
    let loose: Cell | undefined
    for (const [k, v] of fields) {
      if (k === label || k.endsWith(label)) return v
      loose ??= k.includes(label) ? v : undefined
    }
    return loose
  }
  const val = (label: string): string => plain(pick(label)?.html ?? '')

  // CiteScore 那一格里面是一张小表：表头 CiteScore | SJR | SNIP | 排名，第二行是数，排名格里又是一张学科小表。
  // 按表头的样子找这张小表，不靠标签文字
  const csTable = tables.find(
    (t) => t.rows[0]?.cells.length >= 3 && plain(t.rows[0].cells[0]!.html) === 'CiteScore' && plain(t.rows[0].cells[1]!.html) === 'SJR'
  )
  const csRow = csTable?.rows.find((r) => r.cells.length >= 3 && num(plain(r.cells[0]!.html)) !== null)
  const subjectTable = csRow?.cells[3]?.tables[0]
  const scopus = (subjectTable?.rows ?? []).flatMap((r) => {
    const l = lines(r.cells[0]?.html ?? '')
    return l.length >= 2 ? [{ subject: l[1]!.replace(/^小类：\s*/, ''), q: plain(r.cells[1]?.html ?? ''), rank: plain(r.cells[2]?.html ?? '') }] : []
  })

  const warningText = val('预警名单')
  return {
    name: plain(pick('期刊名字')?.html ?? '').split('（')[0]?.trim() || null,
    issn: val('期刊ISSN') || null,
    eIssn: val('E-ISSN') || null,
    partitions: tables.map(parsePartitionTable).filter((p): p is LetPubPartition => p !== null),
    // 没进 JCR 的期刊这几项在页面上写的是 0，当成没有
    if5: nz(num(val('五年IF'))),
    ifRealtime: lastNum(val('实时影响因子')),
    hIndex: nz(num(val('h-index'))),
    citeScore: csRow ? num(plain(csRow.cells[0]!.html)) : null,
    sjr: csRow ? num(plain(csRow.cells[1]!.html)) : null,
    snip: csRow ? num(plain(csRow.cells[2]!.html)) : null,
    scopus,
    selfCite: num(val('自引率')),
    perYear: nz(num(val('年文章数'))),
    goldOa: num(val('Gold OA')),
    oa: oaNorm(val('是否OA')),
    field: val('涉及的研究方向') || null,
    publisher: val('出版商') || null,
    country: val('出版国家') || null,
    coverage: val('收录coverage') || val('SCI期刊收录') || null,
    warning: !warningText ? null : warningText.includes('不在预警名单中') && !/：\s*(高|中|低)/.test(warningText) ? '不在预警名单中' : warningText.slice(0, 80)
  }
}
