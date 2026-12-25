/** 书架视图：论文卡片、分类、回收站、多选、悬停简介卡、拖入导入、卡片菜单 */
import './shelf.css'
import { openAiSettings } from './ai-settings-view'
import { h, hoverDelay, type Point } from './dom'
import { openReader } from './reader'
import { generateThumb } from './thumb'
import { openMetaEdit } from './meta-edit'
import type { Category, CiteStyle, ImportResult, JournalInfo, JournalZone, PaperMeta, PubType, ShelfItem, TagCount } from '../../shared/types'

const $ = <T extends HTMLElement>(sel: string): T => document.querySelector(sel) as T

/** 当前选中的分类：全部 / 未分类 / 回收站 / 某个分类的 id */
type CatSel = 'all' | 'none' | 'trash' | number

/** 正在显示的论文（书架上的，或者回收站里的） */
let items: ShelfItem[] = []
let shelfItems: ShelfItem[] = []
let trashItems: ShelfItem[] = []
/** 当前这一屏按顺序显示出来的论文（多选时"全选"和 Shift 连选用） */
let shown: ShelfItem[] = []
let categories: Category[] = []
let active: CatSel = 'all'
let aiReady = false
let hoverId: number | null = null

/* ── 标签、排序、阅读状态筛选 ── */

let tagCounts: TagCount[] = []
/** 按哪个标签筛（null = 不按标签筛）。和分类筛选互斥：点标签回到"全部论文"再按标签筛 */
let tagFilter: string | null = null
type SortKey = 'recent' | 'added' | 'title' | 'year' | 'journal'
let sortBy: SortKey = 'recent'
type ReadFilter = 'all' | 'unread' | 'reading' | 'done'
let readFilter: ReadFilter = 'all'

const readStateOf = (r: ShelfItem): 'unread' | 'reading' | 'done' => {
  if (r.page_count && r.last_page >= r.page_count && r.page_count > 0) return 'done'
  if (r.last_opened_at || r.last_page > 1) return 'reading'
  return 'unread'
}

const cmpTitle = (a: ShelfItem, b: ShelfItem): number =>
  displayTitle(a).localeCompare(displayTitle(b), 'zh-Hans-CN', { numeric: true, sensitivity: 'base' })

function sortItems(list: ShelfItem[]): ShelfItem[] {
  if (sortBy === 'recent') return list
  const arr = [...list]
  if (sortBy === 'added') return arr.sort((a, b) => b.added_at.localeCompare(a.added_at))
  if (sortBy === 'title') return arr.sort(cmpTitle)
  if (sortBy === 'year') return arr.sort((a, b) => (Number(b.meta?.year) || 0) - (Number(a.meta?.year) || 0) || cmpTitle(a, b))
  if (sortBy === 'journal')
    return arr.sort((a, b) => {
      const ja = a.meta?.journal ?? ''
      const jb = b.meta?.journal ?? ''
      if (!ja || !jb) return ja ? -1 : jb ? 1 : cmpTitle(a, b)
      return ja.localeCompare(jb, 'zh-Hans-CN', { sensitivity: 'base' }) || cmpTitle(a, b)
    })
  return arr
}

/* ── 多选 ── */

/** 选择模式开着时，点卡片是勾选而不是打开 */
let selecting = false
const selected = new Set<number>()
/** Shift 连选的起点 */
let anchorId: number | null = null

const inTrash = (): boolean => active === 'trash'

function toggleSelect(id: number, range: boolean): void {
  if (range && anchorId !== null && shown.some((r) => r.id === anchorId) && shown.some((r) => r.id === id)) {
    const a = shown.findIndex((r) => r.id === anchorId)
    const b = shown.findIndex((r) => r.id === id)
    for (const r of shown.slice(Math.min(a, b), Math.max(a, b) + 1)) selected.add(r.id)
  } else {
    if (selected.has(id)) selected.delete(id)
    else selected.add(id)
    anchorId = id
  }
  if (selected.size > 0) selecting = true
  render()
}

function clearSelection(rerender = true): void {
  const had = selected.size > 0 || selecting
  selected.clear()
  anchorId = null
  selecting = false
  if (had && rerender) render()
  else if (had) renderHead()
}

/** 选中的论文，按屏幕上的顺序 */
const selectedIds = (): number[] => shown.filter((r) => selected.has(r.id)).map((r) => r.id)

function renderSelBar(): void {
  $('#sel-bar').hidden = selected.size === 0
  if (selected.size > 0) $('#sel-count').textContent = `已选 ${selected.size} 篇`
  $('#select-btn').classList.toggle('on', selecting || selected.size > 0)
}

/** 复制几篇论文的参考文献表 */
async function copyCitations(ids: number[], style: CiteStyle): Promise<void> {
  const text = ids.length > 0 ? await window.paperlite.citeCopy(ids, style) : ''
  if (!text) {
    showToast('这几篇还没有出版信息，没有可复制的内容')
    return
  }
  showToast(style === 'gbt7714' ? `已复制 ${ids.length} 篇的参考文献（GB/T 7714）` : `已复制 ${ids.length} 篇的 BibTeX`)
}

/* ── 小工具 ── */

const fmtSize = (bytes: number): string =>
  bytes >= 1048576 ? `${(bytes / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`
const hasCjk = (s: string): boolean => /[\u4e00-\u9fff]/.test(s)
const displayTitle = (r: ShelfItem): string => r.meta?.title || r.title
const catsOf = (r: ShelfItem): Category[] =>
  r.categoryIds.map((id) => categories.find((c) => c.id === id)).filter((c): c is Category => !!c)
const progressOf = (r: ShelfItem): number =>
  r.last_page && r.page_count ? Math.min(100, Math.round((r.last_page / r.page_count) * 100)) : 0

/** 没查到期刊时，卡片第三行写什么 */
const sourceLine = (r: ShelfItem): string => {
  const m = r.meta
  if (!m) return '正在获取出版信息…'
  if (m.journal) return m.journal
  if (m.lookup_status === 'offline') return '没连上论文信息接口'
  if (m.lookup_status === 'failed') return '出版信息获取失败'
  return '没有查到出版信息'
}

/** 右下角的提示条 */
let toastTimer = 0
export function showToast(text: string): void {
  const t = $('#toast')
  t.textContent = text
  t.hidden = false
  clearTimeout(toastTimer)
  toastTimer = window.setTimeout(() => (t.hidden = true), 4200)
}

/* ── 弹层：卡片菜单、分类改名等都放在这一个容器里 ── */

let closePopover: (() => void) | null = null

