/** 从 Zotero 导入：扫一遍本机的 Zotero 库 → 勾选要搬的 → 导入书架。
 *  读库和导入都在主进程（zotero.ts），这里只收发和画界面。 */
import './zotero.css'
import { h } from './dom'
import { refreshShelf, showToast } from './shelf-view'
import type { ZoteroEntry, ZoteroImportResult, ZoteroProgress, ZoteroScan } from '../../shared/types'

const $ = <T extends HTMLElement>(sel: string): T => document.querySelector(sel) as T

const TYPE_NAMES: Record<string, string> = {
  journalArticle: '期刊论文',
  preprint: '预印本',
  thesis: '学位论文',
  conferencePaper: '会议论文',
  book: '专著',
  bookSection: '专著章节',
  report: '报告',
  computerProgram: '软件',
  attachment: 'PDF'
}

let scan: ZoteroScan | null = null
let scanning = false
/** 用户填了另一个数据目录：之后扫描都用它；null 表示自动找 */
let dirOverride: string | null = null
/** 正在让用户填数据目录 */
let askDir = false
let checked = new Set<string>()
const opts = { collections: true, tags: true, progress: true }
let running = false
let progress: ZoteroProgress | null = null
let result: ZoteroImportResult | null = null

const btn = (label: string, fn: () => void, cls = 'zo-link'): HTMLButtonElement => {
  const b = h<HTMLButtonElement>('button', { class: cls, type: 'button' }, label)
  b.addEventListener('click', fn)
  return b
}

/** 没导入过的默认勾上；书架上已有的、导入过的默认不勾（免得每次打开都重复一遍） */
const defaultOn = (e: ZoteroEntry): boolean => e.state === 'new' || e.state === 'trashed'
const canPick = (e: ZoteroEntry): boolean => e.state !== 'no_pdf'
const pickable = (): ZoteroEntry[] => (scan?.items ?? []).filter(canPick)
const picked = (): ZoteroEntry[] => pickable().filter((e) => checked.has(e.key))

export function initZotero(): void {
  $('#zotero-close').addEventListener('click', () => {
    if (!running) close()
  })
  $('#zotero').addEventListener('click', (e) => {
    if (e.target === $('#zotero') && !running) close()
  })
  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !$('#zotero').hidden && !running) close()
  })
  window.addEventListener('pl:open-zotero', () => void open())
  window.paperlite.onZoteroProgress((p) => {
    progress = p
    renderProgress()
  })
}

function close(): void {
  $('#zotero').hidden = true
}

async function open(): Promise<void> {
  $('#zotero').hidden = false
  if (running) return
  // 每次打开都重新扫一遍：上次打开之后 Zotero 那边可能加了东西，书架这边也可能变了
  await rescan()
}

async function rescan(): Promise<void> {
  scanning = true
  result = null
  progress = null
  render()
  scan = await window.paperlite.zoteroScan(dirOverride ?? undefined)
  scanning = false
  if (scan.ok) checked = new Set(scan.items.filter(defaultOn).map((e) => e.key))
  askDir = false
  render()
}

/* ── 各块 ── */

const stateText = (e: ZoteroEntry): { text: string; cls: string } => {
  if (e.state === 'no_pdf') return { text: '没有 PDF', cls: '' }
  if (e.state === 'on_shelf') return { text: '书架上已有，只补充信息', cls: 'warn' }
  if (e.state === 'trashed') return { text: '在回收站里，导入会放回', cls: 'warn' }
  if (e.state === 'imported') return { text: '导入过', cls: 'ok' }
  return { text: e.pdfs > 1 ? `导入（${e.pdfs} 个 PDF）` : '导入', cls: 'ok' }
}

function summaryText(s: ZoteroScan): string {
  const parts = [`${s.itemCount} 个条目`, `其中 ${s.withPdf} 个带 PDF（共 ${s.pdfCount} 个文件）`]
  if (s.collectionNames.length > 0) parts.push(`${s.collectionNames.length} 个分类：${s.collectionNames.join('、')}`)
  parts.push(`${s.tagCount} 个标签`)
  return `${parts.join('；')}。`
}

/** 数据目录那一行：平时只显示路径，点「不是这个？」变成可以填的 */
function dirRow(dir: string): Node {
  const row = h('div', { class: 'zo-row' }, h('span', { class: 'zo-k' }, '数据目录'))
  if (!askDir) {
    row.append(h('span', { class: 'zo-path', title: dir }, dir))
    row.append(
      btn('不是这个？', () => {
        askDir = true
        render()
      })
    )
    return row
  }
  const input = h<HTMLInputElement>('input', {
    class: 'zo-input',
    type: 'text',
    value: dir,
    spellcheck: 'false',
    placeholder: 'Zotero 的数据目录，里面有 zotero.sqlite 和 storage'
  })
  const go = (): void => {
    dirOverride = input.value.trim() || null
    void rescan()
  }
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') go()
  })
  row.append(
    input,
    btn('重新扫描', go),
    btn('取消', () => {
      askDir = false
      if (dirOverride !== null) {
        dirOverride = null
        void rescan()
      } else render()
    })
  )
  return row
}

