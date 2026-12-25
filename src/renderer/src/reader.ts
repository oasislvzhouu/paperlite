import * as pdfjsLib from 'pdfjs-dist'
import type { PDFDocumentProxy } from 'pdfjs-dist'
import katex from 'katex'
import 'katex/dist/katex.min.css'
import { chatPaperOpened, chatPaperOpening, initChatPanel } from './chat-panel'
import {
  extractReflowBlocks,
  extractReflowBlocksMupdf,
  cropPageImages,
  isFigureCaptionStart,
  isFigureCaptionBlock,
  isCaptionText,
  countWords,
  setOcrRecognizer,
  type MupdfPageLike,
  type ReflowBlock
} from './reflow'
import { applyHighlights, initHighlightEvents, loadHighlights } from './highlights'
import { recreatePdfWorker } from './worker-mgr'
import { isPollutedLatex } from './llm-shared'
import { applySettings, getSettings, updateSettings } from './settings'
import { initCitationEvents, linkCitations } from './citations'
import { initNotesPanel } from './notes-panel'
import { initMediaTools } from './media-tools'
import { initRefsPanel, refsReadingChanged } from './refs-panel'

type Mode = 'reflow' | 'original'

/** 版面宽度三档（对齐原版可调宽度），localStorage 持久化。
 *  宽度用 px 固定（按 16px 基准字号换算），字号增减只改变正文大小，
 *  不改变栏宽——否则图表/表格/公式裁图会随正文字号一起放大缩小。 */
const WIDTH_BASE_FONT_PX = 16
const WIDTHS = [
  { em: 42, label: '窄' },
  { em: 56, label: '宽' },
  { em: 72, label: '超宽' }
]
// 启动默认「超宽」（对齐原版），会话内可临时切换
let widthIdx = WIDTHS.length - 1

function applyWidth(): void {
  const w = WIDTHS[widthIdx]
  const px = Math.round(w.em * WIDTH_BASE_FONT_PX)
  $('#reflow-article').style.setProperty('--reflow-width', `${px}px`)
  const btn = $('#width-btn')
  btn.textContent = w.label
  btn.title = `版面宽度：${w.label}（${px}px，点击切换）`
}

interface TocEntry {
  title: string
  page: number
  level: number
  /** 由标题块生成的条目：跳转到对应元素 */
  bi?: number
}
let toc: TocEntry[] = []

async function loadOutline(d: PDFDocumentProxy): Promise<TocEntry[]> {
  const out: TocEntry[] = []
  const walk = async (items: Array<{ title?: string; dest?: unknown; items?: unknown[] }>, level: number): Promise<void> => {
    for (const it of items) {
      let page = 0
      try {
        if (it.dest) {
          const dest = typeof it.dest === 'string' ? await d.getDestination(it.dest) : it.dest
          if (Array.isArray(dest) && dest[0] != null) {
            const idx = typeof dest[0] === 'object'
            ? await d.getPageIndex(dest[0] as Parameters<typeof d.getPageIndex>[0])
            : (dest[0] as number)
            page = idx + 1
          }
        }
      } catch {
        /* 单个书签解析失败忽略 */
      }
      out.push({ title: it.title ?? '', page, level })
      if (Array.isArray(it.items) && it.items.length > 0) await walk(it.items as never, level + 1)
    }
  }
  let items: Array<{ title?: string; dest?: unknown; items?: unknown[] }> = []
  try {
    items = (await d.getOutline()) ?? []
  } catch {
    items = []
  }
  await walk(items, 1)
  if (out.length === 0 && blocks) {
    // PDF 无内嵌书签 → 用重排引擎识别的标题生成目录
    blocks.forEach((b, bi) => {
      if (b.kind === 'heading' && b.text.trim().length > 1) {
        out.push({ title: b.text, page: b.page, level: clamp(b.level ?? 2, 1, 3), bi })
      }
    })
  }
  return out
}

function renderToc(): void {
  const list = $('#toc-list')
  if (toc.length === 0) {
    list.innerHTML = '<div style="padding:14px;color:var(--muted);font-size:13px;">此 PDF 没有内嵌书签目录</div>'
    return
  }
  const esc = (s: string): string =>
    s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] as string)
  list.innerHTML = toc
    .map(
      (t, i) =>
        `<button class="toc-item l${clamp(t.level, 1, 3)}" data-i="${i}">${esc(t.title)}<span class="toc-pg">${t.page || ''}</span></button>`
    )
    .join('')
}

let doc: PDFDocumentProxy | null = null
let task: pdfjsLib.PDFDocumentLoadingTask | null = null
let readingId = 0
/** 当前文献的累计阅读时长（秒）与本次会话起点 */
let readSecsBase = 0
let sessionStart = 0
/** PDF 元数据（标题/作者/年份），供引用导出使用 */
let pdfMeta: { title?: string; author?: string; created?: string } = {}
let currentInfo: { id: number; title: string; page_count: number | null; size_bytes: number } | null = null

const readTimeKey = (id: number): string => `pl.readtime.${id}`
function loadReadSecs(id: number): number {
  const v = Number(localStorage.getItem(readTimeKey(id)) ?? '0')
  return Number.isFinite(v) ? v : 0
}
/** 把本次会话时长结算进 localStorage，同时记一笔到数据库的阅读记录（阅读统计用）。
 *  restart=true：还在读，接着从此刻重新计时（定时结算时用） */
function flushReadTime(restart = false): void {
  if (readingId > 0 && sessionStart > 0) {
    const add = Math.max(0, Math.round((Date.now() - sessionStart) / 1000))
    if (add >= 1) {
      localStorage.setItem(readTimeKey(readingId), String(loadReadSecs(readingId) + add))
      void window.paperlite.logReadTime(readingId, add).catch(() => {})
    }
  }
  sessionStart = restart ? Date.now() : 0
}
function fmtDuration(sec: number): string {
  if (sec < 60) return `${sec} 秒`
  const m = Math.floor(sec / 60)
  if (m < 60) return `${m} 分钟`
  const h = Math.floor(m / 60)
  return `${h} 小时 ${m % 60} 分`
}
let pageNum = 1
let zoom = 1
let fitWidth = true
let saveTimer: number | undefined
let scrollTimer: number | undefined

let mode: Mode = 'reflow'
let blocks: ReflowBlock[] | null = null
let mupdfBlocks: ReflowBlock[] | null = null
let llmPageBlocks = new Map<number, ReflowBlock[]>()
let mupdfDocRef: { loadPage: (n: number) => { toPixmap: (m: unknown, c: unknown) => { asPNG: () => Uint8Array } } } | null = null
/* eslint-disable @typescript-eslint/no-explicit-any */
let mupdfModuleRef: any = null
/** MuPDF 模块：动态导入包装模块（独立 chunk，避免顶层 await 阻塞主图） */
async function loadMupdf(): Promise<any> {
  if (mupdfModuleRef) return mupdfModuleRef
  const mod: any = await import('./mupdf-loader')
  const m = mod.mupdf ?? mod.default ?? mod
  if (!m || typeof m.Document?.openDocument !== 'function') {
    const keys = Object.keys(mod ?? {}).join(',')
    throw new Error(`mupdf-loader 未导出可用模块（keys: ${keys}）`)
  }
  mupdfModuleRef = m
  return m
}
let llmParsing = new Set<number>()

/* 扫描件文字识别：识别在主进程的 worker 里跑（PP-OCR 识别模型），这里只经 IPC 取结果。
   进度写在加载提示上——一篇十几页的扫描件第一次打开要等十几秒，之后结果有缓存 */
const REFLOW_LOADING_TEXT = '正在解析排版…'
const setOcrProgress = (done: number, total: number): void => {
  const el = $('#reflow-loading')
  if (!el || el.hidden) return
  el.textContent = `正在识别扫描件上的文字（${done}/${total} 页）…`
}
setOcrRecognizer({
  detectPages: (readingId) => window.paperlite.ocrDetectPages(readingId),
  recognizePages: (readingId, pages) => window.paperlite.ocrRecognize(readingId, pages)
})
window.paperlite.onOcrProgress((p) => setOcrProgress(p.done, p.total))


/** 正文字号（与阅读设置共享、持久化） */
let reflowFont = getSettings().size

const $ = <T extends HTMLElement>(sel: string): T => document.querySelector(sel) as T

const clamp = (v: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, v))

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] as string
  )
}

export async function openReader(id: number, opts?: { page?: number }): Promise<void> {
  const info = await window.paperlite.openReading(id)
  if (!info) return
  flushReadTime() // 切换文献：先结算上一篇的阅读时长
  await task?.destroy()
  const load = (): void => {
    task = pdfjsLib.getDocument({
      url: window.paperlite.pdfUrl(id),
      cMapUrl: 'assets/cmaps/',
      cMapPacked: true,
      standardFontDataUrl: 'assets/standard_fonts/',
      isOffscreenCanvasSupported: false,
    disableFontFace: true
    })
  }
  load()
  doc = await task!.promise
  // 会话级 worker 随机坏死检测：渲染探测失败 → 重建 worker 重载文档（最多 2 轮）
  for (let attempt = 0; attempt < 1 && !(await quickRenderProbe()); attempt++) {
    await task!.destroy()
    recreatePdfWorker()
    load()
    doc = await task!.promise
  }
  readingId = id
  currentInfo = { id, title: info.title, page_count: doc.numPages, size_bytes: info.sizeBytes }
  readSecsBase = loadReadSecs(id)
  sessionStart = Date.now()
  try {
    const meta = await doc.getMetadata()
    const mi = (meta?.info ?? {}) as Record<string, unknown>
    const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined)
    pdfMeta = {
      title: str(mi['Title']),
      author: str(mi['Author']),
      created: str(mi['CreationDate'])
    }
  } catch {
    pdfMeta = {}
  }
  pageNum = clamp(opts?.page ?? (info.lastPage || 1), 1, doc.numPages)
  zoom = 1
  pageCanvasCache.clear()
  formulaPageCanvas.clear()
  llmPageBlocks.clear()
  llmParsing.clear()
  $('#reader-title').textContent = info.title
  $('#page-total').textContent = String(doc.numPages)
  $('#shelf-view').hidden = true
  $('#reader').hidden = false
  chatPaperOpening()

  // 解析重排：MuPDF 原生行分组优先（行质量远高于 pdf.js 碎片文本），
  // 失败时回退 pdf.js 文本管线；大文件解析给加载提示
  $('#reflow-loading').textContent = REFLOW_LOADING_TEXT
  $('#reflow-loading').hidden = false
  try {
    const res = await fetch(window.paperlite.pdfUrl(id))
    const buf = new Uint8Array(await res.arrayBuffer())
    const mupdfMod = await loadMupdf()
    const mupdfDoc = mupdfMod.Document.openDocument(buf, 'application/pdf')
    mupdfDocRef = mupdfDoc as unknown as NonNullable<typeof mupdfDocRef>
    const mupdfPages: MupdfPageLike[] = []
    for (let p = 0; p < mupdfDoc.countPages(); p++) mupdfPages.push(mupdfDoc.loadPage(p) as unknown as MupdfPageLike)
    blocks = await extractReflowBlocksMupdf(mupdfPages, { readingId: id })
  } catch (err) {
    console.warn('[paperlite] MuPDF 提取失败，回退 pdf.js 管线', err)
    try {
      blocks = await extractReflowBlocks(doc)
    } catch {
      blocks = null
    }
  }
  mupdfBlocks = blocks
  vectorAttachRunning = false
  if (!blocks || blocks.length === 0) blocks = null
  chatPaperOpened(id)
  $('#reflow-loading').hidden = true
  $('#reflow-loading').textContent = REFLOW_LOADING_TEXT

  if (blocks && blocks.length > 0) {
    mode = 'reflow'
  } else {
    mode = 'original'
    blocks = null
    $('#reflow-article').innerHTML =
      '<p class="reflow-notice">此 PDF 没有可提取的文字层（可能是扫描件），已切换到原版模式。OCR 支持在路线图后续阶段。</p>'
  }
  if (mode === 'reflow' && blocks) {
    try {
      await refineAtomicRects(blocks)
      suppressBlocksInsideTables(blocks)
    } catch {
      /* 边框校正失败时沿用文本判据 rect */
    }
  }
  applyMode()
  // 换了一篇：参考文献面板清掉上一篇的内容（面板开着就用新块的重新算）
  refsReadingChanged()
  if (mode === 'reflow') {
    renderReflow()
    void attachVectorFigures()
    applyWidth()
    goTo(pageNum)
    void loadHighlights(id).then(() => applyHighlights())
    void hydrateTranslations()
    // 公式保真裁图优先（对标 no-reflow-formula）；LLM→KaTeX 作为可选增强
    window.setTimeout(() => {
      if (readingId === id && mode === 'reflow') void renderFormulasAsImages()
    }, 600)
    // 表格原子块（MuPDF 裁图）与公式同源，紧跟其后（不依赖 pdf.js render 状态）
    window.setTimeout(() => {
      if (readingId === id && mode === 'reflow') void attachTables()
    }, 1000)
    // render 恢复窗口：图片管线独立探测恢复（平台级泄洪期可达分钟级）
    window.setTimeout(() => {
      if (readingId === id && mode === 'reflow') void attachImages()
    }, 8000)
    // 旧逐公式 LLM 路径已由 parseAllPages（整页批量）取代，不再调度——
    // 两条路径都会改写 .formula 内容，并行会产生污染叠加
  } else {
    applyWidth()
    pdfScrollBuilt = false
    await buildPdfScroll()
    goTo(pageNum)
  }
  toc = await loadOutline(doc)
  renderToc()
  void window.paperlite.saveProgress(id, pageNum, doc.numPages)
}

/* ── 论文信息弹窗：进度 / 阅读时长 / 引用导出 ── */

function fmtSize(bytes: number): string {
  if (!bytes) return '—'
  return bytes >= 1048576 ? `${(bytes / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`
}

function yearOf(created?: string): string {
  const m = created ? /(\d{4})/.exec(created) : null
  return m ? m[1] : String(new Date().getFullYear())
}

/** 作者串 → "姓, 名 and 姓, 名"（BibTeX 惯例；解析失败则原样） */
function bibAuthors(author?: string): string {
  if (!author) return ''
  return author
    .split(/[,;]|\s+and\s+/i)
    .map((x) => x.trim())
    .filter(Boolean)
    .map((name) => {
      const parts = name.split(/\s+/)
      if (parts.length === 1) return name
      const last = parts[parts.length - 1]
      return `${last}, ${parts.slice(0, -1).join(' ')}`
    })
    .join(' and ')
}

function bibKey(): string {
  const a = bibAuthors(pdfMeta.author).split(' and ')[0] ?? ''
  const surname = (a.split(',')[0] || 'paper').replace(/[^A-Za-z]/g, '').toLowerCase() || 'paper'
  const t = (pdfMeta.title ?? currentInfo?.title ?? 'untitled')
    .split(/\s+/)
    .filter((w) => /[A-Za-z]{4,}/.test(w))[0]
  return `${surname}${yearOf(pdfMeta.created)}${(t ?? '').replace(/[^A-Za-z]/g, '').toLowerCase()}`
}

