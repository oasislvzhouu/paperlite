/** 从 PDF 里取查元数据要用的线索：DOI 和首页标题。只依赖 MuPDF，不依赖 Electron，方便单独测试 */
import { readFileSync } from 'node:fs'
import { loadMupdfModule, openPdf } from './ocr-pdf.ts'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyRec = Record<string, any>

export interface PdfHints {
  /** 文件里嵌的 XMP 元数据中的 DOI */
  xmpDois: string[]
  /** 首页正文里出现的 DOI */
  textDois: string[]
  /** 首页最大的那几行字（多半是标题） */
  title: string | null
  /** 头两页的正文，写简介用 */
  firstPage: string
}

interface StextLine {
  bbox?: { x?: number; y?: number; w?: number; h?: number } | null
  wmode?: number
  x?: number
  y?: number
  text?: string
  font?: { size?: number }
}

const DOI_SRC = '10\\.\\d{4,9}/[^\\s"\'<>\\]}]+'
const DOI_ANY = new RegExp(DOI_SRC, 'i')
const DOI_ALL = new RegExp(DOI_SRC, 'gi')
const cleanDoi = (s: string): string => s.replace(/[.,;:)\]]+$/, '').toLowerCase()

/** XMP 元数据里的 DOI：出版商基本都会写 */
const xmpDois = (raw: string): string[] => {
  const out: string[] = []
  const head = raw.slice(0, 3_000_000)
  const patterns = [
    /<(?:[\w-]+:)?doi[^>]*>\s*(10\.\d{4,9}\/[^\s<"]+)/gi,
    /(?:[\w-]+:)?doi\s*=\s*["'](10\.\d{4,9}\/[^\s"'<>]+)/gi
  ]
  for (const re of patterns) for (const m of head.matchAll(re)) out.push(cleanDoi(m[1] ?? ''))
  return [...new Set(out.filter(Boolean))]
}

/** 首页上不像标题的行：期刊名、稿号、版权、联系信息之类 */
const isNoise = (t: string): boolean =>
  t.length < 4 ||
  /^(doi|https?:|www\.|e-?mail|received|accepted|published|available online|downloaded|copyright|©|all rights reserved)/i.test(t) ||
  /(journal|transactions|proceedings|conference|preprint|arxiv|ieee|elsevier|springer|wiley|research (article|paper)|original (paper|article)|review article|manuscript|corresponding author|vol\.?\s*\d|^\d+\s*$)/i.test(
    t
  ) ||
  // 栏目名："· RESEARCH PAPER ·"、"Original Article" 这类
  /^[\s·|•*-]*(research|original|review|short communication|letter)( paper| article|s)?[\s·|•*-]*$/i.test(t) ||
  // 一行字里只有标点和一两个词（页眉的卷期、栏目）
  (t.replace(/[\s·|•*=\-]/g, '').length < 8 && !/[\u3400-\u9fff]/.test(t)) ||
  /@|\.(com|edu|org|cn)\b/.test(t)

const lineList = (page: AnyRec): StextLine[] => {
  try {
    const j = JSON.parse(page.toStructuredText('preserve-whitespace').asJSON()) as { blocks?: Array<{ lines?: StextLine[] }> }
    return (j.blocks ?? []).flatMap((b) => b.lines ?? []).filter((l) => l.wmode === 0 || l.wmode === undefined)
  } catch {
    return []
  }
}

/** 首页最大的字当标题：把同一字号、上下相邻的几行拼起来 */
const pickTitle = (lines: StextLine[], pageW: number, pageH: number): string | null => {
  const rows = lines
    .map((l) => ({
      text: (l.text ?? '').replace(/\s+/g, ' ').trim(),
      x: typeof l.x === 'number' ? l.x : (l.bbox?.x ?? 0),
      y: typeof l.y === 'number' ? l.y : (l.bbox?.y ?? 0),
      size: l.font?.size ?? 0
    }))
    .filter((r) => r.text && r.size > 0 && r.y < pageH * 0.45 && !isNoise(r.text) && !DOI_ANY.test(r.text))
    .sort((a, b) => a.y - b.y)
  if (rows.length === 0) return null
  const sizes = [...new Set(rows.map((r) => Math.round(r.size)))].sort((a, b) => b - a)
  for (const s of sizes.slice(0, 3)) {
    let cands = rows.filter((r) => Math.round(r.size) === s)
    const first = cands[0]
    const second = cands[1]
    // Elsevier 的页眉：期刊名和标题同字号，居中排在最上面，隔了好几行小字才是标题 → 头一行不是标题。
    // 标题左对齐时一眼能分清；标题也居中时，靠位置分（期刊名在页面上方 16% 以内，标题在 20% 以下）
    const header =
      !!first && !!second && second.y - first.y > s * 2.5 && first.x > pageW * 0.2 &&
      (second.x < pageW * 0.12 || (first.y < pageH * 0.16 && second.y > pageH * 0.2))
    if (header) cands = cands.slice(1)
    const start = cands[0]
    if (!start) continue
    const joined: string[] = []
    let prev = start
    for (const r of cands) {
      // 与上一行隔得太远，或者并排（双栏），就不是同一个标题了
      if (joined.length > 0 && (r.y - prev.y > s * 1.9 || r.y <= prev.y)) break
      joined.push(r.text)
      prev = r
    }
    const t = joined.join(' ')
    if (t.length >= 12 && t.length <= 400) return t
  }
  return null
}

export async function readPdfHints(file: string, maxPages = 2): Promise<PdfHints> {
  const bytes = new Uint8Array(readFileSync(file))
  const m = await loadMupdfModule()
  const doc = await openPdf(m, bytes)
  const page = doc.loadPage(0)
  const text = String(page.toStructuredText('preserve-whitespace').asText())
  const [x0, y0, x1, y1] = page.getBounds() as number[]
  const pageW = Math.abs(x1 - x0) || 595
  const pageH = Math.abs(y1 - y0) || 800
  const inXmp = xmpDois(Buffer.from(bytes).toString('latin1'))
  const inText = [...new Set([...text.matchAll(DOI_ALL)].map((mm) => cleanDoi(mm[0])))].filter((d) => !inXmp.includes(d))
  let more = ''
  if (maxPages > 1) {
    try {
      more = String(doc.loadPage(1).toStructuredText('preserve-whitespace').asText())
    } catch {
      more = ''
    }
  }
  try {
    doc.destroy()
  } catch {
    /* 有的版本没有 destroy */
  }
  return {
    xmpDois: inXmp,
    textDois: inText,
    title: pickTitle(lineList(page), pageW, pageH),
    firstPage: `${text}\n${more}`.replace(/[ \t]+/g, ' ').replace(/\n{2,}/g, '\n').trim()
  }
}
