/** 阅读器的「参考文献与引用」侧栏：
 *  - 参考文献：从排版后的参考文献区（role=ref-entry 的块）解析条目，标出哪些已在书架；不在书架的可以一键下载
 *  - 引用它的论文：按这篇的 DOI 问 OpenAlex 最近的引用（主进程查），同样标出已在书架的
 *  下载经「下载论文」窗口完成（发 pl:fetch-lines 事件把 DOI / 标题填进去并自动识别）。 */
import { h } from './dom'
import type { CitingResult, RefEntry } from '../../shared/types'

interface BlockLike {
  kind?: string
  role?: string
  text?: string
}

interface Deps {
  getReadingId: () => number
  getBlocks: () => BlockLike[] | null
  /** 打开书架上的另一篇（在读同一窗口里切换） */
  openReading: (id: number) => void
}

let deps: Deps | null = null
let visible = false
let tab: 'refs' | 'citing' = 'refs'
let refs: RefEntry[] = []
let refsFor = 0
let refsLoading = false
let citing: CitingResult | null = null
let citingFor = 0
let citingLoading = false

const $ = <T extends HTMLElement>(sel: string): T => document.querySelector(sel) as T

const REF_NUM = /^\s*(?:\[(\d{1,3})\]|(\d{1,3})[.)、]\s*)/
const DOI_RE = /\b(10\.\d{4,9}\/[^\s"'<>\]）)】，。；;]+)/i

function extractDoi(text: string): string | null {
  const m = DOI_RE.exec(text)
  if (!m) return null
  const doi = (m[1] ?? '').replace(/[.,;:]+$/, '')
  return /^10\.\d{4,9}\/\S+$/.test(doi) ? doi : null
}

function guessTitle(text: string): string | null {
  const quoted = /[“"]([^”"]{8,300})[”"]/.exec(text)
  if (quoted?.[1]) {
    const t = quoted[1].replace(/[.,;:]$/, '').trim()
    if (t.length >= 8) return t
  }
  const gbt = /[.．。]\s*([^。]{6,300}?)\s*\[(?:J|C|D|M|R|A|N|P|S|Z|CP|EB\/OL|DB\/OL|J\/OL|M\/OL)(?:\/OL)?\]/.exec(text)
  if (gbt?.[1]) {
    const t = gbt[1].replace(/^[\[（(].*?[\]）)]\s*/, '').trim()
    if (t.length >= 6) return t
  }
  return null
}

/** 排版块里 role=ref-entry 的都是参考文献条目 */
function parseRefs(blocks: BlockLike[]): RefEntry[] {
  const out: RefEntry[] = []
  for (const b of blocks) {
    if (b.role !== 'ref-entry') continue
    const text = (b.text ?? '').replace(/\s+/g, ' ').trim()
    if (text.length < 20) continue
    const m = REF_NUM.exec(text)
    const number = m ? Number(m[1] ?? m[2]) : out.length + 1
    out.push({ number: Number.isFinite(number) ? number : out.length + 1, text, doi: extractDoi(text), title: guessTitle(text), readingId: null })
  }
  return out
}

async function ensureRefs(): Promise<void> {
  if (!deps) return
  const id = deps.getReadingId()
  if (refsFor === id) return
  refsFor = id
  refsLoading = true
  refs = []
  citing = null
  citingFor = 0
  render()
  const blocks = deps.getBlocks()
  if (!blocks || blocks.length === 0) {
    refsLoading = false
    render()
    return
  }
  refs = parseRefs(blocks)
  if (refs.length > 0) {
    try {
      const ids = await window.paperlite.matchRefs(refs.map((r) => ({ doi: r.doi, title: r.title })))
      if (refsFor === id) refs.forEach((r, i) => (r.readingId = ids[i] ?? null))
    } catch {
      /* 对不上就不标"已在书架" */
    }
  }
  if (refsFor === id) refsLoading = false
  render()
}

async function loadCiting(): Promise<void> {
  if (!deps) return
  const id = deps.getReadingId()
  if (citingFor === id && (citing || citingLoading)) return
  citingFor = id
  citingLoading = true
  citing = null
  render()
  try {
    const res = await window.paperlite.citingRefs(id)
    if (citingFor === id) citing = res
  } catch (err) {
    if (citingFor === id) citing = { ok: false, error: `查询失败：${err instanceof Error ? err.message : String(err)}`, total: 0, entries: [] }
  }
  if (citingFor === id) citingLoading = false
  render()
}

/** 发事件让「下载论文」窗口把这几个 DOI / 标题填进去并识别 */
function fetchLines(lines: string[]): void {
  const clean = lines.filter(Boolean)
  if (clean.length === 0) return
  window.dispatchEvent(new CustomEvent('pl:fetch-lines', { detail: clean }))
}

function lineOfRef(r: RefEntry): string | null {
  return r.doi ?? (r.title && r.title.length >= 12 ? r.title : null)
}

function inShelfBtn(readingId: number, label = '已在书架 · 打开'): HTMLButtonElement {
  const b = h<HTMLButtonElement>('button', { class: 'rfs-in', type: 'button', title: '书架上已有，点开看' }, label)
  b.addEventListener('click', () => deps?.openReading(readingId))
  return b
}

function renderRefs(): Node[] {
  if (refsLoading) return [h('p', { class: 'rfs-hint' }, '正在整理参考文献…')]
  if (refs.length === 0) {
    return [
      h('p', { class: 'rfs-hint' }, '这篇没有解析出参考文献区（可能不是常见的编号写法，或者是没有参考文献的文档）。')
    ]
  }
  return refs.map((r) => {
    const line = lineOfRef(r)
    // 原文条目自己已经带 "[1]" / "1." 开头的就不再重复写编号
    const hasLeadingNum = /^\s*(?:\[\d{1,3}\]|\d{1,3}[.)、])/.test(r.text)
    const row = h('div', { class: 'rfs-item' },
      h('div', { class: 'rfs-text' },
        !hasLeadingNum && r.number ? h('span', { class: 'rfs-num' }, `[${r.number}]`) : null,
        r.text),
      h('div', { class: 'rfs-act' },
        r.readingId !== null ? inShelfBtn(r.readingId) : h('span', { class: 'rfs-miss' }, '不在书架'),
        r.readingId === null && line
          ? (() => {
              const b = h<HTMLButtonElement>('button', { class: 'rfs-dl', type: 'button', title: `把${r.doi ? ' DOI ' : '标题 '}填进「下载论文」` }, '下载全文')
              b.addEventListener('click', () => fetchLines([line]))
              return b
            })()
          : null))
    return row
  })
}

function renderCiting(): Node[] {
  if (citingLoading) return [h('p', { class: 'rfs-hint' }, '正在问 OpenAlex 有哪些论文引用了这篇…')]
  if (!citing) return []
  if (!citing.ok) return [h('p', { class: 'rfs-hint' }, citing.noDoi ? '这篇还没有 DOI，查不了引用它的论文。' : citing.error ?? '没查到')]
  if (citing.total === 0) return [h('p', { class: 'rfs-hint' }, 'OpenAlex 上还没有论文引用这篇。')]
  const nodes: Node[] = [h('p', { class: 'rfs-hint' }, `OpenAlex 上被引 ${citing.total} 次${citing.entries.length < citing.total ? `，列出最近的 ${citing.entries.length} 篇` : ''}。`)]
  for (const c of citing.entries) {
    const line = c.doi ?? (c.title.length >= 12 ? c.title : null)
    nodes.push(
      h('div', { class: 'rfs-item' },
        h('div', { class: 'rfs-text' },
          h('div', { class: 'rfs-ctitle' }, c.title || '（没有题名）'),
          h('div', { class: 'rfs-cmeta' }, [c.authors, c.journal, c.year].filter(Boolean).join(' · '))),
        h('div', { class: 'rfs-act' },
          c.readingId !== null ? inShelfBtn(c.readingId) : h('span', { class: 'rfs-miss' }, '不在书架'),
          c.readingId === null && line
            ? (() => {
                const b = h<HTMLButtonElement>('button', { class: 'rfs-dl', type: 'button' }, '下载全文')
                b.addEventListener('click', () => fetchLines([line]))
                return b
              })()
            : null))
    )
  }
  return nodes
}

function render(): void {
  const panel = $('#refs-panel')
  if (!panel || !deps) return
  for (const b of panel.querySelectorAll<HTMLElement>('.rfs-tabs [data-tab]')) b.classList.toggle('on', b.dataset.tab === tab)
  $('#rfs-refs-n').textContent = String(refs.length)
  const cn = $('#rfs-citing-n')
  cn.textContent = citing?.ok && citing.total > 0 ? String(citing.total) : ''
  const list = $('#rfs-list')
  const foot = $('#rfs-foot')
  if (tab === 'refs') {
    if (refsLoading || refs.length === 0) list.replaceChildren(...renderRefs(), ...(refsLoading ? [] : []))
    else list.replaceChildren(...renderRefs())
    const missing = refs.filter((r) => r.readingId === null)
    const lines = missing.map(lineOfRef).filter((x): x is string => !!x)
    if (lines.length > 0) {
      const btn = h<HTMLButtonElement>('button', { class: 'rfs-all', type: 'button' }, `下载不在书架的 ${lines.length} 篇`)
      btn.addEventListener('click', () => fetchLines(lines))
      foot.replaceChildren(h('span', { class: 'rfs-hint' }, missing.length > lines.length ? `${missing.length - lines.length} 篇没有 DOI 也没认出题名，认不了` : ''), btn)
    } else foot.replaceChildren(h('span', { class: 'rfs-hint' }, missing.length === 0 && refs.length > 0 ? '参考文献都在书架上了' : ''))
  } else {
    list.replaceChildren(...renderCiting())
    const missing = (citing?.entries ?? []).filter((c) => c.readingId === null)
    const lines = missing.map((c) => c.doi ?? (c.title.length >= 12 ? c.title : '')).filter(Boolean)
    if (lines.length > 0) {
      const btn = h<HTMLButtonElement>('button', { class: 'rfs-all', type: 'button' }, `下载不在书架的 ${missing.length} 篇`)
      btn.addEventListener('click', () => fetchLines(lines))
      foot.replaceChildren(h('span', { class: 'rfs-hint' }, ''), btn)
    } else foot.replaceChildren()
  }
}

function show(): void {
  visible = true
  const panel = $('#refs-panel')
  if (panel) panel.hidden = false
  $('#reader').classList.add('refs-open')
  $('#refs-btn')?.classList.add('toggle-on')
  void ensureRefs().then(() => {
    if (tab === 'citing') void loadCiting()
  })
  if (tab === 'citing') void loadCiting()
}

function hide(): void {
  visible = false
  const panel = $('#refs-panel')
  if (panel) panel.hidden = true
  $('#reader').classList.remove('refs-open')
  $('#refs-btn')?.classList.remove('toggle-on')
}

export function toggleRefsPanel(): void {
  if (visible) hide()
  else show()
}

export function isRefsPanelOpen(): boolean {
  return visible
}

/** 换了一篇论文（openReader 里调用）：清掉上一篇的缓存，面板开着就重新算 */
export function refsReadingChanged(): void {
  refsFor = 0
  citingFor = 0
  citing = null
  citingLoading = false
  refsLoading = false
  refs = []
  if (visible) show()
}

export function initRefsPanel(d: Deps): void {
  deps = d
  $('#refs-btn')?.addEventListener('click', () => toggleRefsPanel())
  $('#refs-close')?.addEventListener('click', () => hide())
  $('#refs-panel .rfs-tabs')?.addEventListener('click', (e) => {
    const b = (e.target as HTMLElement).closest<HTMLElement>('[data-tab]')
    if (!b?.dataset.tab) return
    tab = b.dataset.tab === 'citing' ? 'citing' : 'refs'
    render()
    if (tab === 'citing') void loadCiting()
  })
}