function bibtex(): string {
  const title = pdfMeta.title ?? currentInfo?.title ?? ''
  const authors = bibAuthors(pdfMeta.author)
  const year = yearOf(pdfMeta.created)
  const lines = [
    `@article{${bibKey()},`,
    title ? `  title   = {${title}},` : '',
    authors ? `  author  = {${authors}},` : '',
    `  year    = {${year}},`,
    `  note    = {PaperLite}`,
    '}'
  ]
  return lines.filter(Boolean).join(String.fromCharCode(10))
}

function endnote(): string {
  const title = pdfMeta.title ?? currentInfo?.title ?? ''
  const year = yearOf(pdfMeta.created)
  const rows = ['%0 Journal Article']
  if (pdfMeta.author) rows.push(`%A ${pdfMeta.author}`)
  if (title) rows.push(`%T ${title}`)
  rows.push(`%D ${year}`)
  rows.push('%Z PaperLite')
  return rows.join(String.fromCharCode(10))
}

async function copyText(text: string, okMsg: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text)
    showChip(okMsg)
  } catch {
    showChip('复制失败（剪贴板不可用）')
  }
}

function showChip(msg: string): void {
  const chip = document.querySelector<HTMLElement>('#trans-status')
  const text = document.querySelector<HTMLElement>('#trans-status-text')
  if (!chip || !text) return
  text.textContent = msg
  chip.classList.remove('done')
  chip.hidden = false
  window.setTimeout(() => {
    chip.classList.add('done')
    window.setTimeout(() => (chip.hidden = true), 450)
  }, 1600)
}

/** 把高亮和笔记写成 PDF 批注，另存一份（点笔记侧栏的「导出 PDF」） */
async function exportAnnotated(): Promise<void> {
  if (!currentInfo) return
  if (!blocks || blocks.length === 0) {
    showChip('这篇没有可用的排版信息（原版模式），没法把高亮写回 PDF')
    return
  }
  const meta = blocks.map((b) => ({ page: b.page, cross: b.cross ?? null }))
  showChip('正在把高亮写进 PDF…')
  try {
    const res = await window.paperlite.exportAnnotatedPdf(currentInfo.id, meta)
    if (res.canceled) {
      showChip('已取消导出')
      return
    }
    if (!res.ok) showChip(res.error ?? '导出失败')
    else showChip(`已导出：写入 ${res.written} 条高亮${res.skipped > 0 ? `，${res.skipped} 条没在原文里对上` : ''}`)
  } catch (err) {
    showChip(`导出失败：${err instanceof Error ? err.message : String(err)}`)
  }
}

function renderInfoPop(): void {
  const body = document.querySelector<HTMLElement>('#info-body')
  if (!body || !currentInfo) return
  const pages = currentInfo.page_count ?? 0
  const progress = pages > 0 ? Math.round((pageNum / pages) * 100) : 0
  const secs = loadReadSecs(readingId) + (sessionStart ? Math.round((Date.now() - sessionStart) / 1000) : 0)
  body.innerHTML = `
    <div class="info-title">${(pdfMeta.title ?? currentInfo.title).replace(/[<>&]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;' })[c] as string)}</div>
    <div class="info-grid">
      <span>作者</span><b>${pdfMeta.author ? pdfMeta.author.replace(/[<>&]/g, '') : '—'}</b>
      <span>年份</span><b>${yearOf(pdfMeta.created)}</b>
      <span>页数</span><b>${pages || '—'}</b>
      <span>文件</span><b>${fmtSize(currentInfo.size_bytes)}</b>
      <span>阅读进度</span><b>${progress}%（第 ${pageNum} 页）</b>
      <span>累计阅读</span><b>${fmtDuration(secs)}</b>
    </div>
    <div class="info-bar"><i style="width:${Math.min(100, progress)}%"></i></div>`
}

export function closeReader(): void {
  flushReadTime()
  $('#reader').hidden = true
  $('#shelf-view').hidden = false
}

/** 给 AI 讨论用的论文正文：标题、摘要、各级小标题和段落，按阅读顺序；图表只留题注，公式给 LaTeX。
 *  正文很长时截断（讨论时每一轮都要带上，太长既慢又贵） */
export function paperContext(): string {
  if (!blocks) return ''
  const out: string[] = []
  let chars = 0
  for (const b of blocks) {
    const t = (b.text ?? '').replace(/\s+/g, ' ').trim()
    let piece = ''
    if (b.kind === 'heading' && t) piece = `\n${'#'.repeat(Math.min(4, Math.max(1, b.level ?? 1)))} ${t}\n`
    else if (b.kind === 'paragraph' && t) {
      if (b.role === 'ref-entry') piece = '' // 参考文献不带：又长又占地方
      else if (b.role === 'title') piece = `# ${t}\n`
      else if (b.role === 'abstract') piece = `摘要：${t}\n`
      else if (b.role === 'authors') piece = `作者：${t}\n`
      else if (b.role === 'keywords') piece = `关键词：${t}\n`
      else if (b.role === 'caption') piece = `[图表题注] ${t}\n`
      else piece = `${t}\n`
    } else if (b.kind === 'formula' && typeof b.latex === 'string' && b.latex && b.latex !== 'table')
      piece = `$$${b.latex}$$\n`
    if (!piece) continue
    out.push(piece)
    chars += piece.length
    if (chars > 60000) {
      out.push('\n（正文太长，后面的部分没有带上）')
      break
    }
  }
  return out.join('\n').trim()
}

/* ── 模式切换 ─────────────────────────────── */

function applyMode(): void {
  document.body.classList.toggle('reflow-mode', mode === 'reflow')
  $('#reflow-btn').classList.toggle('toggle-on', mode === 'reflow')
  $('#original-btn').classList.toggle('toggle-on', mode === 'original')
  $('#reflow-wrap').hidden = mode !== 'reflow'
  $('#page-wrap').hidden = mode !== 'original'
}

/* ── 排版模式 ─────────────────────────────── */

/** 记录每个块在 blocks 中的下标，用于翻译对位 */
function renderReflow(): void {
  if (!blocks) return
  const article = $('#reflow-article')
  const parts: string[] = []
  let lastPage = 0
  blocks.forEach((b, bi) => {
    if (b.page !== lastPage) {
      // 只保留不可见的页锚点：翻页/进度同步依赖 offsetTop，正文完全连贯
      parts.push(`<div class="page-sep" data-page="${b.page}" aria-hidden="true"></div>`)
      lastPage = b.page
    }
    const body = b.html ?? escapeHtml(b.text)
    if (b.kind === 'formula') {
      parts.push(`<div class="formula" data-bi="${bi}">${body}</div>`)
    } else if (b.kind === 'image') {
      const imgs = (b.images ?? [])
        .map((src) => `<img src="${src}" alt="figure" loading="lazy" />`)
        .join('')
      parts.push(`<figure class="figure" data-bi="${bi}">${imgs}</figure>`)
    } else if (b.kind === 'table') {
      const algoCls = b.role === 'algorithm' ? ' algorithm' : ''
      // 原子块：裁图 + 透明文字覆盖层（文字可选中/可复制）
      const r = b.rect
      const tl = b.textLines ?? []
      let overlay = ''
      if (r && tl.length > 0) {
        const W = Math.max(1, r.x1 - r.x0)
        const H = Math.max(1, r.y1 - r.y0)
        const spans = tl
          .map(
            (t) =>
              `<span style="left:${((t.x / W) * 100).toFixed(2)}%;top:${((t.y / H) * 100).toFixed(2)}%;font-size:${((t.fs / W) * 100).toFixed(3)}cqw">${escapeHtml(t.text)}</span>`
          )
          .join('')
        overlay = `<div class="atomic-text" aria-hidden="true">${spans}</div>`
      }
      // 表注排在表体下方的版式（CVPR/ICML/Springer 部分论文）：表题放在裁图之后。
      // 成句的长表注（CVPR "Table 1: Comparison of … Bold and underline represent …"）
      // 不转大写：整段大写难读；大写只留给 "TABLE I" 式短表号
      const capCls = `${b.captionBelow ? ' cap-below' : ''}${(b.text ?? '').trim().length > 80 ? ' long-cap' : ''}`
      // 无标题的代码清单：裁图上方没有题名，不出空的 figcaption
      const caption = (b.text ?? '').trim() ? `<figcaption>${body}</figcaption>` : ''
      parts.push(
        b.captionBelow
          ? `<figure class="figure table${capCls}${algoCls}" data-bi="${bi}"><div class="atomic">${overlay}</div>${caption}</figure>`
          : `<figure class="figure table${capCls}${algoCls}" data-bi="${bi}">${caption}<div class="atomic">${overlay}</div></figure>`
      )
    } else if (b.kind === 'heading') {
      const lvl = clamp(b.level ?? 3, 1, 4)
      const roleCls = `${b.role ? ` ${b.role}` : ''}${b.fontKind ? ` ff-${b.fontKind}` : ''}${b.cross ? ` cross-${b.cross}` : ''}`
      // 标题字号用 PDF 原始比例（em），保留原文的层级视觉差；
      // 首页标题/作者按原文对齐：靠栏左缘的（Elsevier 左对齐版式）不再居中
      // 多行标题按各行 x0 是否一致判定对齐（MDPI 左对齐 vs IEEE 居中）；
      // 单行标题/作者沿用「靠左缘 ⇒ 左对齐」的兜底
      const wantLeft =
        b.align === 'left' ||
        (!b.align && (b.role === 'title' || b.role === 'authors') && (b.left ?? 999) <= 60)
      const flushLeft = (b.role === 'title' || b.role === 'authors' || lvl === 1) && wantLeft
      const fs = [
        b.fontScale ? `font-size:${(b.fontScale * (lvl === 1 ? 1.35 : 1)).toFixed(2)}em` : '',
        flushLeft ? 'text-align:left' : ''
      ]
        .filter(Boolean)
        .join(';')
      const fsAttr = fs ? ` style="${fs}"` : ''
      parts.push(`<h${lvl} class="${roleCls.trim()}" data-bi="${bi}"${fsAttr}>${body}</h${lvl}>`)
    } else {
      const roleCls = `${b.role ? ` ${b.role}` : ''}${b.fontKind ? ` ff-${b.fontKind}` : ''}${b.cross ? ` cross-${b.cross}` : ''}`
      const crossAttr = b.cross ? ` data-cross="${b.cross}"` : ''
      const flushLeft = b.role === 'authors' && (b.left ?? 999) <= 60
      const alignAttr = flushLeft ? ' style="text-align:left"' : ''
      parts.push(`<p class="${roleCls.trim()}" data-bi="${bi}"${crossAttr}${alignAttr}>${body}</p>`)
    }
  })
  article.innerHTML = parts.join('\n')
  reflowFont = getSettings().size
  applySettings()
  // 引用角标转链接（只改结构不改文本，highlight 偏移不受影响）
  linkCitations()
  article.classList.remove('show-trans', 'has-trans')
  // 翻译按钮状态随文献重置（上一文献的「已译」不能带到这一篇）
  const transBtn = $('#translate-btn') as HTMLButtonElement
  transBtn.textContent = '译'
  transBtn.title = TRANS_BTN_TITLE
  transBtn.classList.remove('toggle-on')
}

const TRANS_BTN_TITLE = 'AI 翻译（GLM，双语对照）'

/** 渐进图片挂载：文本渲染后逐页补图（单页 4s 护栏，失败不影响阅读） */
/** 插图/图区内的文字块（坐标轴标签、图内注释）由裁图呈现，
 *  从 DOM 移除对应段落，避免巨大的 "Accuracy"/"Time(ms/signal)" 重复渲染 */
function removeTextBlocksInRegions(
  pageNo: number,
  regions: Array<{ x0: number; y0: number; x1: number; y1: number }>
): void {
  if (!blocks) return
  const article = $('#reflow-article')
  blocks.forEach((b, bi) => {
    if (b.page !== pageNo || b.top === undefined) return
    if (b.kind === 'image' || b.kind === 'table') return
    if (b.role === 'caption') return
    if (isCaptionText(b.text)) return
    // 横向按块的中线判：左栏图区的右界（栏缝 + 6）加上 10pt 容差会伸进右栏 8pt，按左缘判会把
    // 右栏顶格排的标题（"5.2. TFF case"、"6. Conclusion"）当成图内文字删掉
    const cx =
      b.rect
        ? (b.rect.x0 + b.rect.x1) / 2
        : b.left !== undefined && b.right !== undefined
          ? (b.left + b.right) / 2
          : (b.left ?? 0)
    const inside = regions.some(
      (r) =>
        b.top! >= r.y0 - 4 &&
        b.top! <= r.y1 + 4 &&
        cx >= r.x0 - 10 &&
        cx <= r.x1 + 10
    )
    if (inside) article.querySelector(`[data-bi="${bi}"]`)?.remove()
  })
}

/** 在图注块之前插入图（同页图），不依赖 top 锚点——跨页合并后 top 顺序
 *  可能失效，按 block 索引定位最稳。 */

/** 从 MuPDF 页面画布裁矢量图区域（top-down 坐标）。绕开 pdf.js 算子列表：
 *  矢量图页在 pdf.js getOperatorList 上可能长时间不返回，MuPDF 渲染稳定。 */
async function cropMupdfRegion(
  pageNo: number,
  r: { x0: number; y0: number; x1: number; y1: number }
): Promise<string | null> {
  const scale = 2
  const cv = await getPageCanvasMupdf(pageNo, scale)
  if (!cv) return null
  const sx = Math.max(0, r.x0 * scale)
  const sy = Math.max(0, r.y0 * scale)
  const sw = Math.min(cv.width - sx, (r.x1 - r.x0) * scale)
  const sh = Math.min(cv.height - sy, (r.y1 - r.y0) * scale)
  if (sw < 30 || sh < 20) return null
  const out = document.createElement('canvas')
  out.width = Math.floor(sw)
  out.height = Math.floor(sh)
  const cx = out.getContext('2d')
  if (!cx) return null
  cx.fillStyle = '#fff'
  cx.fillRect(0, 0, out.width, out.height)
  cx.drawImage(cv, sx, sy, sw, sh, 0, 0, out.width, out.height)
  let ix0 = out.width
  let iy0 = out.height
  let ix1 = -1
  let iy1 = -1
  try {
    const data = cx.getImageData(0, 0, out.width, out.height).data
    for (let y = 0; y < out.height; y++) {
      for (let x = 0; x < out.width; x++) {
        const k = (y * out.width + x) * 4
        if (data[k] < 245 || data[k + 1] < 245 || data[k + 2] < 245) {
          if (x < ix0) ix0 = x
          if (x > ix1) ix1 = x
          if (y < iy0) iy0 = y
          if (y > iy1) iy1 = y
        }
      }
    }
  } catch {
    return null
  }
  if (ix1 < 0 || ix1 - ix0 < 20 || iy1 - iy0 < 20) return null
  const tw = ix1 - ix0 + 3
  const th = iy1 - iy0 + 3
  const trimmed = document.createElement('canvas')
  trimmed.width = tw
  trimmed.height = th
  const tcx = trimmed.getContext('2d')
  if (!tcx) return null
  tcx.fillStyle = '#fff'
  tcx.fillRect(0, 0, tw, th)
  tcx.drawImage(out, ix0, iy0, tw, th, 0, 0, tw, th)
  return trimmed.toDataURL('image/png')
}

