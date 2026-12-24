import Database from 'better-sqlite3'
import { app } from 'electron'
import { copyFileSync, mkdirSync, readdirSync, renameSync, rmSync, statSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import type { ReadingMeta } from '../shared/types'
import { SCHEMA_SQL, SCHEMA_VERSION, runMigrations, schemaVersion, tableCount } from './schema'

let db: Database.Database | null = null

export const libraryDir = (): string => join(app.getPath('userData'), 'library')
export const thumbsDir = (): string => join(app.getPath('userData'), 'thumbs')
export const thumbPath = (id: number): string => join(thumbsDir(), `${id}.png`)
export const backupsDir = (): string => join(app.getPath('userData'), 'backups')
const dbFile = (): string => join(app.getPath('userData'), 'paperlite.db')

/** 每天留几份例行备份、升级前留几份 */
const KEEP_DAILY = 7
const KEEP_MIGRATE = 3

export function getDb(): Database.Database {
  if (!db) throw new Error('database not initialised')
  return db
}

const stamp = (): string => new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15)

const backupFiles = (tag: 'daily' | 'migrate'): string[] => {
  try {
    return readdirSync(backupsDir())
      .filter((f) => f.startsWith(`paperlite-${tag}-`) && f.endsWith('.db'))
      .sort()
  } catch {
    return []
  }
}

const pruneBackups = (): void => {
  try {
    const drop = (tag: 'daily' | 'migrate', keep: number): void => {
      const files = backupFiles(tag)
      for (const f of files.slice(0, Math.max(0, files.length - keep))) unlinkSync(join(backupsDir(), f))
    }
    drop('daily', KEEP_DAILY)
    drop('migrate', KEEP_MIGRATE)
  } catch {
    /* 删不掉旧备份不影响使用 */
  }
}

/** 最近一份例行备份的时间；一份都没有返回 0 */
export function lastBackupAt(): number {
  const files = backupFiles('daily')
  const last = files[files.length - 1]
  try {
    return last ? statSync(join(backupsDir(), last)).mtimeMs : 0
  } catch {
    return 0
  }
}

/** 把库文件复制一份到 backups/。复制前先把 WAL 写回主文件，副本才是完整的。
 *  tag 用在文件名里：daily 是每天的例行备份，migrate 是升级库结构之前的备份。失败返回 null */
export function backupDatabase(tag: 'daily' | 'migrate'): string | null {
  if (!db) return null
  try {
    // 别的语句还在读的时候写不回去，这时副本是上一次写回时的状态，仍是完整的，只是旧一点
    db.pragma('wal_checkpoint(TRUNCATE)')
    mkdirSync(backupsDir(), { recursive: true })
    const file = join(backupsDir(), `paperlite-${tag}-${stamp()}.db`)
    copyFileSync(dbFile(), file)
    pruneBackups()
    console.log(`[paperlite-db] 已备份到 ${file}`)
    return file
  } catch (err) {
    console.warn('[paperlite-db] 备份失败：', String(err).slice(0, 200))
    return null
  }
}

/** 备份副本自检：是完整的 sqlite 库才返回 true */
const healthy = (): boolean => {
  try {
    const rows = getDb().prepare('PRAGMA quick_check').all() as Array<{ quick_check: string }>
    return rows.length === 1 && rows[0]?.quick_check === 'ok'
  } catch {
    return false
  }
}

const open = (): void => {
  db = new Database(dbFile())
  db.pragma('journal_mode = WAL')
}

const close = (): void => {
  try {
    db?.close()
  } catch {
    /* 关不上就不管了 */
  }
  db = null
}

/** 最新的一份备份（不论类型）；没有返回 null */
const newestBackup = (): string | null => {
  try {
    const files = readdirSync(backupsDir())
      .filter((f) => f.startsWith('paperlite-') && f.endsWith('.db'))
      .sort()
    const last = files[files.length - 1]
    return last ? join(backupsDir(), last) : null
  } catch {
    return null
  }
}

/** 库坏了：把坏文件挪到一边（不删），用最新的备份顶上。返回给用户看的一句话 */
function recoverFromBackup(): string {
  const bad = `paperlite.corrupt-${stamp()}.db`
  renameSync(dbFile(), join(app.getPath('userData'), bad))
  for (const ext of ['-wal', '-shm']) {
    try {
      renameSync(dbFile() + ext, join(app.getPath('userData'), bad + ext))
    } catch {
      /* 没有这个文件 */
    }
  }
  const backup = newestBackup()
  if (!backup) throw new Error(`书架数据库损坏，而且没有备份可用。损坏的文件已改名为 ${bad}，没有动它的内容。`)
  copyFileSync(backup, dbFile())
  // 备份是写回过 WAL 的完整副本，不带 WAL
  for (const ext of ['-wal', '-shm']) rmSync(dbFile() + ext, { force: true })
  open()
  if (!healthy()) throw new Error(`书架数据库损坏，最新的备份（${backup}）也不能用。损坏的文件已改名为 ${bad}。`)
  return `书架数据库损坏，已从备份 ${backup} 恢复。损坏的文件改名为 ${bad}，留在数据目录里。`
}

export function initDb(): string | null {
  mkdirSync(libraryDir(), { recursive: true })
  mkdirSync(thumbsDir(), { recursive: true })
  open()
  let d = getDb()

  // 库的版本比这个程序新：不打开。旧程序去写新结构的库，可能把数据弄坏
  let version = schemaVersion(d)
  if (version > SCHEMA_VERSION) {
    close()
    throw new Error(
      `这个书架是更新版本的 PaperLite 建的（数据库结构版本 ${version}，这个版本最高认得 ${SCHEMA_VERSION}）。请升级 PaperLite 后再打开。`
    )
  }

  // 自检。坏了就用备份恢复（恢复之前把坏文件挪开），返回给用户看的说明
  let note: string | null = null
  if (!healthy()) {
    close()
    note = recoverFromBackup()
    console.warn('[paperlite-db] ' + note)
  }
  // 恢复来的备份可能还是更早的结构，版本号重新读
  d = getDb()
  version = schemaVersion(d)

  // 升级库结构之前先备份一份；刚建的空库不用。备份不了就不升级
  if (version < SCHEMA_VERSION && tableCount(d) > 0 && !backupDatabase('migrate')) {
    close()
    throw new Error('升级书架数据库之前没能备份（磁盘空间不够，或者没有写权限）。数据库没有改动，处理之后重新打开。')
  }
  d.exec(SCHEMA_SQL)
  if (version < SCHEMA_VERSION) {
    const done = runMigrations(d, version)
    if (done.length > 0) console.log(`[paperlite-db] 数据库结构升级到版本 ${SCHEMA_VERSION}：${done.join('；')}`)
  }
  return note
}

export function resolveReadingById(id: number): ReadingMeta | null {
  return (
    (getDb().prepare('SELECT * FROM readings WHERE id = ?').get(id) as ReadingMeta | undefined) ?? null
  )
}

export const isTrashed = (row: { deleted_at?: string | null } | null | undefined): boolean => !!row?.deleted_at