function optionsRow(): Node {
  const box = h('div', { class: 'zo-row' }, h('span', { class: 'zo-k' }, '一起搬过来'))
  const one = (key: 'collections' | 'tags' | 'progress', label: string): void => {
    const input = h<HTMLInputElement>('input', { type: 'checkbox', checked: opts[key] })
    input.addEventListener('change', () => (opts[key] = input.checked))
    box.append(h('label', { class: 'zo-opt' }, input, label))
  }
  one('collections', '分类 → 书架分类')
  one('tags', '标签')
  one('progress', '阅读进度')
  return box
}

function listHead(): Node {
  const list = pickable()
  const all = list.length > 0 && list.every((e) => checked.has(e.key))
  return h(
    'div',
    { class: 'zo-list-head' },
    h('span', { class: 'zo-hint' }, `共 ${scan?.items.length ?? 0} 个条目，勾选要搬过来的`),
    btn(all ? '都不选' : '全选', () => {
      checked = all ? new Set() : new Set(list.map((e) => e.key))
      render()
    })
  )
}

function list(items: ZoteroEntry[]): Node {
  return h(
    'div',
    { class: 'zo-list' },
    ...items.map((e) => {
      const st = stateText(e)
      const meta = [TYPE_NAMES[e.itemType] ?? e.itemType, e.journal, e.year].filter(Boolean).join(' · ')
      const input = h<HTMLInputElement>('input', {
        type: 'checkbox',
        checked: checked.has(e.key),
        disabled: !canPick(e)
      })
      // 只改勾选，不重画整个清单（重画会丢滚动位置）
      input.addEventListener('change', () => {
        if (input.checked) checked.add(e.key)
        else checked.delete(e.key)
        renderFoot()
        renderListHead()
      })
      return h(
        'div',
        { class: `zo-item${canPick(e) ? '' : ' off'}` },
        input,
        h(
          'div',
          { class: 'zo-item-main' },
          h('div', { class: 'zo-item-title', title: e.title }, e.title || '（没有题名）'),
          meta ? h('div', { class: 'zo-item-meta' }, meta) : null
        ),
        h('span', { class: `zo-state ${st.cls}` }, st.text)
      )
    })
  )
}

function foot(): Node {
  const s = scan
  const n = picked().length
  const notes: string[] = []
  if (s && s.annotationCount > 0) notes.push(`Zotero 里 PDF 上的 ${s.annotationCount} 条批注不搬。`)
  notes.push('笔记并进各篇的备注；段落翻译在打开论文时再做。')
  const go = btn(`导入选中的 ${n} 项`, () => void run(), 'zo-btn primary')
  go.disabled = n === 0
  return h(
    'div',
    { class: 'zo-foot', id: 'zo-foot' },
    h('span', { class: 'zo-hint' }, notes.join('')),
    h('div', { class: 'zo-btns' }, btn('重新扫描', () => void rescan(), 'zo-btn'), go)
  )
}

function renderFoot(): void {
  $('#zo-foot')?.replaceWith(foot())
}

function renderListHead(): void {
  $('.zo-list-head')?.replaceWith(listHead())
}

function notFoundParts(): Node[] {
  return [
    h('p', { class: 'zo-hint bad' }, scan?.error ?? '没找到 Zotero。'),
    h(
      'p',
      { class: 'zo-hint' },
      'Zotero 的数据目录里有 zotero.sqlite 和 storage 文件夹，默认在用户目录下的 Zotero 里。在 Zotero 的「设置 → 高级 → 文件和文件夹」里能看到它在哪。'
    ),
    dirRow(dirOverride ?? scan?.dataDir ?? '')
  ]
}

function render(): void {
  const body = $('#zotero-body')
  if (scanning) {
    body.replaceChildren(h('p', { class: 'zo-hint' }, '正在读取 Zotero 的库，并和书架上的论文逐个比对…'))
    return
  }
  if (running || result) {
    body.replaceChildren(...runParts())
    return
  }
  if (!scan) return
  if (!scan.ok) {
    body.replaceChildren(...notFoundParts())
    return
  }
  body.replaceChildren(
    h(
      'p',
      { class: 'zo-hint' },
      '把 Zotero 里的文献库搬到书架上：PDF、出版信息（题名、作者、期刊、年卷期页、DOI、摘要）、分类、标签、阅读进度，笔记并进各篇的备注。Zotero 那边不会有任何改动，搬完之后它的库还在。'
    ),
    dirRow(scan.dataDir),
    h('div', { class: 'zo-summary' }, summaryText(scan)),
    optionsRow(),
    listHead(),
    list(scan.items),
    foot()
  )
}