function insertFigure(
  pageNo: number,
  yTop: number,
  dataUrl: string,
  naturalRatio = 1,
  mark?: VectorMark
): void {
  const article = $('#reflow-article')
  if (!blocks) return
  const key = `${pageNo}-${Math.round(yTop)}`
  if (article.querySelector(`figure[data-key="${key}"]`)) return
  const fig = document.createElement('figure')
  fig.className = 'figure'
  fig.dataset['key'] = key
  const img = document.createElement('img')
  img.src = dataUrl
  // 按自然尺寸占比展示：小图不拉满（下限 42% 保可读，上限 100%）
  const pct = Math.round(Math.min(100, Math.max(42, naturalRatio * 115)))
  img.style.maxWidth = pct + '%'
  fig.appendChild(img)
  tagVectorFigure(fig, mark)
  // 插到同页第一个 top >= 图片顶的块之前；没有则放页尾（下一页分隔符前）
  // 按 y 序找锚点：blocks 数组因跨页合并可能不是 top 单调的，直接 find
  // 会命中页尾块，把图插到错误位置（MDPI Fig.4 曾被插到页末）
  const anchor = blocks
    .map((b, bi) => ({ b, bi }))
    .filter((x) => x.b.page === pageNo && x.b.top !== undefined && x.b.top >= yTop)
    .sort((a, b) => (a.b.top ?? 0) - (b.b.top ?? 0))[0]
  const anchorEl = anchor ? article.querySelector(`[data-bi="${anchor.bi}"]`) : null
  if (anchorEl?.parentNode) {
    anchorEl.parentNode.insertBefore(fig, anchorEl)
  } else {
    const nextSep = article.querySelector(`.page-sep[data-page="${pageNo + 1}"]`)
    if (nextSep) article.insertBefore(fig, nextSep)
    else article.appendChild(fig)
  }
}

/** 从 pdf.js 算子流解析矢量边框：表格/算法框的水平线、垂直线。
 *  用来校正 MuPDF 文本判据算出的裁图 rect（MDPI Table 3 曾把整张
 *  Figure 9 吞进表格裁图）。坐标统一转成 top-down。 */
function pathRulesFromOps(
  opList: { fnArray: number[]; argsArray: unknown[] },
  OPS: Record<string, number>,
  pageH: number
): { h: Array<{ x0: number; x1: number; y: number }>; v: Array<{ x: number; y0: number; y1: number }> } {
  const h: Array<{ x0: number; x1: number; y: number }> = []
  const v: Array<{ x: number; y0: number; y1: number }> = []
  const addSeg = (x0: number, y0: number, x1: number, y1: number) => {
    const dx = Math.abs(x1 - x0)
    const dy = Math.abs(y1 - y0)
    if (dy < 1.2 && dx > 60) {
      h.push({ x0: Math.min(x0, x1), x1: Math.max(x0, x1), y: pageH - (y0 + y1) / 2 })
    } else if (dx < 1.2 && dy > 25) {
      v.push({ x: (x0 + x1) / 2, y0: pageH - Math.max(y0, y1), y1: pageH - Math.min(y0, y1) })
    }
  }
  for (let i = 0; i < opList.fnArray.length; i++) {
    if (opList.fnArray[i] !== OPS.constructPath) continue
    const [ops, args] = opList.argsArray[i] as [number[], number[]]
    let j = 0
    let cx = 0
    let cy = 0
    for (const op of ops) {
      if (op === OPS.rectangle) {
        const [x, y, w, hh] = args.slice(j, j + 4)
        j += 4
        const x2 = x + w
        const y2 = y + hh
        addSeg(x, y, x2, y)
        addSeg(x2, y, x2, y2)
        addSeg(x2, y2, x, y2)
        addSeg(x, y2, x, y)
        cx = x
        cy = y
      } else if (op === OPS.moveTo || op === OPS.lineTo) {
        const x = args[j++]
        const y = args[j++]
        if (op === OPS.lineTo) addSeg(cx, cy, x, y)
        cx = x
        cy = y
      } else if (op === OPS.curveTo) {
        j += 6
        cx = args[j - 2]
        cy = args[j - 1]
      } else if (op === OPS.curveTo2 || op === OPS.curveTo3) {
        // pdf.js: curveTo2/3 只带 4 个坐标（终点+控制点）
        j += 4
        cx = args[j - 2]
        cy = args[j - 1]
      }
    }
  }
  return { h, v }
}

/** 表格/算法裁图 rect 内的文字块（表体单元格、图内标签）已由裁图+覆盖层
 *  呈现，渲染前从块序列移除，避免表格文字在裁图下方重复出现。 */
function suppressBlocksInsideTables(blocks: ReflowBlock[]): void {
  const tables = blocks.filter((b) => b.kind === 'table' && b.rect)
  if (tables.length === 0) return
  for (let i = blocks.length - 1; i >= 0; i--) {
    const b = blocks[i]
    if (b.kind === 'table') continue
    if (b.role === 'caption') continue
    if (b.top === undefined) continue
    // 下边只留 2pt：表格区的区底已经含表体末行（yTop + 字号），表后紧贴的标题/段落
    // （行距只有五六pt：学位论文 "2.5.4 与后续章节关系" 紧跟表 2-4）不属于表格区。
    // 公式块没有 left，横向上要按它自己的裁剪矩形与表格矩形相交来判：否则同页另一栏、
    // 与表格同一高度的公式（表 9 右侧的式 (13)）也被当成表内文字
    const bx0 = b.left ?? b.rect?.x0
    const bx1 = b.right ?? b.rect?.x1 ?? b.left
    const inside = tables.some(
      (t) =>
        t.page === b.page &&
        t.rect &&
        b.top! >= t.rect.y0 - 6 &&
        b.top! <= t.rect.y1 + 2 &&
        (bx0 === undefined || bx0 <= t.rect.x1 + 12) &&
        (bx1 === undefined || bx1 >= t.rect.x0 - 12)
    )
    if (!inside) continue
    // 只有"被图内数字行隔断的句子"才需要把前后段拼回；表格单元格/图内
    // 文字块被裁图覆盖时直接丢弃。否则前后段合并会把图注吞进单元格再删掉
    // （MDPI p13 的 Figure 9 图注曾因此整块消失）。
    const nums = (b.text.match(/\d+(?:\.\d+)?/g) ?? []).length
    const words = (b.text.match(/[A-Za-z]{3,}/g) ?? []).length
    const numericRow = nums >= 2 && words <= 2
    const prev = blocks[i - 1]
    const next = blocks[i + 1]
    if (
      numericRow &&
      prev &&
      next &&
      prev.page === b.page &&
      next.page === b.page &&
      prev.kind === 'paragraph' &&
      next.kind === 'paragraph' &&
      !prev.role &&
      !next.role &&
      /^[a-z(,]/.test(next.text.trim()) &&
      !/[.!?;:]$/.test(prev.text.trim())
    ) {
      prev.text = `${prev.text.trim()} ${next.text.trim()}`.replace(/\s+/g, ' ').trim()
      prev.html = `${prev.html ?? prev.text} ${next.html ?? next.text}`
      blocks.splice(i + 1, 1)
    }
    blocks.splice(i, 1)
  }
}

/** 用矢量边框校正表格/算法块 rect：优先左右竖线对，其次水平线簇 */
async function refineAtomicRects(blocks: ReflowBlock[]): Promise<void> {
  if (!doc) return
  const byPage = new Map<number, ReflowBlock[]>()
  for (const b of blocks) {
    if (b.kind !== 'table' || !b.rect) continue
    const arr = byPage.get(b.page) ?? []
    arr.push(b)
    byPage.set(b.page, arr)
  }
  for (const [p, list] of byPage) {
    let page
    try {
      page = await doc.getPage(p)
    } catch {
      continue
    }
    const vp = page.getViewport({ scale: 1 })
    const opList = await Promise.race([
      page.getOperatorList().catch(() => null),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 8000))
    ])
    if (!opList) continue
    const rules = pathRulesFromOps(opList, pdfjsLib.OPS as unknown as Record<string, number>, vp.height)
    for (const b of list) {
      // 文本判据已经给出合理表体高度时不再用边框覆盖（MDPI p13 的表格
      // 与图共框，边框校正会把图重新吞回裁图）；只在裁图只剩表注时校正。
      if (b.rect!.y1 - b.rect!.y0 >= 60) continue
      const bandX0 = b.rect!.x0
      const bandX1 = b.rect!.x1
      const capTop = b.top ?? b.rect!.y0
      // 竖线对：两条 x 不同、y 区间重叠、起始在表注下方 80pt 内
      const vlines = rules.v.filter(
        (r) => r.x >= bandX0 - 12 && r.x <= bandX1 + 12 && r.y1 > capTop - 4 && r.y0 < capTop + 420
      )
      let best: { x0: number; x1: number; y0: number; y1: number } | null = null
      for (let i = 0; i < vlines.length; i++) {
        for (let j = i + 1; j < vlines.length; j++) {
          const a = vlines[i]
          const c = vlines[j]
          if (Math.abs(a.x - c.x) < 80) continue
          const top = Math.max(a.y0, c.y0)
          const bot = Math.min(a.y1, c.y1)
          if (bot - top < 40) continue
          if (top < capTop - 4 || top > capTop + 80) continue
          if (!best || bot - top > best.y1 - best.y0) {
            best = { x0: Math.min(a.x, c.x), x1: Math.max(a.x, c.x), y0: top, y1: bot }
          }
        }
      }
      if (!best) {
        // 水平线簇（无竖边框时）
        const hs = rules.h
          .filter((r) => r.y > capTop - 4 && r.y < capTop + 420 && r.x1 > bandX0 - 10 && r.x0 < bandX1 + 10)
          .sort((a, b) => a.y - b.y)
        const clusters: Array<{ y0: number; y1: number; x0: number; x1: number; n: number }> = []
        for (const r of hs) {
          const last = clusters[clusters.length - 1]
          if (
            last &&
            r.y - last.y1 <= 26 &&
            Math.abs(r.x0 - last.x0) <= 20 &&
            Math.abs(r.x1 - last.x1) <= 20
          ) {
            last.y1 = r.y
            last.x0 = Math.min(last.x0, r.x0)
            last.x1 = Math.max(last.x1, r.x1)
            last.n++
          } else clusters.push({ y0: r.y, y1: r.y, x0: r.x0, x1: r.x1, n: 1 })
        }
        const pick = clusters.filter((c) => c.n >= 2 && c.y0 - capTop < 60).sort((a, b) => b.n - a.n)[0]
        if (pick) best = { x0: pick.x0, x1: pick.x1, y0: pick.y0, y1: pick.y1 }
      }
      if (!best) continue
      // 表格与下方图共用一个外框时（MDPI p13：table 257-361 + figure 372-558
      // 在同一竖线框内），按框内水平线的密度切分：取下半区第一条横线作为
      // 分界，表格裁图不再吞掉整张图。
      if (best.y1 - best.y0 > 180) {
        const hasFigCap = blocks.some(
          (x) =>
            x.page === p &&
            x.top !== undefined &&
            x.top > best!.y0 &&
            x.top < best!.y1 + 460 &&
            isFigureCaptionBlock(x)
        )
        if (hasFigCap) {
          const mid = (best.y0 + best.y1) / 2
          const inner = rules.h
            .filter((r) => r.y > mid && r.y < best!.y1 && r.x1 > best!.x0 && r.x0 < best!.x1)
            .sort((a, c) => a.y - c.y)
          const split = inner.find((r) => r.y > best!.y0 + 90)
          if (split && split.y - best.y0 > 60) {
            best.y1 = split.y - 2
          }
        }
      }
      b.rect = {
        x0: Math.max(0, best.x0 - 2),
        x1: Math.min(vp.width - 6, best.x1 + 2),
        y0: best.y0 - 2,
        y1: best.y1 + 2
      }
    }
  }
}

/** 单次快速渲染探测（3s），用于判断本 worker 是否具备渲染能力 */
async function quickRenderProbe(): Promise<boolean> {
  if (!doc) return false
  try {
    const page = await doc.getPage(1)
    const vp = page.getViewport({ scale: 0.25 })
    const c = document.createElement('canvas')
    c.width = Math.max(1, Math.floor(vp.width))
    c.height = Math.max(1, Math.floor(vp.height))
    const cx = c.getContext('2d')
    if (!cx) return false
    await Promise.race([
      page.render({ canvasContext: cx, viewport: vp }).promise,
      new Promise((_, reject) => setTimeout(() => reject(new Error('probe-timeout')), 3000))
    ])
    return true
  } catch {
    const g = globalThis as { __plProbe?: number[] }
    g.__plProbe = [...(g.__plProbe ?? []), Math.round(performance.now())]
    return false
  }
}

/** 泄洪/毒化规避探测：低分辨率试渲染，3s 内响应即就绪。
 *  注意：绝不调用 renderTask.cancel()——cancel 会毒化 pdf.js v4 的 intentState，
 *  使该页（乃至后续）所有 render 永久挂起；超时直接丢弃任务引用即可 */
async function probeRenderReady(): Promise<boolean> {
  if (!doc) return false
  try {
    const page = await doc.getPage(1)
    for (let i = 0; i < 8; i++) {
      try {
        const vp = page.getViewport({ scale: 0.25 })
        const c = document.createElement('canvas')
        c.width = Math.max(1, Math.floor(vp.width))
        c.height = Math.max(1, Math.floor(vp.height))
        const cx = c.getContext('2d')
        if (!cx) return false
        await Promise.race([
          page.render({ canvasContext: cx, viewport: vp }).promise,
          new Promise((_, reject) => setTimeout(() => reject(new Error('probe-timeout')), 3000))
        ])
        return true
      } catch {
        const g = globalThis as { __plProbe?: number[] }
        g.__plProbe = [...(g.__plProbe ?? []), Math.round(performance.now())]
        await new Promise((r) => setTimeout(r, 5000))
      }
    }
  } catch {
    /* ignore */
  }
  return false
}

function showRenderDownTip(): void {
  const g = globalThis as { __plRenderTipShown?: boolean }
  if (g.__plRenderTipShown) return
  g.__plRenderTipShown = true
  const chip = document.querySelector('#trans-status') as HTMLElement | null
  const text = document.querySelector('#trans-status-text') as HTMLElement | null
  if (!chip || !text) return
  text.textContent = '本会话图表渲染未就绪，重启应用可恢复'
  chip.classList.remove('done')
  chip.hidden = false
  window.setTimeout(() => {
    chip.classList.add('done')
    window.setTimeout(() => (chip.hidden = true), 450)
  }, 4000)
}

let vectorAttachRunning = false

type RawLine = { x0: number; x1: number; y: number; h: number; text: string }
/** 当前文档各页的原始文本行（矢量图区推断用，换文档时清空） */
const rawLinesCache = new Map<number, RawLine[]>()
let rawLinesDoc: unknown = null

/** 矢量兜底插入的图打上页码与 y 范围：pdf.js 位图管线随后就位时，同一位置的
 *  位图才是正主（更完整、分辨率更高），要撤掉这张区域裁图，否则一张插图出现两次 */
type VectorMark = { page: number; y0: number; y1: number }
function tagVectorFigure(fig: HTMLElement, mark: VectorMark | undefined): void {
  if (!mark) return
  fig.dataset['vec'] = '1'
  fig.dataset['page'] = String(mark.page)
  fig.dataset['y0'] = String(Math.round(mark.y0))
  fig.dataset['y1'] = String(Math.round(mark.y1))
}

