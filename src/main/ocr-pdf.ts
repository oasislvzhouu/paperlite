/**
 * 扫描件 PDF 的页面级判断与渲染（MuPDF），不依赖 Electron。
 * OCR worker 与离线脚本共用：哪些页要整页识别、这些页按什么分辨率渲染成位图。
 */

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyRec = Record<string, any>

/** 真正的动态导入：CJS 产物里 Vite 会把 import() 改写成 require()，而 mupdf 是带顶层
 *  await 的 ESM，只能 import() */
const dynamicImport = new Function('spec', 'return import(spec)') as (spec: string) => Promise<AnyRec>

let mupdfMod: AnyRec | null = null

export async function loadMupdfModule(): Promise<AnyRec> {
  if (mupdfMod) return mupdfMod
  const mod = await dynamicImport('mupdf')
  const loaded: AnyRec = mod.mupdf ?? mod.default ?? mod
  mupdfMod = loaded
  return loaded
}

export async function openPdf(m: AnyRec, bytes: Uint8Array): Promise<AnyRec> {
  return m.Document.openDocument(bytes, 'application/pdf')
}

export interface PageScanInfo {
  /** 一张图盖住了 ≥85% 的页面 */
  scanned: boolean
  /** 页上有文字，且 ≥80% 是隐形的（渲染模式不可见，或填充透明度为 0） */
  invisibleText: boolean
  /** 页上一段文字都没有 */
  noText: boolean
  /** 渲染成位图时每 pt 用几个像素：取盖住页面的那张图自带的分辨率 */
  scale: number
}

/**
 * 看一页的构成。正常的矢量 PDF 文字都可见、也不会被一张整页图盖住；
 * "扫描页"只看图是不是盖住了页面，文字隐不隐形另外记
 */
export function inspectPage(m: AnyRec, doc: AnyRec, zeroBasedPage: number): PageScanInfo {
  const page = doc.loadPage(zeroBasedPage)
  try {
    const b: number[] = page.getBounds()
    const area = Math.max(1, (b[2] - b[0]) * (b[3] - b[1]))
    let textRuns = 0
    let transparent = 0
    let bestCover = 0
    let bestScale = 0
    const dev = new m.Device({
      fillText: (_t: unknown, _ctm: unknown, _cs: unknown, _color: unknown, alpha: number) => {
        textRuns++
        if (alpha === 0) transparent++
      },
      ignoreText: () => {
        textRuns++
        transparent++
      },
      fillImage: (img: AnyRec, ctm: number[]) => {
        const w = img.getWidth()
        const h = img.getHeight()
        // 图像像素坐标 → 页面坐标：四个角变换后取包围盒
        const xs = [ctm[4], ctm[0] * w + ctm[4], ctm[2] * h + ctm[4], ctm[0] * w + ctm[2] * h + ctm[4]]
        const ys = [ctm[5], ctm[1] * w + ctm[5], ctm[3] * h + ctm[5], ctm[1] * w + ctm[3] * h + ctm[5]]
        const x0 = Math.min(...xs)
        const x1 = Math.max(...xs)
        const y0 = Math.min(...ys)
        const y1 = Math.max(...ys)
        const iw = Math.max(0, Math.min(b[2], x1) - Math.max(b[0], x0))
        const ih = Math.max(0, Math.min(b[3], y1) - Math.max(b[1], y0))
        const cover = (iw * ih) / area
        if (cover > bestCover && x1 > x0) {
          bestCover = cover
          bestScale = w / (x1 - x0)
        }
      },
    })
    page.run(dev, m.Matrix.identity)
    dev.close?.()
    const scanned = bestCover >= 0.85
    return {
      scanned,
      invisibleText: scanned && textRuns >= 1 && transparent >= textRuns * 0.8,
      noText: scanned && textRuns === 0,
      // 300dpi 的扫描件是 4.17；下限 2（约 144dpi，再低认不准），上限 5（内存与耗时）
      scale: Math.min(5, Math.max(2, bestScale || 300 / 72)),
    }
  } finally {
    page.destroy?.()
  }
}

/**
 * 整份 PDF 要不要识别、识别哪几页。整份里 ≥60% 的页是扫描页才算扫描件：矢量 PDF 里
 * 偶尔有一页整页是插图（没有文字、或图上盖着隐形字），不能因此就去认那一页的图内标签。
 * 算扫描件的，扫描页里文字隐形或没有文字的页都要识别。返回与 infos 同序的布尔值
 */
export function decideOcrPages(infos: PageScanInfo[]): boolean[] {
  const scannedN = infos.filter((i) => i.scanned).length
  const isScanDoc = infos.length > 0 && scannedN >= infos.length * 0.6
  return infos.map((i) => isScanDoc && i.scanned && (i.invisibleText || i.noText))
}

/** 把一页渲染成 RGB 位图（调用方用完调 destroy 释放 WASM 内存） */
export function renderPage(
  m: AnyRec,
  doc: AnyRec,
  zeroBasedPage: number,
  scale: number
): {
  data: ArrayLike<number>
  width: number
  height: number
  stride: number
  channels: number
  destroy: () => void
} {
  const page = doc.loadPage(zeroBasedPage)
  const pix = page.toPixmap(m.Matrix.scale(scale, scale), m.ColorSpace.DeviceRGB, false, true)
  page.destroy?.()
  return {
    data: pix.getPixels(),
    width: pix.getWidth(),
    height: pix.getHeight(),
    stride: pix.getStride(),
    channels: pix.getNumberOfComponents(),
    destroy: () => pix.destroy?.(),
  }
}