/** 在 anchor 下方（放不下就在上方）弹出一块内容；点外面或按 Esc 关闭。返回关闭函数 */
export function openPopover(
  anchor: Element | Point,
  content: HTMLElement,
  opts: { width?: number; align?: 'start' | 'end' } = {}
): () => void {
  closePopover?.()
  const pop = $('#popover')
  pop.replaceChildren(content)
  pop.style.width = opts.width ? `${opts.width}px` : 'max-content'
  pop.hidden = false
  const pr = pop.getBoundingClientRect()
  let left: number
  let top: number
  if (anchor instanceof Element) {
    const r = anchor.getBoundingClientRect()
    left = opts.align === 'end' ? r.right - pr.width : r.left
    top = r.bottom + 6
    if (top + pr.height > window.innerHeight - 10) top = r.top - pr.height - 6
  } else {
    left = anchor.x
    top = anchor.y
  }
  pop.style.left = `${Math.max(10, Math.min(left, window.innerWidth - pr.width - 10))}px`
  pop.style.top = `${Math.max(10, Math.min(top, window.innerHeight - pr.height - 10))}px`
  const onDown = (e: PointerEvent): void => {
    const inside = e.target instanceof Node && (pop.contains(e.target) || (anchor instanceof Element && anchor.contains(e.target)))
    if (!inside) close()
  }
  const onKey = (e: KeyboardEvent): void => {
    if (e.key === 'Escape') close()
  }
  window.addEventListener('pointerdown', onDown, true)
  window.addEventListener('keydown', onKey)
  const close = (): void => {
    window.removeEventListener('pointerdown', onDown, true)
    window.removeEventListener('keydown', onKey)
    pop.hidden = true
    if (closePopover === close) closePopover = null
    pop.dispatchEvent(new CustomEvent('pl:popover-close'))
  }
  closePopover = close
  return close
}

const menuItem = (label: string, onClick: () => void, cls = ''): HTMLButtonElement => {
  const b = h<HTMLButtonElement>('button', { class: `menu-item ${cls}`, type: 'button' }, label)
  b.addEventListener('click', onClick)
  return b
}

/** 弹出一个带输入框的小面板；确定返回输入的内容，取消返回 null */
function askText(
  anchor: Element | Point,
  opts: { title: string; value?: string; placeholder?: string; confirm?: string }
): Promise<string | null> {
  return new Promise((resolve) => {
    const input = h<HTMLInputElement>('input', { class: 'menu-input', type: 'text', value: opts.value ?? '', placeholder: opts.placeholder ?? '' })
    let done = false
    const finish = (v: string | null): void => {
      if (done) return
      done = true
      close()
      resolve(v)
    }
    const box = h('div', { class: 'menu' },
      h('div', { class: 'menu-title' }, opts.title),
      h('div', { class: 'menu-row' }, input,
        h('button', { class: 'menu-btn primary', type: 'button' }, opts.confirm ?? '确定'),
        h('button', { class: 'menu-btn', type: 'button' }, '取消')))
    const [cancel, ok] = box.querySelectorAll<HTMLButtonElement>('.menu-btn')
    ok!.addEventListener('click', () => finish(input.value.trim() || null))
    cancel!.addEventListener('click', () => finish(null))
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') finish(input.value.trim() || null)
    })
    const close = openPopover(anchor, box, { width: 260 })
    box.addEventListener('pl:popover-close', () => finish(null), { once: true })
    input.focus()
    input.select()
  })
}

/* ── 悬停简介卡 ── */

function placeBeside(pop: HTMLElement, anchor: HTMLElement): void {
  const r = anchor.getBoundingClientRect()
  const pr = pop.getBoundingClientRect()
  let left = r.right + 14
  if (left + pr.width > window.innerWidth - 12) left = r.left - pr.width - 14
  if (left < 12) left = Math.max(12, Math.min(r.left, window.innerWidth - pr.width - 12))
  const top = Math.max(12, Math.min(r.top, window.innerHeight - pr.height - 12))
  pop.style.left = `${left}px`
  pop.style.top = `${top}px`
}

const fact = (k: string, v: string | Node, wide = false): Node => h('div', { class: 'fact' + (wide ? ' wide' : '') }, h('span', { class: 'k' }, k), h('span', { class: 'v' }, v))

const extLink = (text: string, url: string): Node => {
  const a = h('a', { class: 'ext', href: url, title: url }, text)
  a.addEventListener('click', (e) => {
    e.preventDefault()
    void window.paperlite.openExternal(url)
  })
  return a
}

/* ── 期刊的分区与指标 ── */

/** 分区标记的底色：1 区 / Q1 红，往下依次橙、黄、灰 */
const zoneClass = (z: string | null): string => {
  const n = /^([1-4])区$/.exec(z ?? '')?.[1] ?? /^q([1-4])$/i.exec(z ?? '')?.[1]
  return n ? `s${n}` : 'none'
}

/** "ENGINEERING, MECHANICAL 工程：机械" 这种英文名在前、中文名在后的，取中文名；没有中文就原样 */
const zhName = (name: string): string => /[\u3400-\u9fff][^A-Za-z]*$/.exec(name)?.[0]?.trim() || name
const enName = (name: string): string => name.replace(/[\u3400-\u9fff][^A-Za-z]*$/, '').trim()

/** "2025年3月升级版" → "2025 升级版"，"2026年3月发布" → "2026 发布"，"2025年" → "2025" */
const editionLabel = (s: string): string => s.replace(/年\d+月/, ' ').replace(/年$/, '').trim()

/** 数值原样显示，最多三位小数 */
const fmtNum = (n: number): string => String(Number(n.toFixed(3)))

/** 全大写的学科名改成首字母大写："ENGINEERING, MECHANICAL" → "Engineering, Mechanical" */
const titleCase = (s: string): string => s.toLowerCase().replace(/(^|[\s,&/])[a-z]/g, (c) => c.toUpperCase())

const badge = (z: string | null): Node => h('span', { class: `zb ${zoneClass(z)}` }, z ?? '未收录')

const zoneRow = (label: string, z: JournalZone | null): Node => {
  if (!z) return h('div', { class: 'hz' }, h('span', { class: 'hz-k' }, label), badge(null))
  const minors = z.minors.filter((x) => x.zone)
  return h('div', { class: 'hz' },
    h('span', { class: 'hz-k' }, label),
    badge(z.majorZone),
    h('span', { class: 'hz-v' },
      [z.major, z.top ? 'Top 期刊' : '', z.review ? '综述期刊' : ''].filter(Boolean).join(' · '),
      minors.length ? h('span', { class: 'hz-sub' }, `小类 ${minors.map((x) => `${zhName(x.name)} ${x.zone}`).join('、')}`) : null),
    h('span', { class: 'hz-ed' }, editionLabel(z.edition)))
}

/** JCR 的学科名在文件里只有英文：分区表的小类里中英文名都有，对得上的就写成中文 */
function jcrRow(j: JournalInfo): Node {
  const cats = j.jcr?.categories ?? []
  const best = cats.reduce<string | null>((b, c) => (c.quartile && (!b || c.quartile < b) ? c.quartile : b), null)
  const zh = new Map<string, string>()
  for (const z of [j.xr, j.cas]) {
    for (const mi of z?.minors ?? []) {
      const en = enName(mi.name).toUpperCase()
      if (en && en !== mi.name) zh.set(en, zhName(mi.name))
    }
  }
  return h('div', { class: 'hz' },
    h('span', { class: 'hz-k' }, 'JCR 分区'),
    badge(best),
    h('span', { class: 'hz-v' }, cats.length ? cats.map((c) => `${zh.get(c.category) ?? titleCase(c.category)}${c.rank ? ` ${c.rank}` : ''}`).join('、') : '未收录'),
    h('span', { class: 'hz-ed' }, j.jcr?.year ?? ''))
}