/** pdf.js 渲染不可用时的矢量插图兜底：只用 MuPDF 页面画布，
 *  按图注上方区域裁图（不依赖 getOperatorList / 页面 render）。 */
function insertFigureAtCaption(
  cap: ReflowBlock,
  dataUrl: string,
  naturalRatio = 1,
  mark?: VectorMark
): boolean {
  const article = $('#reflow-article')
  const nodes = [...article.querySelectorAll<HTMLElement>('[data-bi]')]
  const prefix = cap.text.trim().slice(0, 18)
  let el = nodes.find((n) => n.textContent.trim().startsWith(prefix)) ?? null
  if (!el && blocks) {
    const after = blocks
      .map((b, bi) => ({ b, bi }))
      .filter((x) => x.b.page === cap.page && x.b.top !== undefined && x.b.top > (cap.top ?? 0))
      .sort((a, b) => (a.b.top ?? 0) - (b.b.top ?? 0))[0]
    if (after) el = article.querySelector<HTMLElement>(`[data-bi="${after.bi}"]`)
  }
  if (!el?.parentNode) return false
  const fig = document.createElement('figure')
  fig.className = 'figure'
  const img = document.createElement('img')
  img.src = dataUrl
  img.style.maxWidth = Math.round(Math.min(100, Math.max(42, naturalRatio * 115))) + '%'
  fig.appendChild(img)
  tagVectorFigure(fig, mark)
  el.parentNode.insertBefore(fig, el)
  return true
}

function insertFigureAfterCaption(
  cap: ReflowBlock,
  dataUrl: string,
  naturalRatio = 1,
  mark?: VectorMark
): boolean {
  const article = $('#reflow-article')
  if (!blocks) return false
  const after = blocks
    .map((b, bi) => ({ b, bi }))
    .filter(
      (x) =>
        x.b.page === cap.page &&
        x.b.top !== undefined &&
        x.b.top > (cap.top ?? 0) + 2 &&
        x.b.kind !== 'image'
    )
    .sort((a, b) => (a.b.top ?? 0) - (b.b.top ?? 0))[0]
  if (!after) return false
  const el = article.querySelector<HTMLElement>(`[data-bi="${after.bi}"]`)
  if (!el?.parentNode) return false
  const fig = document.createElement('figure')
  fig.className = 'figure'
  const img = document.createElement('img')
  img.src = dataUrl
  img.style.maxWidth = Math.round(Math.min(100, Math.max(42, naturalRatio * 115))) + '%'
  fig.appendChild(img)
  tagVectorFigure(fig, mark)
  el.parentNode.insertBefore(fig, el)
  return true
}

function insertFigureBeforePageSep(
  pageNext: number,
  dataUrl: string,
  naturalRatio = 1,
  mark?: VectorMark
): void {
  const article = $('#reflow-article')
  const sep = article.querySelector<HTMLElement>(`.page-sep[data-page="${pageNext}"]`)
  if (!sep?.parentNode) return
  const fig = document.createElement('figure')
  fig.className = 'figure'
  const img = document.createElement('img')
  img.src = dataUrl
  img.style.maxWidth = Math.round(Math.min(100, Math.max(42, naturalRatio * 115))) + '%'
  fig.appendChild(img)
  tagVectorFigure(fig, mark)
  sep.parentNode.insertBefore(fig, sep)
}

