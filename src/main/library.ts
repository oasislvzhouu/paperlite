/** 导入 PDF、分类管理的 IPC */
import { BrowserWindow, ipcMain } from 'electron'
import { createHash } from 'node:crypto'
import { copyFile, readFile, stat } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { getDb, libraryDir } from './db'
import { addCategory, deleteCategory, listCategories, setReadingCategories, updateCategory } from './shelf'
import { afterImport } from './meta'
import type { Category, ImportResult, ReadingMeta } from '../shared/types'

const isPdf = (name: string): boolean => /\.pdf$/i.test(name)

/** 把这些 PDF 拷进书架（按 SHA-256 去重）。选文件对话框和拖进窗口都走这里 */
export async function importPdfFiles(paths: string[]): Promise<ImportResult> {
  const imported: ReadingMeta[] = []
  const duplicates: string[] = []
  const invalid: string[] = []
  for (const src of paths) {
    if (typeof src !== 'string' || !isPdf(src)) {
      invalid.push(basename(String(src)))
      continue
    }
    try {
      const buf = await readFile(src)
      const sha = createHash('sha256').update(buf).digest('hex')
      const dup = getDb().prepare('SELECT id FROM readings WHERE sha256 = ?').get(sha) as { id: number } | undefined
      if (dup) {
        duplicates.push(basename(src))
        continue
      }
      const dest = join(libraryDir(), `${sha}.pdf`)
      await copyFile(src, dest)
      const info = await stat(dest)
      const title = basename(src).replace(/\.pdf$/i, '')
      const now = new Date().toISOString()
      const res = getDb()
        .prepare(
          `INSERT INTO readings (title, file_path, original_name, size_bytes, sha256, added_at)
           VALUES (?, ?, ?, ?, ?, ?)`
        )
        .run(title, dest, basename(src), info.size, sha, now)
      imported.push({
        id: Number(res.lastInsertRowid),
        title,
        file_path: dest,
        original_name: basename(src),
        page_count: null,
        size_bytes: info.size,
        sha256: sha,
        added_at: now,
        last_opened_at: null,
        last_page: 1
      })
    } catch (err) {
      console.warn(`[paperlite-main] 导入失败 ${src}：`, err)
      invalid.push(basename(src))
    }
  }
  if (imported.length > 0) afterImport(imported.map((r) => r.id))
  if (imported.length > 0 || duplicates.length > 0 || invalid.length > 0) libraryChanged()
  return { imported, duplicates, invalid }
}

/** 书架上的论文有增减（导入、移出）时通知各个窗口刷新 */
export const libraryChanged = (): void => {
  for (const w of BrowserWindow.getAllWindows()) if (!w.isDestroyed()) w.webContents.send('library:changed')
}

/** 分类有增删改时通知各个窗口刷新分类栏和卡片上的标签 */
const categoriesChanged = (): void => {
  for (const w of BrowserWindow.getAllWindows()) if (!w.isDestroyed()) w.webContents.send('category:changed')
}

export function registerLibraryIpc(): void {
  ipcMain.handle('library:importPaths', (_e, paths: string[]): Promise<ImportResult> => importPdfFiles(paths))

  ipcMain.handle('category:list', (): Category[] => listCategories())
  ipcMain.handle('category:add', (_e, name: string): { category: Category | null; error?: string } => {
    try {
      const category = addCategory(name)
      categoriesChanged()
      return { category }
    } catch (err) {
      return { category: null, error: err instanceof Error ? err.message : String(err) }
    }
  })
  ipcMain.handle('category:update', (_e, id: number, patch: { name?: string; color?: string }) => {
    try {
      const category = updateCategory(id, patch)
      if (category) categoriesChanged()
      return { category, error: undefined }
    } catch (err) {
      return { category: null, error: err instanceof Error ? err.message : String(err) }
    }
  })
  ipcMain.handle('category:delete', (_e, id: number): boolean => {
    deleteCategory(id)
    categoriesChanged()
    return true
  })
  ipcMain.handle('category:setForReading', (_e, readingId: number, ids: number[]): number[] => {
    setReadingCategories(readingId, ids)
    categoriesChanged()
    return ids
  })
}