async function requeryJournal(r: ShelfItem): Promise<void> {
  await window.paperlite.refreshJournal(r.id)
  await refreshShelf()
}

/** 三张分区表各一行。LetPub 上查到过（或者文件里有）才写"未收录"，没查之前不乱写 */
function journalZones(r: ShelfItem): Node | null {
  const m = r.meta
  if (!m) return null
  const j = m.journalInfo
  if (!j) {
    return m.journal
      ? h('div', { class: 'fact wide dim' }, h('span', { class: 'k' }, '期刊分区'), h('span', { class: 'v' }, '没拿到期刊的 ISSN，查不了'))
      : null
  }
  const listed = j.state === 'ok'
  const rows: Node[] = []
  if (j.cas || listed) rows.push(zoneRow('中科院分区', j.cas))
  if (j.xr || listed) rows.push(zoneRow('新锐分区', j.xr))
  if (j.jcr) rows.push(jcrRow(j))
  else if (listed) rows.push(h('div', { class: 'hz' }, h('span', { class: 'hz-k' }, 'JCR 分区'), h('span', { class: 'dim', title: '在「设置 → 期刊数据」里导入 JCR 数据文件后显示' }, '导入 JCR 数据后显示')))
  if (j.warning && j.warning !== '不在预警名单中') rows.push(h('div', { class: 'hz-warn' }, `期刊分区表预警：${j.warning}`))
  const note =
    j.state === 'pending' ? '正在查询期刊的分区和影响因子…'
    : j.state === 'not_found' ? 'LetPub 上没有这本期刊'
    : j.state === 'error' ? `期刊指标没查到（${j.error ?? '出错'}）`
    : ''
  if (note) rows.push(h('div', { class: 'hz-note' }, note, j.state === 'pending' ? null : actionBtn('重查', () => void requeryJournal(r))))
  return rows.length ? h('div', { class: 'hc-zones' }, ...rows) : null
}

/** 影响因子等一串数，一行写完 */
function metricsLine(m: PaperMeta): Node | null {
  const j = m.journalInfo
  if (!j) return typeof m.impact_factor === 'number' ? fact('影响因子', fmtNum(m.impact_factor)) : null
  const parts: Node[] = []
  const piece = (k: string, v: string, title = ''): Node => h('span', { class: 'mx', title }, h('span', { class: 'mx-k' }, k), v)
  if (typeof j.impactFactor === 'number') {
    const exact = j.jcr && typeof j.jcr.impactFactor === 'number'
    parts.push(piece('影响因子', `${exact ? '' : '≈ '}${fmtNum(j.impactFactor)}${j.jcr ? `（${j.jcr.year}）` : ''}`,
      exact ? 'JCR 数据文件里的值' : 'LetPub 列表页上公开的值，只到一位小数；导入 JCR 数据文件后有精确值'))
  }
  if (typeof j.if5 === 'number') parts.push(piece('五年 IF', j.if5.toFixed(2)))
  if (typeof j.citeScore === 'number') parts.push(piece('CiteScore', fmtNum(j.citeScore), [typeof j.sjr === 'number' ? `SJR ${fmtNum(j.sjr)}` : '', typeof j.snip === 'number' ? `SNIP ${fmtNum(j.snip)}` : ''].filter(Boolean).join(' · ')))
  if (typeof j.hIndex === 'number') parts.push(piece('h 指数', String(j.hIndex)))
  if (typeof j.selfCite === 'number') parts.push(piece('自引率', `${fmtNum(j.selfCite)}%`))
  if (typeof j.perYear === 'number') parts.push(piece('年文章', String(j.perYear)))
  return parts.length ? h('div', { class: 'hc-metrics' }, ...parts) : null
}

function factsOf(r: ShelfItem): Node | null {
  const m = r.meta
  if (!m) return null
  const rows: Node[] = []
  if (m.journal) rows.push(fact('期刊', m.journal, true))
  const zones = journalZones(r)
  if (zones) rows.push(zones)
  const metrics = metricsLine(m)
  if (metrics) rows.push(metrics)
  if (m.year) rows.push(fact('年份', m.year))
  if (typeof m.cited_by === 'number') rows.push(fact('被引', String(m.cited_by)))
  if (typeof m.is_oa === 'boolean')
    rows.push(fact('开放获取', m.is_oa ? (m.oa_url ? extLink('是，可下载全文', m.oa_url) : '是') : '否'))
  // 收录与评级：收录类型、CCF、Scopus、预警，加上 EasyScholar 给的标记
  const j = m.journalInfo
  const qs = j?.scopus.map((s) => s.quartile).filter((q): q is string => /^Q[1-4]$/.test(q)) ?? []
  const tags = [
    ...m.zone_tags,
    j?.indexed ?? '',
    j?.ccf ? `CCF ${j.ccf}` : '',
    qs.length ? `Scopus ${qs.sort()[0]}${qs.length > 1 ? `（${qs.length} 个学科）` : ''}` : '',
    j?.warning === '不在预警名单中' ? '不在预警名单' : ''
  ].filter(Boolean)
  if (tags.length > 0) {
    const uniq = [...new Set(tags)]
    const subjects = j?.scopus.map((s) => `${s.subject} ${s.quartile}，${s.rank}`).join('\n')
    const notWarned = uniq.includes('不在预警名单')
    const rest = uniq.filter((t) => t !== '不在预警名单')
    rows.push(
      h('div', { class: 'fact wide', title: subjects ? `Scopus 各学科：\n${subjects}` : '' },
        h('span', { class: 'k' }, '收录与评级'),
        h('span', { class: 'v' }, rest.join('、'), notWarned ? [rest.length > 0 ? '、' : '', h('span', { class: 'dim' }, '不在预警名单')] : null)))
  }
  return rows.length ? h('div', { class: 'hc-facts' }, ...rows) : null
}

function summaryOf(r: ShelfItem): Node {
  const m = r.meta
  const box = h('div', { class: 'hc-sum' })
  const note = (text: string, action?: Node): Node => h('p', { class: 'hc-note' }, text, action ?? null)
  if (m?.summary) {
    box.appendChild(h('p', null, m.summary))
    box.appendChild(h('button', { class: 'hc-act', type: 'button', title: '让模型重写一遍简介' }, '重写'))
  } else if (!m || m.busy?.summary) box.appendChild(note('正在生成简介…'))
  else if (m.busy?.title || m.lookup_status === 'pending') box.appendChild(note('正在整理论文信息…'))
  else if (m.lookup_status === 'offline') box.appendChild(note('没连上论文信息接口，', actionBtn('重试', () => void relookup(r))))
  else if (!aiReady) box.appendChild(note('配置模型后可以自动生成简介和中文标题。', actionBtn('去设置', () => void openAiSettings())))
  else box.appendChild(note('还没有简介。', actionBtn('生成', () => void window.paperlite.regenerateSummary(r.id))))
  box.querySelector('.hc-act')?.addEventListener('click', () => void window.paperlite.regenerateSummary(r.id))
  return box
}

const actionBtn = (label: string, fn: () => void): Node => {
  const b = h('button', { class: 'hc-act', type: 'button' }, label)
  b.addEventListener('click', fn)
  return b
}