async function attachVectorFigures(): Promise<void> {
  if (vectorAttachRunning) return
  if (!mupdfDocRef || !blocks || mode !== 'reflow') return
  vectorAttachRunning = true
  let inserted = 0
  // 正文字号与正文体型（长段落上的众数）：图区上界只认"字号在正文 0.9～1.6 倍之间、体型与
  // 正文相同的段落"和标题。图内的文字块要么是插图里排成段落的说明文字（提示词气泡、对话
  // 记录，字号只有正文的六七成，或换了字体），要么是扫描件 OCR 出来的乱码串（宽、汉字不少，
  // 字号却是正文的两倍以上）。OCR 文字层的字号逐行抖动（9.0/10.3/10.6 都是正文），
  // 所以下限留一成余量
  const fsHist = new Map<number, number>()
  const fkHist = new Map<string, number>()
  for (const b of blocks)
    if (b.kind === 'paragraph' && !b.role && countWords(b.text) >= 20) {
      if (b.firstFontSize) {
        const k = Math.round(b.firstFontSize * 2) / 2
        fsHist.set(k, (fsHist.get(k) ?? 0) + 1)
      }
      if (b.fontKind) fkHist.set(b.fontKind, (fkHist.get(b.fontKind) ?? 0) + 1)
    }
  const bodyFs = [...fsHist.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? 0
  const bodyFk = [...fkHist.entries()].sort((a, b) => b[1] - a[1])[0]?.[0]
  // 调试记录（自动化对比脚本读取 globalThis.__plVec 核对每张图的上界来源）
  const vecDbg: string[] = []
  ;(globalThis as { __plVec?: string[] }).__plVec = vecDbg
  vecDbg.push(`bodyFs=${bodyFs} bodyFk=${bodyFk ?? '-'}`)
  const fsBody = (b: ReflowBlock): boolean =>
    !bodyFs ||
    ((b.firstFontSize ?? bodyFs) >= bodyFs * 0.9 - 0.05 && (b.firstFontSize ?? bodyFs) <= bodyFs * 1.6)
  // 页面原始文本行（整篇缓存）：图注上方没有正文块时用它估图顶，并识别页眉、跨页段落的尾行
  if (rawLinesDoc !== mupdfDocRef) {
    rawLinesCache.clear()
    rawLinesDoc = mupdfDocRef
  }
  const numPages = doc?.numPages ?? 0
  const pageLines = (pageNo: number): RawLine[] => {
    const hit = rawLinesCache.get(pageNo)
    if (hit) return hit
    const out: RawLine[] = []
    try {
      const pg = mupdfDocRef!.loadPage(pageNo - 1) as unknown as {
        toStructuredText: () => { asJSON: () => string }
      }
      const st = JSON.parse(pg.toStructuredText().asJSON())
      for (const b of st.blocks ?? []) {
        for (const l of b.lines ?? []) {
          const text = String(l.text ?? '').replace(/\s+/g, ' ').trim()
          if (!text || !l.bbox) continue
          out.push({ x0: l.bbox.x, x1: l.bbox.x + l.bbox.w, y: l.bbox.y, h: l.bbox.h, text })
        }
      }
    } catch {
      /* 取不到就当这一页没有文字行 */
    }
    rawLinesCache.set(pageNo, out)
    return out
  }
  /** 页顶（80pt 内）各文本行出现在多少页上：刊名/短标题/作者行逐页重复，据此认页眉。
   *  长文档抽样（前 10 页 + 之后每隔几页），页眉逐页相同，抽样足够 */
  let topTextCount: Map<string, number> | null = null
  const topTexts = (): Map<string, number> => {
    if (topTextCount) return topTextCount
    const m = new Map<string, number>()
    const step = numPages > 40 ? Math.ceil((numPages - 10) / 30) : 1
    for (let q = 1; q <= numPages; q++) {
      if (q > 10 && (q - 10) % step !== 0) continue
      const seen = new Set<string>()
      for (const l of pageLines(q)) if (l.y < 80) seen.add(l.text)
      for (const t of seen) m.set(t, (m.get(t) ?? 0) + 1)
    }
    topTextCount = m
    return m
  }
  /** 页眉下沿：页顶的刊名/短标题/作者行在别的页顶也出现过（或完全在 56pt 以上）。
   *  图注上方整栏都是图内小字时，图区从这里起裁——再往上留白不碍事（裁图按非白像素
   *  修剪），但页眉那行字不能烤进图里 */
  const headerBottomOf = (pageNo: number): number => {
    const top = pageLines(pageNo).filter((l) => l.y < 80)
    if (top.length === 0) return 0
    const repeated = (l: RawLine): boolean => (topTexts().get(l.text) ?? 0) >= 2
    // 页眉是页面最上面一行文字；图顶的标签行即使逐页重复也不在页面第一行
    const firstY = Math.min(...pageLines(pageNo).map((l) => l.y))
    let head = top.filter(
      (l) =>
        l.y + l.h <= 56 ||
        (l.y <= firstY + 6 && repeated(l) && countWords(l.text) >= 2 && l.text.length >= 12)
    )
    if (head.length === 0) return 0
    const hy = head.map((l) => l.y)
    head = top.filter((l) => head.includes(l) || (/^\d{1,4}$/.test(l.text) && hy.some((y) => Math.abs(y - l.y) <= 8)))
    const hb = Math.max(...head.map((l) => l.y + l.h))
    const hy0 = Math.min(...head.map((l) => l.y))
    // 与页眉同一横带上还有别的文字：这一带是版心内容（图顶的标签行），不是页眉
    const mixed = pageLines(pageNo).some((l) => !head.includes(l) && l.y < hb - 2 && l.y + l.h > hy0)
    return mixed ? 0 : hb
  }
  /** 跨页段落留在 pageNo 页顶的尾行：块属于前面的页，不在本页的块里，但它是图前最后的正文
   *  （MDPI p14：段落被跨页合并后，按图注固定上探会把这 5 行正文烤进裁图）。
   *  只认标了跨页的段落块，且整行文字要在块尾——整页的对话记录图里 "Tool Response from …"
   *  这类套话逐页重复，只认行首十几个字会把上一页图里的块认成本页的正文 */
  const tailLineOnPage = (b: ReflowBlock, pageNo: number): RawLine | null => {
    if (b.cross !== 'page' || b.bottom === undefined || b.bottom < 60) return null
    const tail = b.text.replace(/\s+/g, ' ').slice(-400)
    return (
      pageLines(pageNo).find(
        (l) =>
          Math.abs(l.y + l.h - b.bottom!) <= 7 &&
          l.text.length >= 12 &&
          !(l.y < 80 && (topTexts().get(l.text) ?? 0) >= 2) &&
          tail.includes(l.text)
      ) ?? null
    )
  }
  for (let p = 1; p <= numPages; p++) {
    if (readingId === 0) break
    try {
      const mp = mupdfDocRef.loadPage(p - 1) as unknown as { getBounds: () => number[] }
      const bounds = mp.getBounds()
      const vpW = bounds[2] - bounds[0]
      const rawLines = (): RawLine[] => pageLines(p)
      const figureTopBoundary = (capTop: number, col = 0): number | null => {
        const lines = rawLines()
          .filter((l) => l.y >= capTop - 360 && l.y <= capTop - 2 && l.y >= 80)
          // 栏内的图：只看本栏的行
          .filter((l) => (col < 0 ? l.x1 <= gutter + 12 : col > 0 ? l.x0 >= gutter - 12 : true))
        if (lines.length === 0) return null
        // 双栏页上栏宽的正文行就是正文（通栏图上方两栏的末段、栏内图上方本栏的末段）
        const wide = twoCol ? vpW * 0.2 : vpW * 0.5
        const prose = lines.filter((l) => l.x1 - l.x0 >= wide && countWords(l.text) >= 6)
        if (prose.length > 0) {
          // 正文段落的最后一行之后：把紧跟其后的短尾行（"is domain invariant."）
          // 也算进正文，避免把段落尾巴裁进图里
          let bottom = Math.max(...prose.map((l) => l.y)) + 13
          for (let k = 0; k < 3; k++) {
            const tail = lines.find(
              (l) =>
                l.y >= bottom - 2 &&
                l.y <= bottom + 6 &&
                l.x1 - l.x0 < wide &&
                (col > 0 ? l.x0 < gutter + vpW * 0.15 : l.x0 < vpW * 0.35)
            )
            if (!tail) break
            bottom = tail.y + 13
          }
          return bottom + 4
        }
        // 无正文：取图注上方最高的非页眉行作为图顶
        let top = Number.POSITIVE_INFINITY
        for (const l of lines) {
          if (/^(sensors\s+\d{4}.*|.*\b\d+\s+of\s+\d+)$/i.test(l.text)) continue
          if (l.y < top) top = l.y
        }
        return Number.isFinite(top) ? top - 10 : null
      }
      const pageBlocks = blocks.filter((b) => b.page === p && b.top !== undefined)
      // 双栏页：图注在某一栏里时，上界/左右界只看同一栏。此前"正文块 ≥ 半页宽"的判据在
      // 双栏里永远不成立，上界退到"图注上方 360pt 内最高的行"——同栏的正文、邻栏的正文
      // 一起裁进图里，左右界也可能被邻栏的块撑到整页宽（扫描件没有位图兜底，整篇都这样）
      const mid = vpW / 2
      const bodyLines = rawLines().filter((l) => l.y > 60 && l.y < bounds[3] - bounds[1] - 50)
      const lHalf = bodyLines.filter((l) => (l.x0 + l.x1) / 2 < mid)
      const rHalf = bodyLines.filter((l) => (l.x0 + l.x1) / 2 > mid)
      const crossing = bodyLines.filter((l) => l.x0 < mid - 30 && l.x1 > mid + 30).length
      const twoCol =
        bodyLines.length >= 12 &&
        crossing <= bodyLines.length * 0.2 &&
        lHalf.length >= 4 &&
        rHalf.length >= 4
      // 栏缝：左栏行右缘的众数与右栏行左缘的众数的中点（两栏不等宽时栏缝不在页面中线上）
      const modeOf = (vals: number[]): number => {
        const hist = new Map<number, number>()
        for (const v of vals) {
          const k = Math.round(v / 3)
          hist.set(k, (hist.get(k) ?? 0) + 1)
        }
        const best = [...hist.entries()].sort((a, b) => b[1] - a[1])[0]
        return best && best[1] >= 3 ? best[0] * 3 : 0
      }
      const gl = twoCol
        ? modeOf(lHalf.map((l) => l.x1).filter((x) => x > mid - vpW * 0.12 && x <= mid + 10))
        : 0
      const gr = twoCol
        ? modeOf(rHalf.map((l) => l.x0).filter((x) => x < mid + vpW * 0.12 && x >= mid - 10))
        : 0
      const gutter = gl > 0 && gr > 0 && gr >= gl - 6 ? (gl + gr) / 2 : mid
      /** 块所在的栏：-1 左栏、1 右栏、0 通栏（或本页不是双栏） */
      const colOf = (b: ReflowBlock): number => {
        if (!twoCol) return 0
        if ((b.right ?? 0) <= gutter + 12) return -1
        if ((b.left ?? vpW) >= gutter - 12) return 1
        return 0
      }
      const regions: Array<{
        x0: number
        y0: number
        x1: number
        y1: number
        capBi: number
        cap: ReflowBlock
      }> = []
      for (const cap of pageBlocks) {
        if (!isFigureCaptionBlock(cap) || cap.top === undefined) continue
        const col = colOf(cap)
        // 同栏（或通栏）的块才与本图相干
        const side = (b: ReflowBlock): boolean => col === 0 || colOf(b) === 0 || colOf(b) === col
        const prev = pageBlocks
          .filter(
            (b) => b !== cap && b.top !== undefined && b.top < cap.top! - 2 && b.kind !== 'image' && side(b)
          )
          .sort((a, b) => (b.top ?? 0) - (a.top ?? 0))[0]
        const bodyLike = pageBlocks.filter(
          (b) =>
            (b.kind === 'paragraph' || b.kind === 'heading') &&
            (b.kind === 'heading' || (fsBody(b) && (!!b.role || !bodyFk || !b.fontKind || b.fontKind === bodyFk))) &&
            b.top !== undefined &&
            b.bottom !== undefined &&
            b.right !== undefined &&
            b.left !== undefined &&
            b.top < cap.top! - 2 &&
            side(b) &&
            // 汉字计词：中文正文整行没有空格，按空白切只有一两个"词"
            countWords(b.text) >= 6 &&
            b.right - b.left >= vpW * (twoCol ? 0.2 : 0.5)
        )
        const prevBody = bodyLike.sort((a, b) => (b.top ?? 0) - (a.top ?? 0))[0]
        // 上一张图/表的题名（MDPI p12：Figure 7 与 Figure 8 上下叠放）：它是本图区的上边界，
        // 但不属于图内标签，不能用 prev（可能是图内文字）。同号的子图题名（"Fig. 3(a) …"）
        // 是本图的一部分，不算
        const capNo = (t: string): string =>
          (/^\s*(?:fig(?:ure)?[.．]?|tab[a-z]{0,3}[.．]?|algorithm|图|表)\s*([A-Z]?\d{1,3}(?:\.\d+)?|[IVXLC]{1,6})/i.exec(t)?.[1] ?? '').toUpperCase()
        const capAbove = pageBlocks
          .filter(
            (b) =>
              b !== cap &&
              b.top !== undefined &&
              b.bottom !== undefined &&
              b.top < cap.top! - 2 &&
              side(b) &&
              isCaptionText(b.text) &&
              capNo(b.text) !== capNo(cap.text)
          )
          .sort((a, b) => (b.bottom ?? 0) - (a.bottom ?? 0))[0]
        const tableAbove = pageBlocks
          .filter(
            (b) =>
              b.kind === 'table' &&
              b.rect &&
              b.top !== undefined &&
              b.top < cap.top! &&
              cap.top! - b.rect.y1 < 420 &&
              (col === 0 ||
                (b.rect.x0 + b.rect.x1) / 2 < gutter === (col < 0) ||
                (b.rect.x0 < gutter - 12 && b.rect.x1 > gutter + 12))
          )
          .sort((a, b) => (b.rect?.y1 ?? 0) - (a.rect?.y1 ?? 0))[0]
        // 前言区的窄块（作者单位表、通信作者行）宽度不到半栏，进不了 bodyLike，但它们是图区
        // 上界：首页右半栏的插图上方就是它们
        const prevFront = pageBlocks
          .filter(
            (b) =>
              (b.role === 'authors' || b.role === 'affiliation' || b.role === 'abstract') &&
              b.bottom !== undefined &&
              b.top! < cap.top! - 2 &&
              side(b) &&
              fsBody(b)
          )
          .sort((a, b) => (b.bottom ?? 0) - (a.bottom ?? 0))[0]
        // 跨页段落留在本页顶部的尾行（块属于前面的页，不在 pageBlocks 里）
        let tailAbove: ReflowBlock | undefined
        for (const b of blocks) {
          if (
            b.page >= p ||
            b.page < p - 2 ||
            b.kind !== 'paragraph' ||
            b.bottom === undefined ||
            b.bottom <= 60 ||
            b.bottom >= cap.top! - 2
          )
            continue
          const tl = tailLineOnPage(b, p)
          if (!tl) continue
          const lc = tl.x1 <= gutter + 12 ? -1 : tl.x0 >= gutter - 12 ? 1 : 0
          if (twoCol && col !== 0 && lc !== 0 && lc !== col) continue
          if (!tailAbove || (b.bottom ?? 0) > (tailAbove.bottom ?? 0)) tailAbove = b
        }
        let y0: number
        let src: string
        if (prevBody || tableAbove || capAbove || prevFront || tailAbove) {
          y0 = Math.max(
            0,
            (prevBody?.bottom ?? 0) + 2,
            (tableAbove?.rect?.y1 ?? 0) + 2,
            (capAbove?.bottom ?? 0) + 4,
            (prevFront?.bottom ?? 0) + 2,
            (tailAbove?.bottom ?? 0) + 2
          )
          src = prevBody ? 'body' : tableAbove ? 'table' : capAbove ? 'cap' : prevFront ? 'front' : 'tail'
        } else {
          // 图注上方有没有正文字号的文字（含公式）：有——图内标签与正文同字号时只能退到
          // 原始行；没有——这一栏图注上方整栏都是图内小字（整页的对话记录图），图区从页眉
          // 下沿起裁
          const bodySizeAbove = pageBlocks.some(
            (b) =>
              b !== cap &&
              b.top! < cap.top! - 2 &&
              side(b) &&
              fsBody(b) &&
              (b.kind === 'formula' || ((b.kind === 'paragraph' || b.kind === 'heading') && b.role !== 'caption'))
          )
          if (!bodySizeAbove) {
            const hb = headerBottomOf(p)
            y0 = hb > 0 ? hb + 4 : 24
            src = 'top'
          } else {
            // 无正文/图注可依：正文尾行之后或图注上方最高非页眉行
            const boundary = figureTopBoundary(cap.top, col)
            y0 = Math.max(70, boundary !== null ? boundary : cap.top - 200)
            src = 'raw'
          }
        }
        const y1 = cap.top - 4
        vecDbg.push(
          `p${p} cap@${cap.top.toFixed(0)} col=${col} twoCol=${twoCol ? 1 : 0} gutter=${gutter.toFixed(0)} y0=${y0.toFixed(1)} src=${src}${y1 - y0 < 40 ? ' SKIP' : ''}`
        )
        if (y1 - y0 < 40) continue
        let left = Math.min(prev?.left ?? cap.left ?? 30, cap.left ?? 30)
        let right = Math.max(prev?.right ?? left + 300, cap.right ?? left + 300)
        // 栏内的图：左右界取本栏文字的实际范围（图注常比图窄得多）；
        // 双栏页上的通栏图：取整页文字的实际范围（居中的通栏图注比图窄得多）
        if (twoCol) {
          const cl = rawLines().filter(
            (l) => col === 0 || (col < 0 ? l.x1 <= gutter + 12 : l.x0 >= gutter - 12)
          )
          if (cl.length > 0) {
            left = Math.min(left, Math.min(...cl.map((l) => l.x0)))
            right = Math.max(right, Math.max(...cl.map((l) => l.x1)))
          }
        }
        // 图注宽度通常窄于图体（Fig.7 图注 284pt、图体 430pt）：左右各
        // 放宽图注宽度的 28%，让坐标轴/色标进入裁图；cropMupdfRegion 会
        // 再按非白像素修剪，不会把版心外的空白留下
        const capW = Math.max(80, right - left)
        const padX = twoCol ? 6 : Math.max(48, capW * 0.28)
        const rx0 = col > 0 ? Math.max(gutter - 6, left - padX) : Math.max(20, left - padX)
        const rx1 = col < 0 ? Math.min(gutter + 6, right + padX) : Math.min(vpW - 12, right + padX)
        regions.push({ x0: rx0, y0, x1: rx1, y1, capBi: blocks.indexOf(cap), cap })
      }
      if (regions.length > 0) removeTextBlocksInRegions(p, regions)
      for (const reg of regions) {
        const url = await cropMupdfRegion(p, reg)
        if (!url) continue
        const ratio = vpW > 0 ? (reg.x1 - reg.x0) / vpW : 1
        const cap = (reg as { cap?: ReflowBlock }).cap
        const mark = { page: p, y0: reg.y0, y1: reg.y1 }
        if (!cap || !insertFigureAtCaption(cap, url, ratio, mark)) insertFigure(p, reg.y0, url, ratio, mark)
        inserted++
      }
      // 图注在页顶、图在上一页底部的跨页浮动体（图已在本页图注上方裁到的，不算）
      if (p > 1) {
        const topCaps = (blocks ?? []).filter(
          (b) =>
            b.page === p &&
            b.top !== undefined &&
            b.top < 260 &&
            !regions.some((r) => r.cap === b) &&
            b.kind === 'paragraph' &&
            isFigureCaptionBlock(b)
        )
        if (topCaps.length > 0) {
          // 图注在页顶时，图常在注下方（caption-above-figure 版式）
          for (const cap of topCaps) {
            const next = (blocks ?? [])
              .filter(
                (b) =>
                  b.page === cap.page &&
                  b.top !== undefined &&
                  b.top > (cap.top ?? 0) + 6 &&
                  b.kind !== 'image'
              )
              .sort((a, b) => (a.top ?? 0) - (b.top ?? 0))[0]
            const y0 = (cap.bottom ?? (cap.top ?? 0) + 12) + 4
            const y1 = Math.min(next ? (next.top ?? y0 + 300) - 4 : y0 + 320, 760)
            if (y1 - y0 < 60) continue
            const left = Math.max(20, (cap.left ?? 30) - 4)
            const right = Math.min(vpW - 12, (cap.right ?? vpW - 30) + 4)
            const url = await cropMupdfRegion(p, { x0: left, y0, x1: right, y1 })
            if (!url) continue
            if (insertFigureAfterCaption(cap, url, vpW > 0 ? (right - left) / vpW : 1, { page: p, y0, y1 })) {
              inserted++
              topCaps.splice(topCaps.indexOf(cap), 1)
            }
          }
        }
        if (topCaps.length > 0) {
          const prevBlocks = (blocks ?? []).filter(
            (b) => b.page === p - 1 && b.bottom !== undefined && b.kind !== 'image' && b.kind !== 'table'
          )
          const prevPage = mupdfDocRef.loadPage(p - 2) as unknown as { getBounds: () => number[] }
          const pb = prevPage.getBounds()
          const pH = pb[3] - pb[1]
          const pW = pb[2] - pb[0]
          const bodyBottom = Math.max(...prevBlocks.map((b) => b.bottom!), 0)
          const y0 = bodyBottom + 2
          const y1 = pH - 12
          if (y1 - y0 >= 40) {
            for (const cap of topCaps) {
              const left = Math.max(20, (cap.left ?? 30) - 4)
              const right = Math.min(pW - 12, (cap.right ?? pW - 30) + 4)
              const url = await cropMupdfRegion(p - 1, { x0: left, y0, x1: right, y1 })
              if (!url) continue
              insertFigureBeforePageSep(p, url, pW > 0 ? (right - left) / pW : 1, { page: p - 1, y0, y1 })
              inserted++
            }
          }
        }
      }
    } catch {
      /* 单页失败跳过 */
    }
  }
  const chip = document.querySelector('#trans-status') as HTMLElement | null
  const text = document.querySelector('#trans-status-text') as HTMLElement | null
  if (inserted > 0 && chip && text) {
    text.textContent = `矢量图已补 ${inserted} 张`
    chip.classList.remove('done')
    chip.hidden = false
    window.setTimeout(() => {
      chip.classList.add('done')
      window.setTimeout(() => (chip.hidden = true), 450)
    }, 2500)
  }
  vectorAttachRunning = false
}

async function attachImages(): Promise<void> {
  if (!doc || mode !== 'reflow') return
  if (!(await probeRenderReady())) {
    showRenderDownTip()
    // pdf.js 渲染不可用不等于图表不可用：矢量图走 MuPDF 画布兜底
    void attachVectorFigures()
    return
  }
  let inserted = 0
  // 正文字号：长段落（≥20 词）上 firstFontSize 的众数。图内文字的字号只有正文的六七成，
  // 或是正文的两倍以上，据此把栏里的正文和整页的图内说明文字分开
  const fsHist = new Map<number, number>()
  for (const b of blocks ?? [])
    if (b.kind === 'paragraph' && !b.role && countWords(b.text) >= 20 && b.firstFontSize) {
      const k = Math.round(b.firstFontSize * 2) / 2
      fsHist.set(k, (fsHist.get(k) ?? 0) + 1)
    }
  const bodyFs = [...fsHist.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? 0
  const fsBody = (b: ReflowBlock): boolean =>
    !bodyFs || ((b.firstFontSize ?? bodyFs) >= bodyFs * 0.9 - 0.05 && (b.firstFontSize ?? bodyFs) <= bodyFs * 1.6)
  for (let p = 1; p <= doc.numPages; p++) {
    if (readingId === 0) return
    try {
      const page = await doc.getPage(p)
      const vp = page.getViewport({ scale: 1 })
      // 矢量图区域：图注上方的空白带（上一块底部 → 图注顶部）
      const pageBlocks = (blocks ?? []).filter((b) => b.page === p && b.top !== undefined)
      const regions: Array<{
        x0: number
        y0: number
        x1: number
        y1: number
        mask?: Array<{ x0: number; y0: number; x1: number; y1: number }>
      }> = []
      for (const cap of pageBlocks) {
        if (!isFigureCaptionBlock(cap)) continue
        if (cap.top === undefined) continue
        // 与图注横向重叠的块才跟这张图相干：图注在左栏时，页面上它上方最近的块常在右栏，
        // 按它取左右界会把图区撑到整页宽，随后右栏这一段正文被当图内文字删掉
        const capL = cap.left
        const capR = cap.right
        const sameSide = (b: { left?: number; right?: number }): boolean =>
          capL === undefined || capR === undefined || b.left === undefined || b.right === undefined
            ? true
            : b.right > capL - 12 && b.left < capR + 12
        const prev = pageBlocks
          .filter((b) => b !== cap && b.top !== undefined && b.top < cap.top! - 2 && b.kind !== 'image' && sameSide(b))
          .sort((a, b) => (b.top ?? 0) - (a.top ?? 0))[0]
        if (!prev || prev.kind === 'formula') continue
        // 多栏版面：图注上方有"正文字号、≥40 词、宽度不到页宽 45%"的段落——这只能是某一栏里的
        // 正文（图里的说明文字没有这么长，字号也和正文不同）。"半栏"在这种版面里只有四分之一页宽，
        // 按正文行宽 ≥ 页宽两成算（与矢量兜底同一口径）。此前双栏页上永远找不到"半页宽"的正文，
        // 图区上界退到"图注上方 380pt"，图上方整栏的正文被当图内文字删掉
        const colLayout = pageBlocks.some(
          (b) =>
            b.kind === 'paragraph' &&
            b.top !== undefined &&
            b.top < cap.top! - 2 &&
            sameSide(b) &&
            b.left !== undefined &&
            b.right !== undefined &&
            b.right - b.left < vp.width * 0.45 &&
            countWords(b.text) >= 40 &&
            fsBody(b)
        )
        const bodyHalf = colLayout ? vp.width * 0.2 : vp.width * 0.5
        // 图注上方找最后一段"正文"（≥6 词、宽度≥半栏）作为图区上界；
        // 图内标签通常词少/窄，不参与，避免把图本身裁掉。
        // 词数按汉字计（与矢量兜底同一口径）：中文正文整行没有空格，按空白切只有一两个"词"，
        // 整栏正文都不算正文，图区上界退到"图注上方 380pt"，图上方的正文被当图内文字删掉
        // （0e013cf8 第 5 页：图4 上方右栏的标题和三行正文）
        const bodyLike = pageBlocks.filter(
          (b) =>
            (b.kind === 'paragraph' || b.kind === 'heading') &&
            b.top !== undefined &&
            b.bottom !== undefined &&
            b.right !== undefined &&
            b.left !== undefined &&
            b.top < cap.top! - 2 &&
            sameSide(b) &&
            (!colLayout || b.kind === 'heading' || fsBody(b)) &&
            countWords(b.text) >= 6 &&
            b.right - b.left >= bodyHalf
        )
        const prevBody = bodyLike.sort((a, b) => (b.top ?? 0) - (a.top ?? 0))[0]
        // 图注上方若先有表格（Table 3 + Figure 9 这种），从表格底部开始裁，
        // 避免把整张表格并进图区（MDPI 第 13 页曾把 Table 3 和 Figure 9 裁成一张）
        const tableAbove = pageBlocks
          .filter(
            (b) =>
              b.kind === 'table' &&
              b.rect &&
              b.top !== undefined &&
              b.top < cap.top! &&
              cap.top! - b.rect.y1 < 420 &&
              (capL === undefined || capR === undefined || (b.rect.x1 > capL - 12 && b.rect.x0 < capR + 12))
          )
          .sort((a, b) => (b.rect?.y1 ?? 0) - (a.rect?.y1 ?? 0))[0]
        const baseY = prevBody?.bottom ?? 0
        const tableY = tableAbove?.rect?.y1 ?? 0
        const y0 = Math.max(0, Math.max(baseY, tableY) + 2, cap.top - 380)
        const y1 = cap.top - 4
        if (y1 - y0 < 40) continue
        const left = Math.min(prev?.left ?? cap.left ?? 30, cap.left ?? 30)
        const right = Math.max(prev?.right ?? left + 300, cap.right ?? cap.left ?? left + 300)
        const area = (right - left) * (y1 - y0)
        const covered = pageBlocks.some((b) => {
          if (b.kind !== 'table' || !b.rect) return false
          const ix = Math.max(0, Math.min(b.rect.x1, right) - Math.max(b.rect.x0, left))
          const iy = Math.max(0, Math.min(b.rect.y1, y1) - Math.max(b.rect.y0, y0))
          return area > 0 && ix * iy > area * 0.6
        })
        if (covered) continue
        // 只屏蔽正文块（≥6 词、宽行）；图内标签不屏蔽
        const mask = bodyLike
          .filter((b) => (b.top ?? 0) >= y0 - 2 && (b.top ?? 0) <= y1 + 2)
          .map((b) => ({ x0: b.left!, y0: b.top! - 1, x1: b.right!, y1: b.bottom! + 1 }))
        regions.push({ x0: left - 4, y0, x1: right + 4, y1, mask })
      }
      if (regions.length > 0) removeTextBlocksInRegions(p, regions)
      // 单页 12s 护栏：某页 pdf.js 算子列表卡死时不能让整本后续页都不补图
      const imgs = await Promise.race([
        cropPageImages(page, vp.width, vp.height, pdfjsLib.OPS, []),
        new Promise<Array<{ yTop: number; x0: number; x1: number; image?: string }>>((resolve) =>
          setTimeout(() => resolve([]), 12000)
        )
      ])
      for (const im of imgs) {
        if (im.image) {
          const ratio = vp.width > 0 ? (im.x1 - im.x0) / vp.width : 1
          // 与矢量兜底的区域裁图去重（两者针对同一张插图各出一张，曾一张图出现两次）：
          // ① 位图盖住区域裁图 ≥80% 的高度 → 区域裁图只是这张位图的局部，撤掉它；
          //  ② 位图有 ≥60% 落在区域裁图里，而区域裁图明显更大（图外还有矢量标注）
          //  → 区域裁图已包含位图，不再插入位图
          const ir = (im as { imgRect?: { x0: number; y0: number; x1: number; y1: number } }).imgRect
          let coveredByVector = false
          const articleEl = document.querySelector<HTMLElement>('#reflow-article')
          const vecs = [...(articleEl?.querySelectorAll<HTMLElement>('figure.figure[data-vec="1"]') ?? [])].filter(
            (vf) => vf.dataset['page'] === String(p)
          )
          for (const vf of vecs) {
            const y0 = Number(vf.dataset['y0'])
            const y1 = Number(vf.dataset['y1'])
            if (!ir || !(y1 > y0)) continue
            const iy = Math.max(0, Math.min(ir.y1, y1) - Math.max(ir.y0, y0))
            if (iy >= (y1 - y0) * 0.8) vf.remove()
            else if (iy >= (ir.y1 - ir.y0) * 0.6) coveredByVector = true
          }
          if (coveredByVector) continue
          insertFigure(p, im.yTop, im.image, ratio)
          inserted++
        }
      }
    } catch {
      /* 单页失败跳过 */
    }
  }
  // 提示用户图表已就位（复用右下角浮标）
  if (inserted > 0) {
    const chip = document.querySelector('#trans-status') as HTMLElement | null
    const text = document.querySelector('#trans-status-text') as HTMLElement | null
    if (chip && text) {
      text.textContent = `图表加载完成 ✓ ${inserted} 张`
      chip.classList.remove('done')
      chip.hidden = false
      window.setTimeout(() => {
        chip.classList.add('done')
        window.setTimeout(() => (chip.hidden = true), 450)
      }, 2000)
    }
  }
  // 图表就位后清理"图内文字"：论文插图（流程图/结构图）里的公式标签会被
  // 文本层当成 formula 块单独裁图，表现为插图上叠一排重复小图
  pruneFormulasInFigures()
}

/** 移除与插图区域重叠的公式块（图内标签，不是正文公式） */
function pruneFormulasInFigures(): void {
  const figs = [...document.querySelectorAll<HTMLElement>('#reflow-article figure.figure')]
  if (figs.length === 0) return
  const frects = figs.map((f) => f.getBoundingClientRect()).filter((r) => r.height > 8)
  let removed = 0
  document.querySelectorAll<HTMLElement>('#reflow-article .formula').forEach((el) => {
    const r = el.getBoundingClientRect()
    if (r.width < 2 || r.height < 2) return
    for (const fr of frects) {
      const vOverlap = Math.min(r.bottom, fr.bottom) - Math.max(r.top, fr.top)
      const hOverlap = Math.min(r.right, fr.right) - Math.max(r.left, fr.left)
      if (vOverlap > r.height * 0.6 && hOverlap > Math.min(r.width, fr.width) * 0.5) {
        el.remove()
        removed++
        break
      }
    }
  })

}

/** 表格块渲染：MuPDF 整块矩形裁图（含转曲矢量表格）
 * 对标 Scholaread no-reflow-table 原子块：不走 pdf.js render（其会话级死亡时表格全灭），
 * 与公式管线共用 MuPDF 3× 页面画布缓存（同页公式已渲染则零额外开销）。 */
async function attachTables(): Promise<void> {
  if (!blocks || mode !== 'reflow') return
  for (const b of blocks) {
    if (b.kind !== 'table' || !b.rect || readingId === 0) continue
    try {
      const target = document.querySelector(`figure.table[data-bi="${blocks.indexOf(b)}"]`)
      if (!target || target.querySelector('img')) continue
      const host = target.querySelector<HTMLElement>('.atomic') ?? target
      const canvas = await getPageCanvasMupdf(b.page, 3)
      if (!canvas) continue
      const scale = 3
      const pad = 1
      const x = Math.max(0, Math.floor((b.rect.x0 - pad) * scale))
      const y = Math.max(0, Math.floor((b.rect.y0 - pad) * scale))
      const w = Math.min(canvas.width - x, Math.ceil((b.rect.x1 - b.rect.x0 + pad * 2) * scale))
      const h = Math.min(canvas.height - y, Math.ceil((b.rect.y1 - b.rect.y0 + pad * 2) * scale))
      if (w < 20 || h < 20) continue
      // 整页横排的表（原文转 90° 排版）：裁图转正后再显示
      const rot = b.rotate === 90 || b.rotate === -90 ? b.rotate : 0
      const out = document.createElement('canvas')
      out.width = rot ? h : w
      out.height = rot ? w : h
      const octx = out.getContext('2d')
      if (!octx) continue
      octx.fillStyle = '#fff'
      octx.fillRect(0, 0, out.width, out.height)
      if (rot === 90) {
        octx.translate(out.width, 0)
        octx.rotate(Math.PI / 2)
      } else if (rot === -90) {
        octx.translate(0, out.height)
        octx.rotate(-Math.PI / 2)
      }
      octx.drawImage(canvas, x, y, w, h, 0, 0, w, h)
      const img = document.createElement('img')
      img.src = out.toDataURL('image/jpeg', 0.92)
      img.style.maxWidth = '100%'
      host.insertBefore(img, host.firstChild)
    } catch {
      /* 单表失败跳过 */
    }
  }
}

/* ── 公式原版面裁图渲染（对标 Scholaread no-reflow-formula 策略） ──
 * 逆向结论：其渲染层用 no-reflow-formula / no-reflow-image / no-reflow-table
 * 等原子块直接呈现原始 PDF 字形，不做文本重建；MathJax 仅用于 AI 回答。
 * 我们采用同一策略：按公式块 rect 从 MuPDF 页面裁图插入，保真度 100%。 */

const formulaPageCanvas = new Map<string, HTMLCanvasElement>()

async function getPageCanvasMupdf(pageNo: number, scale = 3): Promise<HTMLCanvasElement | null> {
  const key = `${pageNo}@${scale}`
  const hit = formulaPageCanvas.get(key)
  if (hit) return hit
  if (!mupdfDocRef) return null
  const m = await loadMupdf().catch(() => null)
  if (!m) return null
  try {
    const page = mupdfDocRef.loadPage(pageNo - 1)
    const pixmap = page.toPixmap(m.Matrix.scale(scale, scale), m.ColorSpace.DeviceRGB)
    const png: Uint8Array = pixmap.asPNG()
    const blob = new Blob([new Uint8Array(png)], { type: 'image/png' })
    const bmp = await createImageBitmap(blob)
    const cv = document.createElement('canvas')
    cv.width = bmp.width
    cv.height = bmp.height
    const cx = cv.getContext('2d')
    if (!cx) return null
    cx.drawImage(bmp, 0, 0)
    formulaPageCanvas.set(key, cv)
    return cv
  } catch {
    return null
  }
}

/** 像素级自适应裁边：在公式行带内扫描暗像素求真实左右边界
 *  （分数/根式/上下标远超行框宽度，固定 padding 必切内容） */
async function renderFormulasAsImages(): Promise<void> {
  const blocksNow = blocks
  if (!blocksNow || !mupdfDocRef) return
  const scale = 3
  for (let bi = 0; bi < blocksNow.length; bi++) {
    const b = blocksNow[bi]
    if (b.kind !== 'formula' || !b.rect) continue
    const el = document.querySelector<HTMLElement>(`.formula[data-bi="${bi}"]`)
    if (!el || el.dataset['imgDone'] === '1') continue
    const canvas = await getPageCanvasMupdf(b.page, scale)
    if (!canvas) continue
    const pageW = canvas.width / scale
    const bandY0 = Math.max(0, Math.floor(b.rect.y0 * scale))
    const bandY1 = Math.min(canvas.height, Math.ceil(b.rect.y1 * scale))
    const bandH = Math.max(1, bandY1 - bandY0)
    const bandW = canvas.width
    const tmp = document.createElement('canvas')
    tmp.width = bandW
    tmp.height = bandH
    const tctx = tmp.getContext('2d', { willReadFrequently: true })
    if (!tctx) continue
    tctx.fillStyle = '#fff'
    tctx.fillRect(0, 0, bandW, bandH)
    tctx.drawImage(canvas, 0, bandY0, bandW, bandH, 0, 0, bandW, bandH)
    const data = tctx.getImageData(0, 0, bandW, bandH).data
    // 横向扫描范围 = rect ±60pt，且不得跨过页面中线（双栏页另一栏的
    // 正文/算法体同 y 会被扫进来）。三者取交：既覆盖分式外溢，又不串栏
    // 公式 rect 已由碎片合并得出（覆盖分式外溢），扫描只需 ±20pt 余量。
    // 不能再按"栏中线"硬夹：宽公式会越过中线被切掉右半（实测 (1)(2)）
    const scanPad = 10
    const scanX0 = Math.max(0, Math.floor((b.rect.x0 - scanPad) * scale))
    const scanX1 = Math.min(bandW - 1, Math.ceil((b.rect.x1 + scanPad) * scale))
    let minX = Number.POSITIVE_INFINITY
    let maxX = -1
    for (let py = 0; py < bandH; py++) {
      const rowOff = py * bandW * 4
      for (let px = scanX0; px <= scanX1; px++) {
        const o = rowOff + px * 4
        if (data[o] < 200 || data[o + 1] < 200 || data[o + 2] < 200) {
          if (px < minX) minX = px
          if (px > maxX) maxX = px
        }
      }
    }
    if (!Number.isFinite(minX) || maxX < 0 || maxX <= minX) continue
    const pad = 6
    const cx0 = Math.max(0, minX - pad)
    const cx1 = Math.min(bandW, maxX + pad)
    const out = document.createElement('canvas')
    out.width = Math.max(1, cx1 - cx0)
    out.height = bandH
    const octx = out.getContext('2d')
    if (!octx) continue
    octx.fillStyle = '#fff'
    octx.fillRect(0, 0, out.width, out.height)
    octx.drawImage(canvas, cx0, bandY0, cx1 - cx0, bandH, 0, 0, out.width, out.height)
    const img = document.createElement('img')
    img.src = out.toDataURL('image/png')
    img.className = 'formula-img'
    img.alt = b.text.slice(0, 40)
    el.innerHTML = ''
    el.appendChild(img)
    el.classList.add('formula-fidelity')
    el.dataset['imgDone'] = '1'
  }
}

/* ── 整页视觉 LLM 解析：后台逐页 → 结构化块替换 ── */

let pageParseSeq = 0

async function renderPageToDataUrl(p: number): Promise<string | null> {
  if (!mupdfDocRef) return null
  const m = await loadMupdf().catch(() => null)
  if (!m) return null
  try {
    const page = mupdfDocRef.loadPage(p - 1)
    const pixmap = page.toPixmap(m.Matrix.scale(2, 2), m.ColorSpace.DeviceRGB)
    const png = pixmap.asPNG()
    let binary = ''
    for (let i = 0; i < png.length; i += 8192) {
      binary += String.fromCharCode(...png.subarray(i, i + 8192))
    }
    return 'data:image/png;base64,' + btoa(binary)
  } catch (err) {
    console.warn('[paperlite] MuPDF 页面渲染失败 p=' + p, err)
    return null
  }
}

/** 用 LaTeX 列表回填 formula 块（KaTeX 渲染，失败保留文本） */
function applyFormulaLatex(latexList: string[]): void {
  const blocksNow = blocks ?? []
  const fBlocks = blocksNow.filter((b) => b.kind === 'formula')
  const fEls = [...document.querySelectorAll('.formula')]
  let k = 0
  for (const fb of fBlocks) {
    const latex = latexList[k]
    k++
    if (!latex) continue
    fb.latex = latex
    fb.text = latex
    let html: string
    try {
      html = katex.renderToString(latex, { displayMode: true, throwOnError: true, strict: false })
    } catch {
      html = ''
    }
    const idx = blocksNow.indexOf(fb)
    const el = fEls.length === fBlocks.length ? fEls[idx] : null
    if (el && html) {
      el.innerHTML = html
      el.classList.add('katex-ok')
      el.setAttribute('title', `LaTeX: ${latex}`)
    }
  }
}

/** 后台逐页：整页图 → LLM 提取该页公式 LaTeX → 按 formula 块顺序回填 */
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
async function parseAllPages(): Promise<void> {
  const blocksNow = blocks
  if (!doc || !blocksNow) return
  const rid = readingId
  const pages = Array.from({ length: doc.numPages }, (_, k) => k + 1)
  const total = pages.length
  let done = 0
  const chipText = (): HTMLElement => document.querySelector('#trans-status-text') as HTMLElement
  const chip = (): HTMLElement => document.querySelector('#trans-status') as HTMLElement
  const showChip = (txt: string): void => {
    const c = chip()
    if (c && chipText()) {
      c.classList.remove('done')
      c.hidden = false
      chipText().textContent = txt
    }
  }
  const status = await window.paperlite.llmStatus()
  if (!status.hasKey) return

  const queue = [...pages]
  const attempts = new Map<number, number>()
  const worker = async (): Promise<void> => {
    while (queue.length > 0 && doc && readingId === rid) {
      const p = queue.shift()
      if (p === undefined) return
      try {
        const page = await doc.getPage(p)
        const vp = page.getViewport({ scale: 1 })
        // 该页的公式块（编号行的 zone 或独立公式块）
        const fBlocks = blocksNow.filter((b) => b.page === p && b.kind === 'formula')
        if (fBlocks.length === 0) continue
        // 页面渲染（MuPDF toPixmap，无 pdf.js worker 依赖）
        const dataUrl = mupdfModuleRef
          ? await renderPageToDataUrl(p)
          : await renderPageToDataUrl(p)
        if (!dataUrl) {
          attempts.set(p, (attempts.get(p) ?? 0) + 1)
          if ((attempts.get(p) ?? 0) < 3) queue.push(p)
          await sleep(6000)
          continue
        }
        const latexList = JSON.parse(await window.paperlite.pageParseParse(dataUrl)) as string[]
        if (!Array.isArray(latexList) || latexList.length === 0) continue
        // 配对策略：数量相等→按序直配（最可靠）；数量不等→变量重叠度匹配，
        // 相似度不足则跳过该块（避免错位渲染出错误公式）
        const assign: Array<string | null> = fBlocks.map(() => null)
        if (latexList.length === fBlocks.length) {
          latexList.forEach((lx, k) => (assign[k] = lx))
        } else {
          const varTokens = (txt: string): Set<string> =>
            new Set((txt.match(/[A-Za-z][A-Za-z0-9]{0,6}/g) ?? []).map((t) => t.toLowerCase()))
          const used = new Set<number>()
          fBlocks.forEach((b, bi) => {
            const bVars = varTokens(b.text)
            let best = -1
            let bestScore = 0
            latexList.forEach((lx, li) => {
              if (used.has(li)) return
              const lVars = varTokens(lx)
              let hit = 0
              for (const v of bVars) if (lVars.has(v)) hit++
              const score = bVars.size > 0 ? hit / bVars.size : 0
              if (score > bestScore) {
                bestScore = score
                best = li
              }
            })
            // 置信门槛：变量重叠 ≥40% 才采用
            if (best >= 0 && bestScore >= 0.4) {
              assign[bi] = latexList[best]
              used.add(best)
            }
          })
        }
        let n = 0
        for (const b of fBlocks) {
          const latex = assign[n]
          n++
          if (!latex) continue
          // 污染检测：LLM 把周边正文（≥3 个 4 字母英文词）写进 LaTeX → 跳过该条，
          // 保留块原有文本形式（宁朴素不错乱）
          if (isPollutedLatex(latex)) continue
          b.latex = latex
          b.text = latex
          let html: string
          try {
            html = katex.renderToString(latex, { displayMode: true, throwOnError: true, strict: false })
          } catch {
            continue
          }
          b.html = html
          const el = document.querySelector(`.formula[data-bi="${blocksNow.indexOf(b)}"]`)
          if (el) {
            el.innerHTML = html
            el.classList.add('katex-ok')
            el.setAttribute('title', `LaTeX: ${latex}`)
          }
        }
        done++
        showChip(`AI 公式识别 ${done}/${total} 页`)
      } catch (err) {
        console.warn('[paperlite] 页面公式识别失败（跳过）p=', err)
      }
    }
  }
  await Promise.all([worker(), worker()])
  if (doc && readingId === rid) {
    const c = chip()
    if (c && chipText()) {
      chipText().textContent = `AI 公式识别完成 ✓ ${total} 页`
      c.classList.remove('done')
      c.hidden = false
      window.setTimeout(() => {
        c.classList.add('done')
        window.setTimeout(() => (c.hidden = true), 500)
      }, 1800)
    }
  }
}


/* ── 公式 LaTeX 升级：裁源图 → LLM 视觉识别 → KaTeX 渲染 ── */

interface FRect {
  x0: number
  x1: number
  y0: number
  y1: number
}

const pageCanvasCache = new Map<number, HTMLCanvasElement>()
const FORMULA_SCALE = 2.5

async function cropFormula(pageNo: number, rect: FRect): Promise<string | null> {
  if (!doc) return null
  const page = await doc.getPage(pageNo)
  let canvas = pageCanvasCache.get(pageNo)
  if (!canvas) {
    const viewport = page.getViewport({ scale: FORMULA_SCALE })
    canvas = document.createElement('canvas')
    canvas.width = Math.floor(viewport.width)
    canvas.height = Math.floor(viewport.height)
    const c = canvas.getContext('2d')
    if (!c) return null
    await page.render({ canvasContext: c, viewport }).promise
    pageCanvasCache.set(pageNo, canvas)
  }
  const pad = 4
  const x = Math.max(0, (rect.x0 - pad) * FORMULA_SCALE)
  const y = Math.max(0, (rect.y0 - pad) * FORMULA_SCALE)
  const w = Math.min(canvas.width - x, (rect.x1 - rect.x0 + pad * 2) * FORMULA_SCALE)
  const h = Math.min(canvas.height - y, (rect.y1 - rect.y0 + pad * 2) * FORMULA_SCALE)
  if (w < 12 || h < 12 || w > 1600 || h > 800) return null
  const out = document.createElement('canvas')
  out.width = Math.floor(w)
  out.height = Math.floor(h)
  const octx = out.getContext('2d')
  if (!octx) return null
  octx.fillStyle = '#fff'
  octx.fillRect(0, 0, out.width, out.height)
  octx.drawImage(canvas, x, y, w, h, 0, 0, out.width, out.height)
  return out.toDataURL('image/jpeg', 0.92)
}

/** 相邻公式块（同页、垂直间距 < 20pt）合并为一个识别区域，避免孤儿上下标碎片被单独识别 */
async function upgradeFormulas(): Promise<void> {
  if (!blocks || !doc) return
  await probeRenderReady()
  try {
    const status = await window.paperlite.llmStatus()
    if (!status.hasKey) return
  } catch {
    return
  }

  const groups: Array<{ first: number; els: number[]; page: number; rect: FRect }> = []
  blocks.forEach((b, bi) => {
    if (b.kind !== 'formula' || !b.rect) return
    const r: FRect = b.rect
    const g = groups[groups.length - 1]
    if (g && g.page === b.page && r.y0 - g.rect.y1 < 20 && r.y0 >= g.rect.y0) {
      g.rect = {
        x0: Math.min(g.rect.x0, r.x0),
        x1: Math.max(g.rect.x1, r.x1),
        y0: Math.min(g.rect.y0, r.y0),
        y1: Math.max(g.rect.y1, r.y1)
      }
      g.els.push(bi)
    } else {
      groups.push({ first: bi, els: [bi], page: b.page, rect: { ...r } })
    }
  })

  const queue = [...groups]
  const worker = async (): Promise<void> => {
    for (;;) {
      const g = queue.shift()
      if (!g) return
      try {
        const dataUrl = await cropFormula(g.page, g.rect)
        if (!dataUrl) continue
        const latex = await window.paperlite.recognizeFormula(dataUrl)
        if (!latex || latex.length > 1500 || latex.includes('无法') || latex.includes('不是公式')) {
          continue
        }
        const el = document.querySelector<HTMLElement>(`.formula[data-bi="${g.first}"]`)
        if (!el) continue
        // 先试渲染，成功才替换；失败保留原有 sub/sup 文本形式（不显示红色源码）
        let html: string
        try {
          html = katex.renderToString(latex, { displayMode: true, throwOnError: true, strict: false })
        } catch {
          continue
        }
        el.innerHTML = html
        el.classList.add('katex-ok')
        el.setAttribute('title', `LaTeX: ${latex}`)
        for (const bi of g.els.slice(1)) {
          document.querySelector(`.formula[data-bi="${bi}"]`)?.setAttribute('style', 'display:none')
        }
      } catch (err) {
        console.warn('[paperlite] 公式识别失败（保留文本形式）', err)
      }
    }
  }
  await Promise.all([worker(), worker(), worker()])
}

/** 在指定段落后插入译文（按块下标定位），幂等 */
function insertTrans(bi: number, trans: string): void {
  const article = $('#reflow-article')
  const el = article.querySelector<HTMLParagraphElement>(`p[data-bi="${bi}"]`)
  if (!el || el.nextElementSibling?.classList.contains('trans')) return
  const t = document.createElement('p')
  t.className = 'trans'
  t.textContent = trans
  el.after(t)
}

/** 可翻译段落：阅读器实际显示的正文块。预翻译与阅读器必须用同一判据——
 *  译文缓存键是段落原文，两边的段落原文要逐字一致。 */
function isTranslatable(b: ReflowBlock): boolean {
  return b.kind === 'paragraph' && b.role !== 'ref-entry'
}

function paragraphIndexes(): Array<{ bi: number; text: string }> {
  if (!blocks) return []
  return blocks
    .map((b, bi) => ({ b, bi }))
    // 参考文献条目不译（对标 no_trans）：引用串翻译无意义且烧配额
    .filter((x) => isTranslatable(x.b))
    .map((x) => ({ bi: x.bi, text: x.b.text }))
}

/** 与 openReader 同一条提取管线（MuPDF 行分组 + 表格内文字抑制），返回
 *  可翻译段落原文。后台预翻译必须走这里：缓存键是段落原文，换一条提取
 *  管线（如 pdf.js 文本层）分段不同，预翻译的译文在阅读器里全对不上。 */
/** 只把一篇论文的排版块提取出来（不开阅读器）。合并重复文献时用来给高亮重新对位。
 *  和 openReader 里的提取走同一条管线，块序号、块的 html/text 都对得上 */
export async function extractBlocksForReading(id: number): Promise<ReflowBlock[] | null> {
  try {
    const res = await fetch(window.paperlite.pdfUrl(id))
    const buf = new Uint8Array(await res.arrayBuffer())
    const mupdfMod = await loadMupdf()
    const mupdfDoc = mupdfMod.Document.openDocument(buf, 'application/pdf')
    try {
      const pages: MupdfPageLike[] = []
      for (let p = 0; p < mupdfDoc.countPages(); p++) pages.push(mupdfDoc.loadPage(p) as unknown as MupdfPageLike)
      const out = await extractReflowBlocksMupdf(pages, { readingId: id })
      return out && out.length > 0 ? out : null
    } finally {
      try {
        mupdfDoc.destroy?.()
      } catch {
        /* 有的版本没有 destroy */
      }
    }
  } catch (err) {
    console.warn('[paperlite] 提取块失败（合并用）', err)
    return null
  }
}

export async function extractReaderParagraphs(id: number): Promise<string[]> {
  const res = await fetch(window.paperlite.pdfUrl(id))
  const buf = new Uint8Array(await res.arrayBuffer())
  const mupdfMod = await loadMupdf()
  const mupdfDoc = mupdfMod.Document.openDocument(buf, 'application/pdf')
  const pages: MupdfPageLike[] = []
  for (let p = 0; p < mupdfDoc.countPages(); p++) pages.push(mupdfDoc.loadPage(p))
  // 带上 readingId：扫描件的文字识别结果来自主进程的缓存，与阅读器里看到的文字一致
  const blks = await extractReflowBlocksMupdf(pages, { readingId: id })
  suppressBlocksInsideTables(blks)
  return blks.filter(isTranslatable).map((b) => b.text)
}

/** 打开文档后：从本地缓存恢复译文（无网络请求，秒显），缺的段落后台补翻 */
async function hydrateTranslations(): Promise<void> {
  await translateFlow(true)
}

/** 正在补翻的文献 id（0 = 空闲）：同一文献不重复发起 */
let translatingReadingId = 0
/** 进行中的补翻个数：>0 时翻译按钮禁用（切换文献后旧流程可能仍在收尾） */
let transFills = 0
/** 翻译流程序号：切换文献后，旧流程不再改写译文与按钮 */
let transFlowSeq = 0

/** AI 翻译：缓存优先，缺的走 LLM，结果写回缓存。
 *  译文齐全时按钮只负责显示/隐藏；有缺失时（打开文档自动触发，或点击
 *  按钮）一律先补翻。auto=true 为自动补全：失败只更新计数，不弹窗。 */
async function translateFlow(auto = false): Promise<void> {
  const article = $('#reflow-article')
  const btn = $('#translate-btn') as HTMLButtonElement
  if (!blocks || !doc) return
  const seq = ++transFlowSeq
  // 切换文献后旧流程作废：不再插入译文、不再改写按钮
  const alive = (): boolean => seq === transFlowSeq
  try {
    const paras = paragraphIndexes()
    if (paras.length === 0) return
    const lang = getSettings().lang
    const cached = await window.paperlite.translationsGet(paras.map((p) => p.text), lang)
    if (!alive()) return
    for (const p of paras) if (cached[p.text]) insertTrans(p.bi, cached[p.text])
    const missing = paras.filter((p) => !cached[p.text])
    // 一段译文都没有的文献不自动翻译（等用户点「译」，与原行为一致）；
    // 只有「译了一部分」才在打开时自动补全
    if (auto && missing.length === paras.length) return
    const hadTrans = article.classList.contains('has-trans')
    if (missing.length < paras.length) article.classList.add('has-trans')
    if (missing.length === 0) {
      // 译文齐全：自动恢复时显示，点击时切换显示/隐藏
      if (auto || !hadTrans) article.classList.add('show-trans')
      else article.classList.toggle('show-trans')
      btn.classList.toggle('toggle-on', article.classList.contains('show-trans'))
      btn.textContent = '已译'
      return
    }
    // 译文不全：先补翻缺失段。此前 has-trans 一置位就提前返回，缺失段
    // 永远补不上，按钮停在「译 N/M」
    article.classList.add('has-trans', 'show-trans')
    btn.classList.add('toggle-on')
    const doneCount = missing.length
    const label = (done: number): string => `译 ${paras.length - doneCount + done}/${paras.length}`
    btn.textContent = label(0)
    const status = await window.paperlite.llmStatus()
    if (!alive()) return
    if (!status.hasKey) {
      if (!auto) alert('部分段落无缓存译文，且未配置翻译 API Key（settings.json → llm.apiKey）。')
      return
    }
    if (translatingReadingId === readingId) return
    const runFor = readingId
    translatingReadingId = readingId
    transFills++
    btn.disabled = true
    // 主进程上报的 done/total 已含已有译文的段数（见 translateParagraphs 的 doneOffset）
    const unsub = window.paperlite.onTranslationProgress(({ done, total, kind }) => {
      if (kind === 'interactive' && alive()) btn.textContent = `翻译中 ${done}/${total}`
    })
    try {
      // 同文段落只请求一次；offset 取「总段数 − 去重后的缺失数」，进度分母才是总段数
      const texts = [...new Set(missing.map((p) => p.text))]
      const result = await window.paperlite.translateParagraphs(texts, lang, paras.length - texts.length)
      // 结果先入库：即使期间切换了文献，下次打开也直接命中缓存
      void window.paperlite.translationsPut(
        texts.map((text, i) => ({ text, trans: result[i] ?? '' })).filter((x) => x.trans),
        lang
      )
      if (!alive()) return
      const trans = new Map(texts.map((text, i) => [text, result[i] ?? '']))
      for (const p of missing) {
        const t = trans.get(p.text)
        if (t) insertTrans(p.bi, t)
      }
      // 有批次失败时保留真实计数，再点一次按钮只补剩下的
      const failed = missing.filter((p) => !trans.get(p.text)).length
      btn.textContent = failed === 0 ? '已译' : label(doneCount - failed)
      btn.title = failed === 0 ? TRANS_BTN_TITLE : '有段落没译成（翻译接口报错），点击重试补全'
    } catch (err) {
      console.error('[paperlite] 翻译失败', err)
      if (!auto) alert('翻译失败：' + String(err))
      if (alive()) btn.textContent = label(0)
    } finally {
      unsub()
      transFills--
      if (translatingReadingId === runFor) translatingReadingId = 0
      btn.disabled = transFills > 0
    }
  } catch (err) {
    // 缓存不可用不影响阅读
    console.warn('[paperlite] 译文缓存读取失败', err)
  }
}

function syncPageFromScroll(): void {
  const wrap = $('#reflow-wrap')
  const seps = wrap.querySelectorAll<HTMLElement>('.page-sep')
  let current = 1
  for (const s of seps) {
    if (s.offsetTop <= wrap.scrollTop + 140) current = Number(s.dataset['page'])
  }
  if (current !== pageNum) {
    pageNum = current
    ;($('#page-input') as HTMLInputElement).value = String(pageNum)
    clearTimeout(saveTimer)
    saveTimer = window.setTimeout(() => {
      void window.paperlite.saveProgress(readingId, pageNum, doc?.numPages ?? null)
    }, 600)
  }
}

/* ── 原版模式 ─────────────────────────────── */

/* ── 原版模式：连续滚动（懒渲染） ── */

let pdfScrollBuilt = false
let pdfObserver: IntersectionObserver | null = null

function pdfScale(): number {
  if (!doc) return 1.25
  return fitWidth ? (Math.max(200, $('#page-wrap').clientWidth - 48) / 612) * zoom : 1.25 * zoom
}

/** 构建/重建纵向页列（占位高度先行，进入视口再渲染画布） */
async function buildPdfScroll(): Promise<void> {
  if (!doc) return
  const wrap = $('#page-wrap')
  const scroll = $('#pdf-scroll')
  pdfObserver?.disconnect()
  scroll.innerHTML = ''
  const scale = pdfScale()
  const vp1 = (await doc.getPage(1)).getViewport({ scale: 1 })
  for (let p = 1; p <= doc.numPages; p++) {
    const div = document.createElement('div')
    div.className = 'pdf-page'
    div.dataset['page'] = String(p)
    div.style.height = `${Math.floor(vp1.height * scale)}px`
    div.style.width = `${Math.floor(vp1.width * scale)}px`
    div.innerHTML = '<div class="pdf-ph">…</div>'
    scroll.appendChild(div)
  }
  pdfObserver = new IntersectionObserver(
    (entries) => {
      for (const en of entries) {
        if (en.isIntersecting) void renderPdfPage(Number((en.target as HTMLElement).dataset['page']))
      }
    },
    { root: wrap, rootMargin: '700px 0px' }
  )
  scroll.querySelectorAll('.pdf-page').forEach((el) => pdfObserver?.observe(el))
  pdfScrollBuilt = true
}

/** 渲染单页画布（带超时护栏；成功后替换占位） */
async function renderPdfPage(p: number): Promise<void> {
  if (!doc) return
  const div = $(`#pdf-scroll .pdf-page[data-page="${p}"]`)
  if (!div || div.dataset['rendered'] === '1') return
  const scale = pdfScale()
  if (div.dataset['zoom'] === String(scale.toFixed(3))) return
  div.dataset['zoom'] = scale.toFixed(3)
  try {
    const page = await doc.getPage(p)
    const viewport = page.getViewport({ scale })
    const canvas = document.createElement('canvas')
    const dpr = window.devicePixelRatio || 1
    canvas.width = Math.floor(viewport.width * dpr)
    canvas.height = Math.floor(viewport.height * dpr)
    canvas.style.width = `${Math.floor(viewport.width)}px`
    canvas.style.height = `${Math.floor(viewport.height)}px`
    const cx = canvas.getContext('2d')
    if (!cx) return
    await Promise.race([
      page.render({ canvasContext: cx, viewport, transform: dpr !== 1 ? [dpr, 0, 0, dpr, 0, 0] : undefined }).promise,
      new Promise((_, reject) => setTimeout(() => reject(new Error('pdf-render-timeout')), 10000))
    ])
    if (div.dataset['zoom'] !== scale.toFixed(3)) return // 缩放已变，丢弃
    div.innerHTML = ''
    div.appendChild(canvas)
    div.dataset['rendered'] = '1'
  } catch {
    div.dataset['rendered'] = ''
    div.innerHTML = '<div class="pdf-ph">渲染未就绪</div>'
  }
}

/** 滚动位置 → 当前页码（同步 UI 与进度） */
let scrollSyncTimer: number | undefined
function syncPageFromPdfScroll(): void {
  const wrap = $('#page-wrap')
  const pages = [...wrap.querySelectorAll<HTMLElement>('.pdf-page')]
  let current = 1
  for (const el of pages) {
    if (el.offsetTop <= wrap.scrollTop + 120) current = Number(el.dataset['page'])
  }
  if (current !== pageNum && doc) {
    pageNum = Math.min(current, doc.numPages)
    ;($('#page-input') as HTMLInputElement).value = String(pageNum)
    clearTimeout(scrollSyncTimer)
    scrollSyncTimer = window.setTimeout(() => {
      void window.paperlite.saveProgress(readingId, pageNum, doc?.numPages ?? null)
    }, 600)
  }
}

/* ── 通用导航 ─────────────────────────────── */

function goTo(n: number): void {
  if (!doc) return
  const target = clamp(n, 1, doc.numPages)
  pageNum = target
  if (mode === 'reflow') {
    const sep = $(`#reflow-article .page-sep[data-page="${target}"]`)
    sep?.scrollIntoView({ block: 'start' })
    ;($('#page-input') as HTMLInputElement).value = String(target)
  } else {
    const el = $(`#pdf-scroll .pdf-page[data-page="${target}"]`)
    el?.scrollIntoView({ block: 'start' })
    ;($('#page-input') as HTMLInputElement).value = String(target)
  }
}

/* ── 文内搜索：块级命中 + 跳转 ── */

let searchHits: HTMLElement[] = []
let searchIdx = 0
let searchTimer: number | undefined

function clearSearchMarks(): void {
  document.querySelectorAll('.search-hit,.search-current').forEach((el) => {
    el.classList.remove('search-hit', 'search-current')
  })
}

function doSearch(): void {
  clearSearchMarks()
  searchHits = []
  searchIdx = 0
  const q = ($('#search-input') as HTMLInputElement).value.trim().toLowerCase()
  const count = $('#search-count')
  if (q.length < 1) {
    count.textContent = '0/0'
    return
  }
  const article = $('#reflow-article')
  article.querySelectorAll('p[data-bi], h1, h2, h3, h4, .formula').forEach((el) => {
    const t = (el.textContent ?? '').toLowerCase()
    if (t.includes(q)) {
      el.classList.add('search-hit')
      searchHits.push(el as HTMLElement)
    }
  })
  count.textContent = searchHits.length > 0 ? `1/${searchHits.length}` : '无结果'
  if (searchHits.length > 0) jumpSearch(0)
}

function jumpSearch(idx: number): void {
  if (searchHits.length === 0) return
  searchIdx = (idx + searchHits.length) % searchHits.length
  clearSearchMarks()
  searchHits.forEach((el) => el.classList.add('search-hit'))
  const cur = searchHits[searchIdx]
  cur.classList.add('search-current')
  cur.scrollIntoView({ block: 'center' })
  ;($('#search-count') as HTMLElement).textContent = `${searchIdx + 1}/${searchHits.length}`
}

function initSearchEvents(): void {
  $('#search-btn').addEventListener('click', () => {
    const bar = $('#search-bar')
    bar.hidden = !bar.hidden
    $('#search-btn').classList.toggle('toggle-on', !bar.hidden)
    if (!bar.hidden) ($('#search-input') as HTMLInputElement).focus()
    else clearSearchMarks()
  })
  $('#search-input').addEventListener('input', () => {
    clearTimeout(searchTimer)
    searchTimer = window.setTimeout(doSearch, 300)
  })
  $('#search-input').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') jumpSearch(searchIdx + 1)
    if (e.key === 'Escape') $('#search-close').click()
  })
  $('#search-next').addEventListener('click', () => jumpSearch(searchIdx + 1))
  $('#search-prev').addEventListener('click', () => jumpSearch(searchIdx - 1))
  $('#search-close').addEventListener('click', () => {
    $('#search-bar').hidden = true
    $('#search-btn').classList.remove('toggle-on')
    clearSearchMarks()
  })
}

