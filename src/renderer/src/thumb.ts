/** 首页缩略图：240px 宽，缺了就现生成一张 */
import * as pdfjsLib from 'pdfjs-dist'

const pending = new Set<number>()

/** 生成后立刻换上新图；失败时保持占位 */
export async function generateThumb(id: number): Promise<void> {
  if (pending.has(id)) return
  pending.add(id)
  try {
    const task = pdfjsLib.getDocument({
      url: window.paperlite.pdfUrl(id),
      cMapUrl: 'assets/cmaps/',
      cMapPacked: true,
      standardFontDataUrl: 'assets/standard_fonts/',
      isOffscreenCanvasSupported: false,
      disableFontFace: true
    })
    const d = await task.promise
    const page = await d.getPage(1)
    const base = page.getViewport({ scale: 1 })
    const viewport = page.getViewport({ scale: 240 / base.width })
    const canvas = document.createElement('canvas')
    canvas.width = Math.floor(viewport.width)
    canvas.height = Math.floor(viewport.height)
    const ctx = canvas.getContext('2d')
    if (ctx) {
      await page.render({ canvasContext: ctx, viewport }).promise
      await window.paperlite.saveThumb(id, canvas.toDataURL('image/png'))
    }
    await task.destroy()
    for (const img of document.querySelectorAll<HTMLImageElement>(`img[data-thumb="${id}"]`)) {
      img.hidden = false
      img.src = `${window.paperlite.thumbUrl(id)}?t=${Date.now()}`
      img.parentElement?.querySelector('.thumb-fallback')?.setAttribute('hidden', '')
    }
  } catch (err) {
    console.error('[paperlite] 缩略图生成失败 id=' + id, err)
  } finally {
    pending.delete(id)
  }
}