async function relookup(r: ShelfItem): Promise<void> {
  await window.paperlite.refreshMeta(r.id)
  await refreshShelf()
}

function hoverParts(r: ShelfItem): Node[] {
  const m = r.meta
  const title = displayTitle(r)
  const foreign = !hasCjk(title)
  const cats = catsOf(r)
  const parts: Node[] = []
  if (cats.length) parts.push(h('div', { class: 'hc-cats' }, cats.map((c) => h('span', { class: 'tag', style: `--dot:${c.color}` }, c.name))))
  // 外文论文：中文标题在上、原文在下；中文论文：原标题在上、英文标题在下
  const zh = foreign ? m?.title_zh : null
  parts.push(h('h3', { class: 'hc-title' }, zh || title))
  if (zh) parts.push(h('p', { class: 'hc-orig' }, title))
  else if (m?.title_en && m.title_en !== title) parts.push(h('p', { class: 'hc-orig' }, m.title_en))
  if (m?.authors?.length)
    parts.push(h('p', { class: 'hc-authors' }, m.authors.slice(0, 4).join(', ') + (m.authors.length > 4 ? ' 等' : '')))
  const facts = factsOf(r)
  if (facts) parts.push(facts)
  if (m?.keywords?.length)
    parts.push(h('p', { class: 'hc-kw' }, h('span', null, '关键词：'), m.keywords.slice(0, 8).join('、')))
  if (r.tags.length)
    parts.push(
      h('p', { class: 'hc-kw', title: r.tags.join('、') },
        h('span', null, '标签：'), r.tags.slice(0, 10).join('、') + (r.tags.length > 10 ? ` 等 ${r.tags.length} 个` : ''))
    )
  if (m?.remarks) parts.push(h('p', { class: 'hc-kw hc-remark', title: m.remarks }, h('span', null, '备注：'), m.remarks))
  parts.push(summaryOf(r))
  const progress = progressOf(r)
  parts.push(
    h('div', { class: 'hc-foot' },
      h('span', null, r.page_count ? `${r.page_count} 页，${fmtSize(r.size_bytes)}` : fmtSize(r.size_bytes)),
      progress || r.last_page > 1
        ? h('span', { class: 'hc-progress' }, h('span', { class: 'hc-bar' }, h('i', { style: `--p:${progress}%` })), `读到 ${r.last_page}${r.page_count ? ` / ${r.page_count}` : ''} 页`)
        : h('span', { class: 'dim' }, '还没读过'),
      m?.doi ? extLink('DOI', `https://doi.org/${m.doi}`) : null,
      r.deleted_at ? h('span', { class: 'dim' }, `${r.deleted_at.slice(0, 10)} 移出`) : null))
  return parts
}

function showHover(anchor: HTMLElement, r: ShelfItem): void {
  hoverId = r.id
  const hc = $('#hover-card')
  hc.replaceChildren(...hoverParts(r))
  hc.hidden = false
  placeBeside(hc, anchor)
}

function hideHover(): void {
  hoverId = null
  $('#hover-card').hidden = true
}

/* ── 论文卡片 ── */

function fillCard(card: HTMLElement, r: ShelfItem): void {
  const title = displayTitle(r)
  const zh = r.meta?.title_zh && r.meta.title_zh !== title ? r.meta.title_zh : ''
  const progress = progressOf(r)
  const cats = catsOf(r)
  // 缩略图节点留着不重建，免得每刷新一次就重新取一遍图
  let img = card.querySelector<HTMLImageElement>('img[data-thumb]')
  if (!img) {
    img = h('img', { 'data-thumb': String(r.id), alt: '', loading: 'lazy', src: window.paperlite.thumbUrl(r.id) })
    img.addEventListener('error', () => {
      img!.hidden = true
      img!.parentElement?.querySelector('.thumb-fallback')?.removeAttribute('hidden')
      void generateThumb(r.id)
    })
  }
  const more = card.querySelector('.card-more') ?? (() => {
    const b = h('button', { class: 'card-more', type: 'button', title: '更多操作' }, '⋯')
    b.addEventListener('click', (e) => {
      e.stopPropagation()
      const item = items.find((x) => x.id === Number(card.dataset.id))
      if (!item) return
      if (inTrash()) openTrashMenu(b, item)
      else openCardMenu(b, item)
    })
    return b
  })()
  card.replaceChildren(
    h('div', { class: 'thumb' }, img, h('div', { class: 'thumb-fallback', hidden: true }, 'PDF'),
      h('span', { class: 'card-check' }, selected.has(r.id) ? '✓' : ''),
      progress ? h('span', { class: 'read-bar', title: `读到第 ${r.last_page} 页，共 ${r.page_count} 页` }, h('i', { style: `--p:${progress}%` })) : null,
      more),
    h('div', { class: 'card-body' },
      h('h3', { class: 'card-title' }, title),
      zh ? h('p', { class: 'card-zh' }, zh) : r.meta?.busy?.title ? h('p', { class: 'card-zh dim' }, '正在翻译标题…') : null,
      h('p', { class: 'card-src' }, h('span', { class: 'journal' }, sourceLine(r)), r.meta?.year ? h('span', { class: 'year' }, r.meta.year) : null),
      cats.length
        ? h('div', { class: 'card-tags' },
            cats.slice(0, 3).map((c) => h('span', { class: 'tag', style: `--dot:${c.color}` }, c.name)),
            cats.length > 3 ? h('span', { class: 'tag more' }, `+${cats.length - 3}`) : null)
        : null))
  card.setAttribute('aria-label', `${selected.has(r.id) ? '已选中：' : ''}打开《${title}》`)
  card.classList.toggle('selected', selected.has(r.id))
  card.classList.toggle('deleted', !!r.deleted_at)
}

function makeCard(r: ShelfItem): HTMLElement {
  const card = h('article', { class: 'card', tabindex: '0', role: 'button', 'data-id': String(r.id) })
  fillCard(card, r)
  const open = (): void => {
    hideHover()
    void openReader(Number(card.dataset.id))
  }
  // 点卡片：选择模式下是勾选；回收站里弹出菜单；平时是打开
  const act = (e: MouseEvent | KeyboardEvent): void => {
    const id = Number(card.dataset.id)
    if (selecting || e.ctrlKey || e.metaKey) {
      toggleSelect(id, e.shiftKey)
      return
    }
    if (inTrash()) {
      const item = items.find((x) => x.id === id)
      if (item) openTrashMenu(card, item)
      return
    }
    open()
  }
  card.addEventListener('click', (e) => {
    if (e.target instanceof Element && e.target.closest('.card-more')) return
    act(e)
  })
  card.addEventListener('keydown', (e) => {
    if ((e.key === 'Enter' || e.key === ' ') && e.target === card) {
      e.preventDefault()
      act(e)
    }
  })
  card.addEventListener('focus', () => {
    const r = items.find((x) => x.id === Number(card.dataset.id))
    if (r) showHover(card, r)
  })
  card.addEventListener('blur', (e) => {
    if (e.relatedTarget instanceof Node && (card.contains(e.relatedTarget) || $('#hover-card').contains(e.relatedTarget))) return
    hideHover()
  })
  hoverDelay(card, () => {
    const r = items.find((x) => x.id === Number(card.dataset.id))
    if (r) showHover(card, r)
  }, hideHover, { keep: () => $('#hover-card') })
  return card
}