/* ── 导入中 / 导入完 ── */

function runParts(): Node[] {
  if (running) {
    const total = progress?.total ?? 0
    const pct = total > 0 ? Math.round(((progress?.done ?? 0) / total) * 100) : 0
    return [
      h(
        'div',
        { class: 'zo-progress' },
        h('div', { class: 'zo-progress-text', id: 'zo-progress-text' }, total > 0 ? `正在导入 0 / ${total}` : '正在读取 Zotero 的库…'),
        h('div', { class: `zo-bar${total > 0 ? '' : ' busy'}`, id: 'zo-bar', style: `--p:${pct}%` }, h('i'))
      ),
      h('p', { class: 'zo-hint' }, 'PDF 会复制一份进书架，文件多的话要等一会儿。这期间请不要关掉这个窗口。')
    ]
  }
  const r = result as ZoteroImportResult
  const lines: Node[] = []
  const li = (text: string, bad = false): void => {
    lines.push(h('li', { class: bad ? 'bad' : '' }, text))
  }
  if (r.imported.length > 0) li(`导入 ${r.imported.length} 篇`)
  else if (r.merged.length > 0) li('没有新导入的论文')
  else li('没有导入任何论文', true)
  if (r.merged.length > 0) li(`${r.merged.length} 个文件的内容书架上已有（同一个条目的重复附件，或者以前搬过），只补了出版信息、分类和标签`)
  if (opts.collections) li(`分类：新建了 ${r.categories} 个`)
  if (opts.tags) li(`标签：写入 ${r.tags} 个`)
  if (opts.progress) li(`阅读进度：带过来了 ${r.progress} 篇`)
  if (r.historySeconds > 0) li(`Zotero 里 Chartero 插件记的阅读历史：带过来了 ${Math.round(r.historySeconds / 60)} 分钟（${r.historyDays} 天）`)
  if (r.noPdf.length > 0)
    li(`${r.noPdf.length} 个条目没有 PDF，没有导入：${r.noPdf.slice(0, 5).join('、')}${r.noPdf.length > 5 ? ' 等' : ''}`, true)
  const parts: Node[] = [
    h('ul', { class: 'zo-results' }, ...lines),
    h('p', { class: 'zo-hint' }, '标题翻译和简介在后台生成；被引次数、开放获取这些按 DOI 逐篇联网补全，书架会陆续更新。')
  ]
  if (r.failed.length > 0)
    parts.push(
      h('details', { class: 'zo-more' }, h('summary', null, `${r.failed.length} 个文件没能导入`), h('div', null, r.failed.join('\n')))
    )
  parts.push(
    h(
      'div',
      { class: 'zo-foot' },
      h('span', { class: 'zo-hint' }),
      h('div', { class: 'zo-btns' }, btn('重新扫描', () => void rescan(), 'zo-btn'), btn('完成', () => close(), 'zo-btn primary'))
    )
  )
  return parts
}

/** 主进程每导完一个推一次进度：只改文字和进度条，不重画 */
function renderProgress(): void {
  if (!running) return
  const p = progress
  const text = $('#zo-progress-text')
  const bar = $('#zo-bar')
  if (!p || !text || !bar) return
  text.textContent = p.title ? `正在导入 ${p.done + 1} / ${p.total}：${p.title}` : `已导入 ${p.done} / ${p.total}`
  bar.style.setProperty('--p', `${p.total > 0 ? Math.round((p.done / p.total) * 100) : 0}%`)
}

async function run(): Promise<void> {
  const entries = picked()
  if (scan === null || entries.length === 0) return
  running = true
  progress = { done: 0, total: entries.reduce((n, e) => n + e.pdfs, 0), title: '' }
  render()
  try {
    result = await window.paperlite.zoteroImport(scan.dataDir, entries.map((e) => e.key), { ...opts })
    await refreshShelf()
    showToast(result.imported.length > 0 ? `从 Zotero 导入了 ${result.imported.length} 篇` : '导入完成')
  } catch (err) {
    showToast(`从 Zotero 导入失败：${err instanceof Error ? err.message : String(err)}`)
    close()
  } finally {
    running = false
    progress = null
    render()
  }
}