export function initReaderEvents(refreshShelf: () => void): void {
  initSearchEvents()
  initHighlightEvents(() => readingId)
  initCitationEvents()
  initNotesPanel()
  initMediaTools()
  initRefsPanel({
    getReadingId: () => readingId,
    getBlocks: () => blocks,
    openReading: (id) => void openReader(id)
  })
  $('#export-annot')?.addEventListener('click', () => void exportAnnotated())
  // 阅读时长：每分钟结算一次（存 localStorage + 记进数据库的阅读统计）；窗口看不见的时候不计时
  window.setInterval(() => {
    if (sessionStart > 0 && !document.hidden) flushReadTime(true)
  }, 60_000)
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      // 切走/最小化：把这一段结算掉，暂停计时
      if (sessionStart > 0) flushReadTime()
    } else if (readingId > 0 && sessionStart === 0 && !$('#reader').hidden) {
      sessionStart = Date.now()
    }
  })
  $('#back-btn').addEventListener('click', () => {
    closeReader()
    refreshShelf()
  })
  $('#prev-btn').addEventListener('click', () => goTo(pageNum - 1))
  $('#next-btn').addEventListener('click', () => goTo(pageNum + 1))
  $('#page-input').addEventListener('change', (e) => {
    goTo(Number((e.target as HTMLInputElement).value))
  })

  $('#reflow-btn').addEventListener('click', () => {
    if (!blocks) return
    mode = 'reflow'
    applyMode()
    goTo(pageNum)
  })
  $('#original-btn').addEventListener('click', () => {
    mode = 'original'
    applyMode()
    if (!pdfScrollBuilt) void buildPdfScroll().then(() => goTo(pageNum))
  })
  $('#font-dec').addEventListener('click', () => {
    const size = clamp(getSettings().size - 1, 13, 28)
    updateSettings({ size })
    reflowFont = size
  })
  $('#font-inc').addEventListener('click', () => {
    const size = clamp(getSettings().size + 1, 13, 28)
    updateSettings({ size })
    reflowFont = size
  })
  $('#translate-btn').addEventListener('click', () => void translateFlow())
  $('#width-btn').addEventListener('click', () => {
    widthIdx = (widthIdx + 1) % WIDTHS.length
    applyWidth()
  })
  $('#info-btn').addEventListener('click', () => {
    const pop = $('#info-pop')
    pop.hidden = !pop.hidden
    if (!pop.hidden) {
      renderInfoPop()
      const btn = $('#info-btn')
      btn.classList.add('toggle-on')
      window.setTimeout(() => btn.classList.remove('toggle-on'), 400)
    }
  })
  $('#info-close').addEventListener('click', () => {
    $('#info-pop').hidden = true
  })
  $('#copy-bibtex').addEventListener('click', () => void copyText(bibtex(), 'BibTeX 已复制'))
  $('#copy-endnote').addEventListener('click', () => void copyText(endnote(), 'EndNote 条目已复制'))
  // GB/T 7714 用的是书架上查到的出版信息（卷、期、页码），在主进程里排好再写进剪贴板
  $('#copy-gbt').addEventListener('click', async () => {
    if (!currentInfo) return
    const text = await window.paperlite.citeCopy([currentInfo.id], 'gbt7714')
    showChip(text ? 'GB/T 7714 格式的参考文献已复制' : '这篇还没有出版信息，没有可复制的')
  })
  $('#toc-btn').addEventListener('click', () => {
    const p = $('#toc-panel')
    p.hidden = !p.hidden
    $('#toc-btn').classList.toggle('toggle-on', !p.hidden)
  })
  $('#toc-list').addEventListener('click', (e) => {
    const btn = (e.target as HTMLElement).closest<HTMLElement>('.toc-item')
    if (!btn) return
    const entry = toc[Number(btn.dataset['i'])]
    if (!entry) return
    if (entry.bi !== undefined && mode === 'reflow') {
      $(`#reflow-article [data-bi="${entry.bi}"]`)?.scrollIntoView({ block: 'start' })
    } else if (entry.page > 0) {
      goTo(entry.page)
    }
    $('#toc-panel').hidden = true
    $('#toc-btn').classList.remove('toggle-on')
  })

  $('#zoom-in-btn').addEventListener('click', () => {
    zoom = clamp(zoom * 1.2, 0.3, 5)
    void buildPdfScroll().then(() => goTo(pageNum))
  })
  $('#zoom-out-btn').addEventListener('click', () => {
    zoom = clamp(zoom / 1.2, 0.3, 5)
    void buildPdfScroll().then(() => goTo(pageNum))
  })
  $('#fit-btn').addEventListener('click', (e) => {
    fitWidth = !fitWidth
    zoom = 1
    ;(e.currentTarget as HTMLElement).classList.toggle('toggle-on', fitWidth)
    void buildPdfScroll().then(() => goTo(pageNum))
  })
  $('#page-wrap').addEventListener('scroll', () => {
    if (mode === 'original') syncPageFromPdfScroll()
  })
  $('#page-wrap').addEventListener(
    'wheel',
    (e) => {
      if (!doc || mode !== 'original' || !e.ctrlKey) return
      e.preventDefault()
      zoom = clamp(zoom * (e.deltaY < 0 ? 1.1 : 0.9), 0.3, 5)
      void buildPdfScroll().then(() => goTo(pageNum))
    },
    { passive: false }
  )
  $('#reflow-wrap').addEventListener('scroll', () => {
    clearTimeout(scrollTimer)
    scrollTimer = window.setTimeout(syncPageFromScroll, 250)
  })
  window.addEventListener('keydown', (e) => {
    if ($('#reader').hidden) return
    // 在输入框、下拉框里或在讨论面板里敲方向键、翻页键，是冲着那里去的，不翻页
    // （按钮不算：点过工具栏上的按钮后焦点留在按钮上，这时按方向键还是要翻页）
    if (e.target instanceof Element && e.target.closest('input, textarea, select, #chat-panel, #popover')) return
    if (e.key === 'ArrowLeft' || e.key === 'PageUp') goTo(pageNum - 1)
    if (e.key === 'ArrowRight' || e.key === 'PageDown') goTo(pageNum + 1)
  })
  initChatPanel()
}