/* ── 卡片菜单：分类、重新查、移出 ── */

function categoryChooser(r: ShelfItem): Node {
  const box = h('div', { class: 'menu-group' }, h('div', { class: 'menu-title' }, '分类'))
  for (const c of categories) {
    const on = r.categoryIds.includes(c.id)
    const b = h('button', { class: 'menu-item check' + (on ? ' on' : ''), type: 'button' },
      h('span', { class: 'swatch', style: `--dot:${c.color}` }), c.name, h('span', { class: 'tick' }, on ? '✓' : ''))
    b.addEventListener('click', async () => {
      const ids = on ? r.categoryIds.filter((x) => x !== c.id) : [...r.categoryIds, c.id]
      r.categoryIds = ids
      await window.paperlite.setReadingCategories(r.id, ids)
      b.classList.toggle('on', !on)
      b.querySelector('.tick')!.textContent = on ? '' : '✓'
      await refreshShelf()
    })
    box.appendChild(b)
  }
  const add = h('button', { class: 'menu-item add', type: 'button' }, '新建分类')
  add.addEventListener('click', async () => {
    const name = await askText(add, { title: '新建分类', placeholder: '比如：故障诊断' })
    if (!name) return
    const res = await window.paperlite.addCategory(name)
    if (!res.category) {
      showToast(res.error ?? '没能新建分类')
      return
    }
    await window.paperlite.setReadingCategories(r.id, [...r.categoryIds, res.category.id])
    closePopover?.()
    await refreshShelf()
  })
  box.appendChild(add)
  return box
}

function openCardMenu(anchor: HTMLElement, r: ShelfItem): void {
  const box = h('div', { class: 'menu' },
    categoryChooser(r),
    menuItem('标签…', () => openTagChooser(anchor, r)),
    h('div', { class: 'menu-sep' }),
    menuItem('编辑信息…', () => {
      closePopover?.()
      openMetaEdit(r, async () => {
        showToast('已保存')
        await refreshShelf()
      })
    }),
    menuItem('复制参考文献（GB/T 7714）', () => {
      closePopover?.()
      void copyCitations([r.id], 'gbt7714')
    }),
    menuItem('复制 BibTeX', () => {
      closePopover?.()
      void copyCitations([r.id], 'bibtex')
    }),
    h('div', { class: 'menu-sep' }),
    menuItem('重新获取论文信息', async () => {
      closePopover?.()
      await window.paperlite.refreshMeta(r.id)
      await refreshShelf()
    }),
    menuItem('重写简介', () => {
      closePopover?.()
      void window.paperlite.regenerateSummary(r.id)
    }),
    r.meta?.doi
      ? menuItem('在浏览器里打开 DOI 页面', () => {
          closePopover?.()
          void window.paperlite.openExternal(`https://doi.org/${r.meta!.doi}`)
        })
      : null,
    h('div', { class: 'menu-sep' }),
    menuItem('移出书架…', () => confirmRemove(anchor, r), 'danger'))
  openPopover(anchor, box, { width: 248, align: 'end' })
}

/* ── 标签选择器（单篇） ── */

/** 给一篇论文管理标签：点 × 去掉、输入后回车或点「添加」加上；下面列出已有的标签可以一点就加 */
function openTagChooser(anchor: Element, r: ShelfItem): void {
  const tags = [...r.tags]
  const box = h('div', { class: 'menu tag-chooser' })
  const render = (): void => {
    const input = h<HTMLInputElement>('input', { class: 'menu-input', type: 'text', placeholder: '输入标签后回车' })
    const add = async (raw: string): Promise<void> => {
      const tag = raw.replace(/[,，、;；]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60)
      if (!tag) return
      if (!tags.includes(tag)) {
        await window.paperlite.addTag(r.id, tag)
        tags.push(tag)
        r.tags = [...tags]
      }
      await refreshShelf()
      render()
    }
    const list = tags.length > 0
      ? h('div', { class: 'tc-list' }, ...tags.map((t) => {
          const rm = h('button', { type: 'button', title: '去掉这个标签' }, '✕')
          rm.addEventListener('click', async () => {
            await window.paperlite.removeTag(r.id, t)
            tags.splice(tags.indexOf(t), 1)
            r.tags = [...tags]
            await refreshShelf()
            render()
          })
          return h('div', { class: 'tc-row' }, h('span', null, t), rm)
        }))
      : h('p', { class: 'menu-text' }, '还没有标签')
    const okBtn = h('button', { class: 'menu-btn primary', type: 'button' }, '添加')
    okBtn.addEventListener('click', () => void add(input.value))
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault()
        void add(input.value)
      }
    })
    const others = tagCounts.map((t) => t.tag).filter((t) => !tags.includes(t))
    const suggest = others.length > 0
      ? h('div', { class: 'tc-suggest' }, h('div', { class: 'menu-title', style: 'flex-basis:100%;margin:0' }, '已有标签（点一下加上）'),
          ...others.slice(0, 60).map((t) => {
            const b = h('button', { type: 'button' }, t)
            b.addEventListener('click', () => void add(t))
            return b
          }))
      : null
    box.replaceChildren(
      h('div', { class: 'menu-title' }, '标签'),
      list,
      h('div', { class: 'tc-add' }, input, okBtn),
      ...(suggest ? [suggest] : [])
    )
    input.focus()
  }
  render()
  openPopover(anchor, box, { width: 260, align: 'end' })
}

/** 问一句"确定吗"：两个按钮，危险的那个靠右。确认后做 onOk */
function confirmBox(anchor: Element | Point, opts: { title: string; text: string; ok: string; width?: number }, onOk: () => void): void {
  const box = h('div', { class: 'menu' },
    h('div', { class: 'menu-title' }, opts.title),
    h('p', { class: 'menu-text' }, opts.text),
    h('div', { class: 'menu-row end' },
      h('button', { class: 'menu-btn', type: 'button' }, '取消'),
      h('button', { class: 'menu-btn danger', type: 'button' }, opts.ok)))
  const [cancel, ok] = box.querySelectorAll('button')
  cancel.addEventListener('click', () => closePopover?.())
  ok.addEventListener('click', () => {
    closePopover?.()
    onOk()
  })
  openPopover(anchor, box, { width: opts.width ?? 320, align: 'end' })
}

function confirmRemove(anchor: HTMLElement, r: ShelfItem): void {
  confirmBox(anchor, {
    title: `把《${displayTitle(r).slice(0, 40)}》移出书架？`,
    text: '移进回收站，30 天内可以放回来。笔记、讨论和文件都还在。',
    ok: '移出'
  }, async () => {
    await window.paperlite.deleteReading(r.id)
    hideHover()
    selected.delete(r.id)
    showToast('已移出书架，30 天内可以在回收站里找回')
    await refreshShelf()
  })
}

/* ── 回收站 ── */

