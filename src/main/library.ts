/** 导入 PDF、回收站、分类管理的 IPC */
import { BrowserWindow, app, ipcMain } from 'electron'
import { createHash } from 'node:crypto'
import { copyFile, mkdir, readFile, rename, stat, unlink } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { getDb, isTrashed, libraryDir, resolveReadingById, thumbPath } from './db'
import {
  addCategory,
  addReadingCategories,
  addReadingTags,
  deleteCategory,
  deleteReadingExtras,
  deleteTag,
  listCategories,
  listTags,
  listTrash,
  removeReadingTag,
  renameTag,
  saveMetaEdit,
  setReadingCategories,
  updateCategory
} from './shelf'
import { afterImport } from './meta'
import { queueIndex } from './fulltext'
import type { Category, ImportResult, MetaEdit, PaperMeta, ReadingMeta, TagCount } from '../shared/types'

const isPdf = (name: string): boolean => /\.pdf$/i.test(name)

export interface ImportOptions {
  /** 用它当书架上的标题（不给就用文件名） */
  title?: string
  /** 加入书架的时间（ISO）；不给就是现在。从别处导入时保留原来的添加日期 */
  addedAt?: string
  /** 不排队联网查元数据（调用方自己写元数据时用） */
  noLookup?: boolean
  /** 导入后不广播「书架变了」。批量导入时由调用方最后广播一次 */
  quiet?: boolean
}

/** 导入一个 PDF 的结果：reading 是它在书架上的那一条，created 表示是不是这次新建的 */
export interface ImportOne {
  reading: ReadingMeta
  created: boolean
  /** 文件原本在回收站里，这次恢复了 */
  restored: boolean
}

/** 导入一个 PDF：算 SHA-256，已在书架上的不重复拷贝；在回收站里的恢复回来 */
export async function importOnePdf(src: string, opts: ImportOptions = {}): Promise<ImportOne> {
  const buf = await readFile(src)
  const sha = createHash('sha256').update(buf).digest('hex')
  const db = getDb()
  const dup = db.prepare('SELECT * FROM readings WHERE sha256 = ?').get(sha) as ReadingMeta | undefined
  if (dup) {
    if (isTrashed(dup)) {
      db.prepare('UPDATE readings SET deleted_at = NULL WHERE id = ?').run(dup.id)
      return { reading: { ...dup, deleted_at: null }, created: false, restored: true }
    }
    return { reading: dup, created: false, restored: false }
  }
  const dest = join(libraryDir(), `${sha}.pdf`)
  await copyFile(src, dest)
  const info = await stat(dest)
  const title = opts.title?.trim() || basename(src).replace(/\.pdf$/i, '')
  const now = opts.addedAt ?? new Date().toISOString()
  const res = db
    .prepare(
      `INSERT INTO readings (title, file_path, original_name, size_bytes, sha256, added_at)
       VALUES (?, ?, ?, ?, ?, ?)`
    )
    .run(title, dest, basename(src), info.size, sha, now)
  return {
    reading: {
      id: Number(res.lastInsertRowid),
      title,
      file_path: dest,
      original_name: basename(src),
      page_count: null,
      size_bytes: info.size,
      sha256: sha,
      added_at: now,
      last_opened_at: null,
      last_page: 1,
      warmed_at: null,
      deleted_at: null
    },
    created: true,
    restored: false
  }
}

/** 把这些 PDF 拷进书架（按 SHA-256 去重）。选文件对话框和拖进窗口都走这里 */
export async function importPdfFiles(paths: string[], opts: ImportOptions = {}): Promise<ImportResult> {
  const imported: ReadingMeta[] = []
  const duplicates: string[] = []
  const restored: ReadingMeta[] = []
  const invalid: string[] = []
  for (const src of paths) {
    if (typeof src !== 'string' || !isPdf(src)) {
      invalid.push(basename(String(src)))
      continue
    }
    try {
      const r = await importOnePdf(src, opts)
      if (r.created) imported.push(r.reading)
      else if (r.restored) restored.push(r.reading)
      else duplicates.push(basename(src))
    } catch (err) {
      console.warn(`[paperlite-main] 导入失败 ${src}：`, err)
      invalid.push(basename(src))
    }
  }
  if (imported.length > 0 && !opts.noLookup) afterImport(imported.map((r) => r.id))
  if (imported.length > 0) queueIndex(imported.map((r) => r.id))
  const changed = imported.length > 0 || restored.length > 0
  if (!opts.quiet && (changed || duplicates.length > 0 || invalid.length > 0)) libraryChanged()
  return { imported, duplicates, invalid, restored }
}

/** 书架上的论文有增减（导入、移出）时通知各个窗口刷新 */
export const libraryChanged = (): void => {
  for (const w of BrowserWindow.getAllWindows()) if (!w.isDestroyed()) w.webContents.send('library:changed')
}

/* ── 回收站 ── */

/** 移出书架的论文在回收站里保留多少天，过了就清除 */
export const TRASH_DAYS = 30

/** 移出书架：进回收站。文件、笔记、讨论都原样留着，只是不再出现在书架上 */
export function trashReading(id: number): boolean {
  const res = getDb()
    .prepare('UPDATE readings SET deleted_at = ? WHERE id = ? AND deleted_at IS NULL')
    .run(new Date().toISOString(), id)
  if (res.changes === 0) return false
  libraryChanged()
  return true
}

