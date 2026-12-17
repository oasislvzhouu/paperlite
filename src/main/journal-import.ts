/** 导入期刊数据文件（JCR、分区表、CCF 目录）：入库、概况与相关接口；另有期刊指标的手动重查。
 *
 *  这些文件用户从 ShowJCR 的发布页自己下载（JCR 与分区表是 Clarivate、中科院的专有数据，不能随应用分发），
 *  导入后只存在用户自己的数据库里。 */
import { BrowserWindow, dialog, ipcMain } from 'electron'
import { readFileSync } from 'node:fs'
import { basename, isAbsolute } from 'node:path'
import type { JcrFileStatus, JcrImportResult, JcrStatus, PaperMeta } from '../shared/types'
import { getDb } from './db'
import { parseJcrFile, type ParsedJcrFile } from './jcr-files'
import { lookupJournal, notifyJournal } from './journal'
import { getMeta } from './shelf'

function storeParsed(f: ParsedJcrFile): void {
  const db = getDb()
  db.transaction(() => {
    // 同一份数据只留最新的：新文件的年份不比旧的早就先清掉旧的
    db.prepare('DELETE FROM journal_rows WHERE kind = ? AND scope = ? AND CAST(year AS INTEGER) <= ?').run(f.kind, f.scope, Number(f.year) || 0)
    const ins = db.prepare('INSERT OR REPLACE INTO journal_rows (key, kind, scope, year, data) VALUES (?, ?, ?, ?, ?)')
    for (const r of f.rows) ins.run(r.key, f.kind, f.scope, f.year, JSON.stringify(r.data))
  })()
}

export function jcrStatus(): JcrStatus {
  const db = getDb()
  const groups = db
    .prepare(
      `SELECT kind, scope, year, COUNT(*) AS n FROM journal_rows
       GROUP BY kind, scope, year
       ORDER BY CASE kind WHEN 'jcr' THEN 0 WHEN 'cas' THEN 1 WHEN 'xr' THEN 2 ELSE 3 END, scope, CAST(year AS INTEGER)`
    )
    .all() as Array<{
    kind: JcrFileStatus['kind']
    scope: JcrFileStatus['scope']
    year: string
    n: number
  }>
  const last = db.prepare("SELECT MAX(fetched_at) AS at FROM journal_cache WHERE status = 'ok'").get() as { at: string | null } | undefined
  return { files: groups.map((g) => ({ kind: g.kind, scope: g.scope, year: g.year, rows: g.n })), letpubAt: last?.at ?? null }
}

export function registerJournalIpc(): void {
  // 重新查一本期刊（LetPub 上没查到、或者出错之后）
  ipcMain.handle('journal:refresh', async (_e, readingId: number): Promise<PaperMeta | null> => {
    const m = getMeta(readingId)
    if (!m) return null
    await lookupJournal(m.issns, { refresh: true })
    return getMeta(readingId)
  })

  ipcMain.handle('jcr:status', (): JcrStatus => jcrStatus())

  // 不给路径就弹文件选择框；拖进窗口的文件（以后）可以直接把路径传进来
  ipcMain.handle('jcr:import', async (evt, given?: string[]): Promise<JcrImportResult> => {
    let paths: string[] = []
    if (Array.isArray(given) && given.length > 0) {
      paths = given.filter((p): p is string => typeof p === 'string' && isAbsolute(p) && /\.csv$/i.test(p))
    } else {
      const win = BrowserWindow.fromWebContents(evt.sender)
      const opts = {
        title: '导入期刊数据文件',
        filters: [{ name: 'CSV', extensions: ['csv'] }],
        properties: ['openFile', 'multiSelections'] as Array<'openFile' | 'multiSelections'>
      }
      const picked = win ? await dialog.showOpenDialog(win, opts) : await dialog.showOpenDialog(opts)
      paths = picked.canceled ? [] : picked.filePaths
    }
    if (paths.length === 0) return { files: [] }
    const files: JcrImportResult['files'] = []
    let stored = 0
    for (const path of paths) {
      const name = basename(path)
      try {
        const parsed = parseJcrFile(readFileSync(path, 'utf8'), name)
        storeParsed(parsed)
        stored += parsed.rows.length
        files.push({ name, kind: parsed.kind, year: parsed.year, rows: parsed.rows.length })
        console.log(`[paperlite-journal] 导入 ${name}：${parsed.kind} ${parsed.year}，${parsed.rows.length} 行`)
      } catch (err) {
        files.push({ name, error: (err instanceof Error ? err.message : String(err)).slice(0, 200) })
      }
    }
    if (stored > 0) notifyJournal(null)
    return { files }
  })
}