function openTrashMenu(anchor: HTMLElement, r: ShelfItem): void {
  const box = h('div', { class: 'menu' },
    menuItem('放回书架', async () => {
      closePopover?.()
      await window.paperlite.restoreReading(r.id)
      hideHover()
      showToast('已放回书架')
      await refreshShelf()
    }),
    menuItem('彻底删除…', () => confirmPurge(anchor, r), 'danger'))
  openPopover(anchor, box, { width: 220, align: 'end' })
}

function confirmPurge(anchor: HTMLElement, r: ShelfItem): void {
  confirmBox(anchor, {
    title: `彻底删除《${displayTitle(r).slice(0, 40)}》？`,
    text: '这篇的笔记、讨论记录和文件都会删掉，找不回来。',
    ok: '删除'
  }, async () => {
    await window.paperlite.purgeReading(r.id)
    hideHover()
    showToast('已彻底删除')
    await refreshShelf()
  })
}

/* ── 多选时批量加进分类 ── */

function openCategoryPicker(anchor: Element, ids: number[]): void {
  const box = h('div', { class: 'menu' }, h('div', { class: 'menu-title' }, `把这 ${ids.length} 篇加进分类`))
  if (categories.length === 0) box.appendChild(h('p', { class: 'menu-text' }, '还没有分类。先在左下角「新建分类」。'))
  for (const c of categories) {
    const b = h('button', { class: 'menu-item check', type: 'button' },
      h('span', { class: 'swatch', style: `--dot:${c.color}` }), c.name)
    b.addEventListener('click', async () => {
      closePopover?.()
      await window.paperlite.addCategoryToReadings(ids, [c.id])
      showToast(`已把 ${ids.length} 篇加进「${c.name}」`)
      await refreshShelf()
    })
    box.appendChild(b)
  }
  openPopover(anchor, box, { width: 248 })
}

/* ── 分类栏 ── */

async function createCategory(anchor: Element | Point): Promise<void> {
  const name = await askText(anchor, { title: '新建分类', placeholder: '比如：故障诊断' })
  if (!name) return
  const res = await window.paperlite.addCategory(name)
  if (!res.category) {
    showToast(res.error ?? '没能新建分类')
    return
  }
  await refreshShelf()
}

async function renameCategory(c: Category, anchor: Element | Point): Promise<void> {
  const name = await askText(anchor, { title: '重命名分类', value: c.name })
  if (!name || name === c.name) return
  const res = await window.paperlite.updateCategory(c.id, { name })
  if (!res.category) showToast(res.error ?? '没能重命名')
  await refreshShelf()
}

function categoryMenu(c: Category, x: number, y: number): void {
  const box = h('div', { class: 'menu' },
    menuItem('重命名', () => {
      closePopover?.()
      void renameCategory(c, { x, y })
    }),
    menuItem('换个颜色', async () => {
      closePopover?.()
      const i = Math.floor(Math.random() * 10)
      await window.paperlite.updateCategory(c.id, { color: CATEGORY_PALETTE[i] ?? CATEGORY_PALETTE[0] })
      await refreshShelf()
    }),
    menuItem('删除分类', async () => {
      closePopover?.()
      await window.paperlite.deleteCategory(c.id)
      if (active === c.id) active = 'all'
      showToast(`已删除分类「${c.name}」，论文还在书架上`)
      await refreshShelf()
    }, 'danger'))
  openPopover({ x, y }, box, { width: 180 })
}

/* ── 标签栏 ── */

/** 多选时给几篇一起打一个标签 */
function openTagPicker(anchor: Element, ids: number[]): void {
  const input = h<HTMLInputElement>('input', { class: 'menu-input', type: 'text', placeholder: '输入标签后回车' })
  const box = h('div', { class: 'menu' }, h('div', { class: 'menu-title' }, `给这 ${ids.length} 篇打标签`))
  const go = async (raw: string): Promise<void> => {
    const tag = raw.replace(/[,，、;；]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60)
    if (!tag) return
    closePopover?.()
    const n = await window.paperlite.addTagToReadings(ids, tag)
    showToast(n > 0 ? `已给 ${n} 篇加上标签「${tag}」` : `这 ${ids.length} 篇都已有标签「${tag}」`)
    await refreshShelf()
  }
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') void go(input.value)
  })
  const ok = h('button', { class: 'menu-btn primary', type: 'button' }, '添加')
  ok.addEventListener('click', () => void go(input.value))
  box.appendChild(h('div', { class: 'menu-row' }, input, ok))
  if (tagCounts.length > 0) {
    box.appendChild(h('div', { class: 'tc-suggest' }, ...tagCounts.slice(0, 40).map((t) => {
      const b = h('button', { type: 'button' }, t.tag)
      b.addEventListener('click', () => void go(t.tag))
      return b
    })))
  }
  openPopover(anchor, box, { width: 260 })
}

function tagMenu(tag: string, x: number, y: number): void {
  const box = h('div', { class: 'menu' },
    menuItem('重命名…', () => {
      closePopover?.()
      void (async () => {
        const name = await askText({ x, y }, { title: `把标签「${tag}」改成`, value: tag })
        if (!name || name === tag) return
        const res = await window.paperlite.renameTag(tag, name)
        if (!res.ok) {
          showToast(res.error ?? '没能重命名')
          return
        }
        if (tagFilter === tag) tagFilter = name.trim().slice(0, 60)
        showToast(`已把标签「${tag}」改成「${name.trim()}」`)
        await refreshShelf()
      })()
    }),
    menuItem('删除这个标签', async () => {
      closePopover?.()
      const n = await window.paperlite.deleteTag(tag)
      if (tagFilter === tag) tagFilter = null
      showToast(`已从 ${n} 篇上删掉标签「${tag}」`)
      await refreshShelf()
    }, 'danger'))
  openPopover({ x, y }, box, { width: 200 })
}

const CATEGORY_PALETTE = ['#8b84ff', '#4f9cf9', '#2fb38a', '#e0a63a', '#e2725b', '#d96bb1', '#46b8d6', '#8f9bb3', '#b58b5a', '#7cc043']

function renderSidebar(): void {
  const n = (pred: (r: ShelfItem) => boolean): string => String(shelfItems.filter(pred).length)
  $('#cat-all .count').textContent = n(() => true)
  $('#cat-none .count').textContent = n((r) => r.categoryIds.length === 0)
  $('#cat-all').classList.toggle('toggle-on', active === 'all' && tagFilter === null)
  $('#cat-none').classList.toggle('toggle-on', active === 'none')
  $('#cat-trash').classList.toggle('toggle-on', active === 'trash')
  $('#cat-trash .count').textContent = String(trashItems.length)
  const list = $('#cat-list')
  list.replaceChildren(
    ...categories.map((c) => {
      const b = h('button', { class: 'nav-item' + (active === c.id ? ' toggle-on' : ''), type: 'button', title: '双击重命名，右键更多' },
        h('span', { class: 'nav-dot', style: `--dot:${c.color}` }),
        h('span', { class: 'nav-name' }, c.name),
        h('span', { class: 'count' }, n((r) => r.categoryIds.includes(c.id))))
      b.addEventListener('click', () => setActive(c.id))
      b.addEventListener('dblclick', () => void renameCategory(c, b))
      b.addEventListener('contextmenu', (e) => {
        e.preventDefault()
        categoryMenu(c, e.clientX, e.clientY)
      })
      return b
    })
  )
  // 标签：点一下按标签筛，右键重命名/删除
  const tagList = $('#tag-list')
  if (tagCounts.length === 0) {
    tagList.replaceChildren(h('div', { class: 'nav-empty' }, '没有标签'))
    return
  }
  tagList.replaceChildren(
    ...tagCounts.map((t) => {
      const b = h('button', { class: 'nav-item nav-tag' + (tagFilter === t.tag ? ' toggle-on' : ''), type: 'button', title: t.kind === 1 ? '来源自动带的标签；右键可重命名或删除' : '右键可重命名或删除' },
        h('span', { class: 'nav-hash' }, '#'),
        h('span', { class: 'nav-name' }, t.tag),
        h('span', { class: 'count' }, String(t.count)))
      b.addEventListener('click', () => {
        tagFilter = tagFilter === t.tag ? null : t.tag
        active = 'all'
        items = shelfItems
        clearSelection(false)
        hideHover()
        render()
      })
      b.addEventListener('contextmenu', (e) => {
        e.preventDefault()
        tagMenu(t.tag, e.clientX, e.clientY)
      })
      return b
    })
  )
}