/** 从回收站放回书架 */
export function restoreReading(id: number): boolean {
  const res = getDb().prepare('UPDATE readings SET deleted_at = NULL WHERE id = ?').run(id)
  if (res.changes === 0) return false
  libraryChanged()
  return true
}

/** 彻底删掉一篇（回收站里的，或者清空回收站时）。挂着的数据删掉；
 *  文件不直接删，挪进 userData/trash 留一份，万一还要呢 */
export async function purgeReading(id: number, notify = true): Promise<boolean> {
  const row = resolveReadingById(id)
  if (!row) return false
  const db = getDb()
  db.prepare('DELETE FROM readings WHERE id = ?').run(id)
  deleteReadingExtras(id)
  // 只有当没有其他条目共用同一份物理文件（sha 相同）时才处理文件
  const shared = db.prepare('SELECT COUNT(*) AS c FROM readings WHERE sha256 = ?').get(row.sha256) as { c: number }
  if (shared.c === 0) {
    const trashDir = join(app.getPath('userData'), 'trash')
    const dest = join(trashDir, `${row.sha256.slice(0, 16)}-${id}.pdf`)
    await mkdir(trashDir, { recursive: true }).catch(() => {})
    try {
      await rename(row.file_path, dest)
    } catch {
      // 同一条目删过又导回来、再删：回收目录里已经有同名的一份。挪走旧的再挪
      await unlink(dest).catch(() => {})
      // 还是挪不动（比如被别的程序占着）就留在库里，不删
      await rename(row.file_path, dest).catch(() => {})
    }
  }
  await unlink(thumbPath(id)).catch(() => {})
  if (notify) libraryChanged()
  return true
}

/** 清空回收站，返回删掉的篇数 */
export async function emptyTrash(): Promise<number> {
  const rows = getDb().prepare('SELECT id FROM readings WHERE deleted_at IS NOT NULL').all() as Array<{ id: number }>
  let n = 0
  for (const r of rows) if (await purgeReading(r.id, false)) n++
  if (n > 0) libraryChanged()
  return n
}

/** 启动时调用：回收站里放满 TRASH_DAYS 天的清除掉 */
export async function purgeExpiredTrash(): Promise<number> {
  const cutoff = new Date(Date.now() - TRASH_DAYS * 86_400_000).toISOString()
  const rows = getDb()
    .prepare('SELECT id FROM readings WHERE deleted_at IS NOT NULL AND deleted_at < ?')
    .all(cutoff) as Array<{ id: number }>
  let n = 0
  for (const r of rows) if (await purgeReading(r.id, false)) n++
  if (n > 0) {
    console.log(`[paperlite-main] 回收站：清除了 ${n} 篇放满 ${TRASH_DAYS} 天的论文`)
    libraryChanged()
  }
  return n
}

/** 分类有增删改时通知各个窗口刷新分类栏和卡片上的标签 */
const categoriesChanged = (): void => {
  for (const w of BrowserWindow.getAllWindows()) if (!w.isDestroyed()) w.webContents.send('category:changed')
}

export function registerLibraryIpc(): void {
  ipcMain.handle('library:importPaths', (_e, paths: string[]): Promise<ImportResult> => importPdfFiles(paths))

  ipcMain.handle('library:listTrash', (): ReadingMeta[] => listTrash())

  // 移出书架 = 进回收站
  ipcMain.handle('library:delete', (_e, id: number): boolean => trashReading(id))
  ipcMain.handle('library:deleteMany', (_e, ids: number[]): number => {
    let n = 0
    for (const id of ids) if (trashReading(id)) n++
    return n
  })
  ipcMain.handle('library:restore', (_e, id: number): boolean => restoreReading(id))
  ipcMain.handle('library:purge', (_e, id: number): Promise<boolean> => purgeReading(id))
  ipcMain.handle('library:emptyTrash', (): Promise<number> => emptyTrash())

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
  // 给几篇论文加进一个分类（多选时用）
  ipcMain.handle('category:addToReadings', (_e, readingIds: number[], ids: number[]): boolean => {
    for (const r of readingIds) addReadingCategories(r, ids)
    categoriesChanged()
    return true
  })

  /* ── 标签 ── */
  ipcMain.handle('tag:list', (): TagCount[] => listTags())
  ipcMain.handle('tag:add', (_e, readingId: number, tag: string): number => {
    const n = addReadingTags(readingId, [{ tag, kind: 0 }])
    categoriesChanged()
    return n
  })
  ipcMain.handle('tag:remove', (_e, readingId: number, tag: string): number => {
    const n = removeReadingTag(readingId, tag)
    categoriesChanged()
    return n
  })
  // 多选时给几篇一起打一个标签，返回新加上的次数
  ipcMain.handle('tag:addToReadings', (_e, readingIds: number[], tag: string): number => {
    let n = 0
    for (const r of readingIds) n += addReadingTags(r, [{ tag, kind: 0 }])
    categoriesChanged()
    return n
  })
  ipcMain.handle('tag:rename', (_e, oldName: string, newName: string): { ok: boolean; count?: number; error?: string } => {
    try {
      const count = renameTag(oldName, newName)
      categoriesChanged()
      return { ok: true, count }
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) }
    }
  })
  ipcMain.handle('tag:delete', (_e, name: string): number => {
    const n = deleteTag(name)
    categoriesChanged()
    return n
  })

  /* ── 手动编辑论文信息 ── */
  ipcMain.handle('meta:saveEdit', (_e, readingId: number, edits: MetaEdit): PaperMeta | null => {
    const meta = saveMetaEdit(readingId, edits)
    libraryChanged()
    return meta
  })
}
