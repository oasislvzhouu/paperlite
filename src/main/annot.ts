/** 把书架上的高亮写回 PDF：按每条高亮的文字在原页面上搜出四边形（MuPDF 的 search），做成高亮批注，
 *  连同笔记写进去，另存成一份新 PDF（不动书架里那份原文件）。
 *
 *  高亮是按"块的序号 + 块内偏移"存的，块序号对哪一页由阅读器传进来（blocksMeta）。*/
import { app, dialog, ipcMain } from 'electron'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { getDb, resolveReadingById } from './db'
import { loadMupdfModule, openPdf } from './ocr-pdf'
import type { AnnotBlockMeta, AnnotExportResult } from '../shared/types'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyRec = Record<string, any>

/** 高亮颜色 → PDF 批注颜色（RGB 0–1） */
const COLORS: Record<string, [number, number, number]> = {
  yellow: [1, 0.83, 0],
  green: [0.37, 0.7, 0.21],
  blue: [0.18, 0.66, 0.9],
  pink: [0.9, 0.43, 0.93],
  purple: [0.6, 0.4, 0.9],
  red: [0.9, 0.25, 0.25]
}

interface HlRow {
  id: number
  block_index: number
  text: string
  color: string
  note: string
  created_at: string
}

const safeName = (s: string): string => s.replace(/[\\/:*?"<>|\r\n]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80) || '论文'

/** 在页面上找这段高亮文字的四边形。整段找不到（空格/连字符差异之类）就退而找开头一截 */
function findQuads(page: AnyRec, text: string): number[][] {
  const clean = text.replace(/\s+/g, ' ').trim()
  if (!clean) return []
  const words = clean.split(' ')
  const candidates = [clean]
  if (words.length > 5) candidates.push(words.slice(0, 5).join(' '))
  if (clean.length > 48) candidates.push(clean.slice(0, 48))
  if (words.length > 3) candidates.push(words.slice(0, 3).join(' '))
  for (const cand of candidates) {
    try {
      const hits = page.search(cand, {}) as number[][][]
      if (hits && hits.length > 0 && hits[0] && hits[0].length > 0) return hits[0]
    } catch {
      /* 试下一个 */
    }
  }
  return []
}

export async function exportAnnotatedPdf(
  readingId: number,
  blocksMeta: AnnotBlockMeta[],
  targetPath?: string
): Promise<AnnotExportResult> {
  const row = resolveReadingById(readingId)
  if (!row) return { ok: false, written: 0, skipped: 0, error: '这篇论文不在书架上' }
  const list = getDb()
    .prepare('SELECT id, block_index, text, color, note, created_at FROM highlights WHERE reading_id = ? ORDER BY block_index, start_offset')
    .all(readingId) as HlRow[]
  if (list.length === 0) return { ok: false, written: 0, skipped: 0, error: '这篇还没有高亮和笔记，不用导出' }

  const name = `${safeName(row.title)}（带高亮）.pdf`
  let outPath = join(app.getPath('downloads'), name)
  if (targetPath && targetPath.trim()) {
    // 调用方直接指定了保存位置（不走对话框）
    outPath = targetPath
  } else {
    try {
      const picked = await dialog.showSaveDialog({
        title: '导出带高亮的 PDF',
        defaultPath: outPath,
        filters: [{ name: 'PDF', extensions: ['pdf'] }]
      })
      if (picked.canceled || !picked.filePath) return { ok: true, canceled: true, written: 0, skipped: 0 }
      outPath = picked.filePath
    } catch (err) {
      return { ok: false, written: 0, skipped: 0, error: String(err) }
    }
  }

  let m: AnyRec
  let doc: AnyRec
  try {
    const bytes = new Uint8Array(readFileSync(row.file_path))
    m = await loadMupdfModule()
    doc = await openPdf(m, bytes)
  } catch (err) {
    return { ok: false, written: 0, skipped: 0, error: `打不开这份 PDF：${String(err).slice(0, 120)}` }
  }

  let written = 0
  let skipped = 0
  try {
    const pageCount: number = doc.countPages()
    const pages = new Map<number, AnyRec>()
    const getPage = (p: number): AnyRec | null => {
      if (p < 1 || p > pageCount) return null
      const existing = pages.get(p)
      if (existing) return existing
      const loaded: AnyRec = doc.loadPage(p - 1)
      pages.set(p, loaded)
      return loaded
    }
    for (const hl of list) {
      const bm = blocksMeta[hl.block_index]
      const tryPages: number[] = []
      if (bm && Number.isFinite(bm.page)) {
        tryPages.push(bm.page)
        // 跨页合并的段落：高亮可能落在下一页
        if (bm.cross === 'page') tryPages.push(bm.page + 1)
      }
      if (tryPages.length === 0) {
        skipped++
        continue
      }
      let done = false
      for (const p of tryPages) {
        const page = getPage(p)
        if (!page) continue
        const quads = findQuads(page, hl.text)
        if (quads.length === 0) continue
        const ann = page.createAnnotation('Highlight') as AnyRec
        for (const q of quads) ann.addQuadPoint(q)
        const rgb = COLORS[hl.color] ?? COLORS['yellow']!
        try {
          ann.setColor(rgb)
        } catch {
          /* 颜色设不上不影响批注 */
        }
        ann.setOpacity(0.55)
        ann.setAuthor('PaperLite')
        ann.setSubject('PaperLite 高亮')
        if (hl.note && hl.note.trim()) ann.setContents(hl.note.trim())
        try {
          const d = new Date(hl.created_at)
          if (!Number.isNaN(d.getTime())) ann.setCreationDate(d)
        } catch {
          /* 日期设不上没关系 */
        }
        ann.update()
        done = true
        break
      }
      if (done) written++
      else skipped++
    }
    const saved = doc.saveToBuffer({})
    writeFileSync(outPath, saved.asUint8Array())
  } catch (err) {
    return { ok: false, written, skipped, error: `写文件失败：${String(err).slice(0, 160)}` }
  } finally {
    try {
      doc.destroy()
    } catch {
      /* 有的版本没有 destroy */
    }
  }
  return { ok: true, written, skipped, path: outPath }
}

export function registerAnnotIpc(): void {
  ipcMain.handle(
    'annot:export',
    (_e, readingId: number, blocksMeta: AnnotBlockMeta[], targetPath?: string): Promise<AnnotExportResult> =>
      exportAnnotatedPdf(readingId, Array.isArray(blocksMeta) ? blocksMeta : [], targetPath)
  )
}