/* ── 渲染 ── */

/** 当前视图下该显示的论文：书架上的还是回收站里的，再按分类、标签、阅读状态和搜索词筛，最后排序 */
function currentShown(): ShelfItem[] {
  const kw = ($('#search') as HTMLInputElement).value.trim().toLowerCase()
  const inCat = (r: ShelfItem): boolean =>
    active === 'trash' || active === 'all' ? true : active === 'none' ? r.categoryIds.length === 0 : r.categoryIds.includes(active)
  const match = (r: ShelfItem): boolean => {
    if (!kw) return true
    const m = r.meta
    return [
      displayTitle(r), m?.title_zh, m?.title_en, m?.journal, m?.year, (m?.authors ?? []).join(' '),
      (m?.keywords ?? []).join(' '), r.tags.join(' ')
    ].some((s) => !!s && s.toLowerCase().includes(kw))
  }
  const list = (inTrash() ? trashItems : shelfItems).filter((r) => {
    if (!inCat(r) || !match(r)) return false
    if (inTrash()) return true
    if (tagFilter && !r.tags.includes(tagFilter)) return false
    if (readFilter !== 'all' && readStateOf(r) !== readFilter) return false
    return true
  })
  return sortItems(list)
}

/** 标题旁的两个按钮：回收站里才能清空，书架上才能多选 */
function renderHead(): void {
  $('#trash-empty').hidden = !inTrash() || trashItems.length === 0
  $('#select-btn').hidden = inTrash()
  renderSelBar()
}

function renderGrid(): void {
  shown = currentShown()
  const shelf = $('#shelf')
  shelf.classList.toggle('selecting', selecting)
  shelf.replaceChildren(...shown.map(makeCard))
  $('#shelf-title').textContent = inTrash()
    ? '回收站'
    : tagFilter
      ? `标签：#${tagFilter}`
      : active === 'all' ? '全部论文' : active === 'none' ? '未分类' : (categories.find((c) => c.id === active)?.name ?? '')
  const parts: string[] = [`${shown.length} 篇`]
  if (!inTrash() && readFilter !== 'all') parts.push({ unread: '未读', reading: '在读', done: '读完' }[readFilter])
  $('#shelf-sub').textContent = inTrash()
    ? shown.length > 0 ? `${shown.length} 篇，保留 30 天 · 点卡片可以放回或彻底删除` : '0 篇，保留 30 天'
    : parts.join(' · ')
  renderHead()

  const kw = ($('#search') as HTMLInputElement).value.trim()
  const tip = $('#empty-tip')
  tip.hidden = shown.length > 0
  if (inTrash()) {
    $('#empty-title').textContent = '回收站是空的'
    $('#empty-text').textContent = '移出书架的论文会在这里保留 30 天，期间随时可以放回来。'
  } else {
    const noPaper = shelfItems.length === 0
    $('#empty-title').textContent = noPaper
      ? '书架还是空的'
      : kw ? `没有找到和「${kw}」相关的论文` : tagFilter ? `标签「${tagFilter}」下没有论文` : '这里还没有论文'
    $('#empty-text').textContent = noPaper
      ? '点右上角的「导入」，把 PDF 文件拖进这个窗口，或者从 Zotero 把文献库搬过来。'
      : kw
        ? '可以搜标题、中文标题、期刊、作者、关键词和标签。'
        : tagFilter || readFilter !== 'all'
          ? '换个标签或阅读状态试试。'
          : '在论文卡片右上角的菜单里，可以把论文加进这个分类、编辑信息或打标签。'
  }
}

function render(): void {
  renderSidebar()
  renderGrid()
}

/** 切换左栏选中的是哪一栏 */
function setActive(sel: CatSel): void {
  active = sel
  tagFilter = null
  items = inTrash() ? trashItems : shelfItems
  // 换了栏目，之前选中的看不见了：选择作废（Zotero 也是这样）
  clearSelection(false)
  hideHover()
  render()
}

/** 重新读一遍数据。显示的论文没变时卡片原地更新（不换元素），免得鼠标正悬停着的卡片被重绘 */
export async function refreshShelf(): Promise<void> {
  const [list, trash, cats, tags] = await Promise.all([
    window.paperlite.listReadings(),
    window.paperlite.listTrash(),
    window.paperlite.listCategories(),
    window.paperlite.listTags()
  ])
  shelfItems = list
  trashItems = trash
  categories = cats
  tagCounts = tags
  // 正筛着的标签没人用了：回到不筛
  if (tagFilter && !tags.some((t) => t.tag === tagFilter)) tagFilter = null
  items = inTrash() ? trash : list
  // 正选着的分类被删掉了（比如在右键菜单里删的）：回到"全部"
  if (typeof active === 'number' && !cats.some((c) => c.id === active)) active = 'all'
  const shelf = $('#shelf')
  const cards = new Map<number, HTMLElement>()
  for (const card of shelf.querySelectorAll<HTMLElement>('.card')) cards.set(Number(card.dataset.id), card)
  const next = currentShown()
  const ids = [...cards.keys()]
  // 屏幕上卡片的顺序和该显示的一致就原地更新；否则整体重排
  const same = ids.length > 0 && ids.length === next.length && ids.every((id, i) => next[i]?.id === id)
  shown = next
  if (same) {
    for (const r of next) fillCard(cards.get(r.id)!, r)
    renderHead()
  } else render()
  renderSidebar()
  if (hoverId !== null) {
    const r = next.find((x) => x.id === hoverId)
    const card = cards.get(hoverId)
    if (r && card) {
      const hc = $('#hover-card')
      hc.replaceChildren(...hoverParts(r))
      placeBeside(hc, card)
    } else hideHover()
  }
}

/* ── 导入 ── */

async function handleImport(res: ImportResult): Promise<void> {
  const notes: string[] = []
  if (res.imported.length > 0) notes.push(`导入了 ${res.imported.length} 篇`)
  if (res.restored.length > 0) notes.push(`${res.restored.length} 篇从回收站放回了书架`)
  if (res.duplicates.length > 0) notes.push(`${res.duplicates.length} 个文件已在书架中，跳过`)
  if (res.invalid.length > 0) notes.push(`${res.invalid.length} 个文件没能导入（不是 PDF，或读取失败）`)
  if (notes.length > 0) showToast(notes.join('；'))
  if (res.imported.length === 0 && res.restored.length === 0) return
  await refreshShelf()
  for (const r of [...res.imported, ...res.restored]) void generateThumb(r.id)
  if (res.imported.length > 0) window.dispatchEvent(new CustomEvent('pl:imported', { detail: res.imported.map((r) => r.id) }))
}

/* ── 拖进窗口导入 ── */

function initDrop(): void {
  let depth = 0
  const overlay = $('#drop-overlay')
  const hasFiles = (e: DragEvent): boolean => Array.from(e.dataTransfer?.types ?? []).includes('Files')
  const endDrag = (): void => {
    depth = 0
    overlay.hidden = true
  }
  window.addEventListener('dragenter', (e) => {
    if (!hasFiles(e)) return
    e.preventDefault()
    depth++
    // 拖文件的时候不留着简介卡，遮罩下面清清爽爽的
    hideHover()
    overlay.hidden = false
  })
  window.addEventListener('dragover', (e) => {
    if (!hasFiles(e)) return
    e.preventDefault()
    // 一般 dragenter 已经把遮罩显示了；上一次拖放中途取消后 Chromium 不再发 dragenter，这里补一次
    overlay.hidden = false
  })
  window.addEventListener('dragleave', () => {
    if (--depth <= 0) endDrag()
  })
  // 拖放中途取消（按 Esc）时 Chromium 不发 dragleave，遮罩会一直挂着。
  // 拖放进行中页面收不到 mousemove，所以一有 mousemove 就说明拖放已经结束了
  window.addEventListener('mousemove', () => {
    if (depth > 0) endDrag()
  })
  window.addEventListener('drop', async (e) => {
    if (!hasFiles(e)) return
    e.preventDefault()
    endDrag()
    const paths = Array.from(e.dataTransfer?.files ?? [])
      .map((f) => window.paperlite.pathForFile(f))
      .filter((p) => /\.pdf$/i.test(p))
    if (paths.length === 0) {
      showToast('只支持拖入 PDF 文件')
      return
    }
    showToast(`正在导入 ${paths.length} 个文件…`)
    await handleImport(await window.paperlite.importPdfPaths(paths))
  })
}

/* ── 启动 ── */

export function initShelf(): void {
  // 「导入」：PDF 文件，或者从 Zotero 搬过来
  $('#import-btn').addEventListener('click', () => {
    const box = h('div', { class: 'menu' },
      menuItem('PDF 文件…', async () => {
        closePopover?.()
        await handleImport(await window.paperlite.importPdfs())
      }),
      menuItem('从 Zotero 导入…', () => {
        closePopover?.()
        // 不直接 import 那个模块（它要用这里的 refreshShelf，互相引用），发个事件让它自己开
        window.dispatchEvent(new CustomEvent('pl:open-zotero'))
      }))
    openPopover($('#import-btn'), box, { width: 200, align: 'end' })
  })
  $('#ai-settings-btn').addEventListener('click', () => void openAiSettings())
  // 边打字边筛会重画卡片：先选着的论文有的会看不见，选择作废
  $('#search').addEventListener('input', () => {
    clearSelection(false)
    renderGrid()
  })
  $('#cat-all').addEventListener('click', () => setActive('all'))
  $('#cat-none').addEventListener('click', () => setActive('none'))
  $('#cat-trash').addEventListener('click', () => setActive('trash'))
  $('#cat-add').addEventListener('click', () => void createCategory($('#cat-add')))
  // 排序、按阅读状态筛选
  const sortSel = $('#sort') as HTMLSelectElement
  sortSel.addEventListener('change', () => {
    sortBy = sortSel.value as SortKey
    clearSelection(false)
    renderGrid()
  })
  const readSel = $('#read-filter') as HTMLSelectElement
  readSel.addEventListener('change', () => {
    readFilter = readSel.value as ReadFilter
    clearSelection(false)
    renderGrid()
  })
  // 回收站：全部彻底删掉
  $('#trash-empty').addEventListener('click', () =>
    confirmBox($('#trash-empty'), {
      title: `彻底删掉回收站里的 ${trashItems.length} 篇？`,
      text: '它们的笔记、讨论记录和文件都会删掉，找不回来。',
      ok: '全部删除',
      width: 340
    }, async () => {
      const n = await window.paperlite.emptyTrash()
      showToast(`已彻底删除 ${n} 篇`)
      await refreshShelf()
    })
  )
  // 多选：开了之后点卡片是勾选；按 Esc 或者再点一下退出
  $('#select-btn').addEventListener('click', () => {
    if (selecting) clearSelection()
    else {
      selecting = true
      render()
    }
  })
  window.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || selected.size === 0) return
    // 弹层开着时 Esc 先关弹层
    if ($('#popover').hidden === false) return
    clearSelection()
  })
  $('#sel-bar').addEventListener('click', async (e) => {
    const act = e.target instanceof Element ? e.target.closest('button')?.dataset.act : undefined
    if (!act) return
    if (act === 'cancel') {
      clearSelection()
      return
    }
    if (act === 'select-all') {
      for (const r of shown) selected.add(r.id)
      render()
      return
    }
    const ids = selectedIds()
    if (ids.length === 0) return
    if (act === 'cite') {
      await copyCitations(ids, 'gbt7714')
      return
    }
    if (act === 'bibtex') {
      await copyCitations(ids, 'bibtex')
      return
    }
    if (act === 'category') {
      openCategoryPicker($('#sel-bar [data-act="category"]'), ids)
      return
    }
    if (act === 'tag') {
      openTagPicker($('#sel-bar [data-act="tag"]'), ids)
      return
    }
    if (act === 'trash') {
      const n = await window.paperlite.deleteReadings(ids)
      showToast(`已把 ${n} 篇移出书架，30 天内可以在回收站里找回`)
      clearSelection()
      await refreshShelf()
    }
  })
  // 后台会连续推来很多次更新（每篇查完出版信息、译完标题、写完简介各一次）：攒一攒再刷新
  let refreshTimer = 0
  const refreshSoon = (): void => {
    clearTimeout(refreshTimer)
    refreshTimer = window.setTimeout(() => void refreshShelf(), 160)
  }
  window.paperlite.onMetaUpdated(refreshSoon)
  // 分类在别的入口有了增删改、别的窗口里导入或移出了论文：分类栏、卡片标签和列表跟着变
  window.paperlite.onCategoriesChanged(refreshSoon)
  window.paperlite.onLibraryChanged(refreshSoon)
  // 配没配模型决定了简介那一块显示什么，所以设置变了要重读一遍
  const loadAiReady = (): void => {
    void window.paperlite.aiSettings().then(
      (s) => {
        aiReady = s.profiles.some((p) => p.hasKey)
        void refreshShelf()
      },
      () => {}
    )
  }
  loadAiReady()
  window.addEventListener('pl:ai-settings', loadAiReady)
  initDrop()
  void refreshShelf()
}
