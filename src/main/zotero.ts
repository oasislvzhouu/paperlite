/** 从本机的 Zotero 把文献库搬过来。
 *
 * 读它的数据库之前先复制一份：Zotero 开着的时候原库是锁着的，而且从始至终不写它。PDF 从它的 storage 目录拷进书架。
 * 带过来的：PDF、元数据（题名、作者、期刊、年卷期页、DOI、摘要、网址、中文标题）、分类 → 书架分类、标签、阅读进度。
 * 不带的：批注和笔记、订阅源（RSS）里的条目、条目之间的关系。
 *
 * 表结构照 Zotero 的 userdata.sql（版本 131）：条目在 items，字段是 EAV（itemData + fields + itemDataValues）；
 * 附件 itemAttachments.path 的 "storage:文件名" 在 storage/<附件 key>/ 下面；阅读进度在 syncedSettings，
 * 键是 lastPageIndex_u_<附件 key>，值是从 0 起算的页码 */
import Database from 'better-sqlite3'
import { app, ipcMain } from 'electron'
import { createHash } from 'node:crypto'
import { copyFileSync, createReadStream, existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, join } from 'node:path'
import { getDb } from './db'
import { importOnePdf, libraryChanged } from './library'
import { afterImport, afterImportWithMeta } from './meta'
import { issnKeys } from './journal'
import { addReadingCategories, addReadingTags, ensureCategory, getMeta, updateMeta, type MetaPatch } from './shelf'
import { addReadSeconds, localDay } from './stats'
import { queueIndex } from './fulltext'
import type { PubType, ZoteroEntry, ZoteroImportResult, ZoteroProgress, ZoteroScan } from '../shared/types'

/** 反斜杠。路径和配置文件里经常要用，写成字符免得在转义里绕晕 */
const BS = String.fromCharCode(92)
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyRec = Record<string, any>
const CJK = /[\u3400-\u9fff\uf900-\ufaff]/
const now = (): string => new Date().toISOString()

interface ZCreator {
  first: string
  last: string
  mode: number
  type: string
}
interface ZPdf {
  path: string
  /** Zotero 里这个附件的 key */
  key: string
  /** 文件内容的 SHA-256，和书架比对用（扫描时才算） */
  sha?: string
}
interface ZTag {
  tag: string
  /** Zotero 的 itemTags.type：0 手动，1 自动 */
  kind: number
}
export interface ZItem {
  id: number
  key: string
  /** Zotero 的条目类型，如 journalArticle；不在任何条目下面的单独 PDF 记为 attachment */
  type: string
  fields: Record<string, string>
  creators: ZCreator[]
  /** 加入 Zotero 的时间，"2025-07-06 12:08:21"（UTC） */
  dateAdded: string
  collections: string[]
  tags: ZTag[]
  /** 用户自己写的子笔记（插件存数据的笔记不算），原文是 HTML，这里存去掉标签后的文字 */
  notes: string[]
  /** PDF 文件（同一个条目下指向同一个文件的重复附件记录算一个） */
  pdfs: ZPdf[]
  /** 最后读到的那一页（从 1 起算）；没读过是 null */
  lastPage: number | null
  /** Chartero 插件记的阅读历史：每天读了多少秒（从那些笔记里的时间戳还原出来的） */
  readLog: Array<{ day: string; seconds: number }>
}

export interface ZoteroData {
  dataDir: string
  libraryId: number
  items: ZItem[]
  collectionNames: string[]
  tagCount: number
  annotationCount: number
  /** 用户自己写的笔记数（插件存数据的笔记不算） */
  noteCount: number
}

/** Zotero 的条目类型 → 文献类型 */
const PUB_TYPE: Record<string, PubType> = {
  journalArticle: 'journal',
  conferencePaper: 'conference',
  preprint: 'preprint',
  thesis: 'thesis',
  book: 'book',
  bookSection: 'chapter',
  report: 'report',
  computerProgram: 'software',
  webpage: 'webpage',
  blogPost: 'webpage',
  forumPost: 'webpage',
  attachment: 'other',
  document: 'other',
  note: 'other',
  annotation: 'other'
}

const field = (it: ZItem, ...names: string[]): string | null => {
  for (const n of names) {
    const v = it.fields[n]
    if (v && v.trim()) return v.trim()
  }
  return null
}

const stripHtml = (s: string | null): string | null =>
  s
    ? s
        .replace(/<br\s*\/?>/gi, ' ')
        .replace(/<[^>]+>/g, '')
        .replace(/&nbsp;/g, ' ')
        .replace(/&amp;/g, '&')
        .replace(/\s+/g, ' ')
        .trim() || null
    : null

const yearOf = (date: string | null): string | null => (date ? (/(\d{4})/.exec(date)?.[1] ?? null) : null)

/** Zotero 的日期是 "2025-03-00 2025-03"：前半段给机器读，后半段是原样。取前半段，去掉全是 0 的部分 */
const pubDateOf = (date: string | null): string | null => {
  const head = date?.split(' ')[0] ?? ''
  if (!/^\d{4}(-\d{2}){0,2}$/.test(head)) return yearOf(date)
  const parts = head.split('-')
  while (parts.length > 1 && parts[parts.length - 1] === '00') parts.pop()
  return parts.join('-')
}

const cleanDoi = (s: string | null): string | null => {
  const d = (s ?? '')
    .replace(/^https?:\/\/(?:dx\.)?doi\.org\//i, '')
    .replace(/^doi:\s*/i, '')
    .trim()
    .toLowerCase()
  return /^10\.\d{4,9}\//.test(d) ? d : null
}

/** 作者的显示名：两字段的西文名写成 "Yuting Wang"；中文姓名连着写；单字段名（机构、全名）原样 */
const displayName = (c: ZCreator): string => {
  const first = c.first.trim()
  const last = c.last.trim()
  if (c.mode === 1 || !first) return last
  return CJK.test(last) || CJK.test(first) ? last + first : `${first} ${last}`
}

/** extra 字段是 "键: 值" 一行一条。键统一成小写 */
const extraLines = (extra: string | null): Record<string, string> => {
  const out: Record<string, string> = {}
  for (const line of extra?.split(/\r?\n/) ?? []) {
    const i = line.indexOf(':')
    if (i > 0 && i < 40) out[line.slice(0, i).trim().toLowerCase()] = line.slice(i + 1).trim()
  }
  return out
}

/** 一个 Zotero 条目 → 书架上的元数据 */
function metaOf(it: ZItem): MetaPatch {
  const title = it.fields.title?.trim() ?? ''
  const extra = extraLines(it.fields.extra ?? null)
  const date = it.fields.date ?? null
  const issns = issnKeys((it.fields.ISSN ?? '').split(/[,;]/))
  const chinese = CJK.test(title)
  // 中文条目的英文题名、英文条目的中文题名：别的插件写在 extra 的 titleTranslation 里，有就直接用
  const translated = extra.titletranslation ?? null
  // 作者是 author；没有 author 的（书、软件）就把所有的著录者都算上
  const roles = it.creators.some((c) => c.type === 'author') ? ['author'] : [...new Set(it.creators.map((c) => c.type))]
  const authors = it.creators.filter((c) => roles.includes(c.type)).map(displayName).filter(Boolean)
  return {
    doi: cleanDoi(it.fields.DOI ?? null) ?? undefined,
    title: title || undefined,
    title_zh: (chinese ? title : translated) || undefined,
    title_en: (chinese ? translated : title) || undefined,
    journal: field(it, 'publicationTitle', 'proceedingsTitle', 'bookTitle', 'websiteTitle', 'blogTitle') ?? undefined,
    issn: issns[0] ?? undefined,
    issns,
    publisher: field(it, 'publisher', 'university', 'company', 'institution', 'organization', 'distributor', 'label') ?? undefined,
    year: yearOf(date) ?? undefined,
    pub_date: pubDateOf(date) ?? undefined,
    volume: field(it, 'volume') ?? undefined,
    issue: field(it, 'issue') ?? undefined,
    pages: field(it, 'pages') ?? undefined,
    url: field(it, 'url') ?? undefined,
    pub_type: PUB_TYPE[it.type] ?? 'other',
    authors,
    abstract: stripHtml(it.fields.abstractNote ?? null) ?? undefined,
    remarks: it.notes.length > 0 ? it.notes.join('\n\n') : undefined,
    lookup_status: 'ok',
    lookup_error: null
  }
}

/** Chartero 插件存的阅读统计笔记：{"pages":{"0":{"p":{"1745453536":1,"1745453537":1,…}}}} 是每一页上
 *  每一秒对应一个时间戳（键是 unix 秒），按本地日期数一遍就是那几天各读了多少秒；
 *  另一种 {"readingTime":{"page":…,"data":{…}}} 是汇总快照（不算，会重复）。不是这类笔记返回 null */
function charteroNote(note: string): { key: string | null; days: Array<{ day: string; seconds: number }> } | null {
  if (!note.includes('chartero#') && !/\{"(readingTime|pages)"/.test(note)) return null
  const head = note.replace(/<[^>]+>/g, ' ').trim()
  const km = /^(?:chartero#)?([A-Z0-9]{8})\b/.exec(head)
  const key = km?.[1] ?? null
  const a = note.indexOf('{')
  const b = note.lastIndexOf('}')
  const days = new Map<string, number>()
  if (a >= 0 && b > a) {
    let j: AnyRec | null = null
    try {
      j = JSON.parse(note.slice(a, b + 1)) as AnyRec
    } catch {
      j = null
    }
    const pages = j?.pages
    if (pages && typeof pages === 'object') {
      for (const pv of Object.values(pages as Record<string, AnyRec>)) {
        const p = pv?.p
        if (!p || typeof p !== 'object') continue
        for (const [ts, cnt] of Object.entries(p as Record<string, unknown>)) {
          const n = Number(ts)
          if (!Number.isFinite(n)) continue
          const d = new Date(n * 1000)
          if (Number.isNaN(d.getTime()) || d.getFullYear() < 2000) continue
          const day = localDay(d)
          days.set(day, (days.get(day) ?? 0) + (Number(cnt) || 1))
        }
      }
    }
  }
  return { key, days: [...days].map(([day, seconds]) => ({ day, seconds })) }
}

/** Zotero 的数据目录：配置里改过就用改过的，否则是用户目录下的 Zotero */
export function findZoteroDataDir(): string | null {
  const has = (dir: string): string | null => (existsSync(join(dir, 'zotero.sqlite')) ? dir : null)
  try {
    const roaming = process.env['APPDATA'] || join(app.getPath('home'), 'AppData', 'Roaming')
    const root = join(roaming, 'Zotero', 'Zotero')
    const ini = join(root, 'profiles.ini')
    if (existsSync(ini)) {
      const isAbsolute = (p: string): boolean => /^[A-Za-z]:/.test(p) || /^[~\/]/.test(p) || p.startsWith(BS)
      const dirs: string[] = []
      for (const line of readFileSync(ini, 'utf8').split(/\r?\n/)) {
        const m = /^(?:Path|Default)=(.+)$/.exec(line)
        if (m?.[1]) dirs.push(isAbsolute(m[1].trim()) ? m[1].trim() : join(root, m[1].trim()))
      }
      for (const dir of dirs) {
        const prefs = join(dir, 'prefs.js')
        if (!existsSync(prefs)) continue
        const text = readFileSync(prefs, 'utf8')
        const key = 'user_pref("extensions.zotero.dataDir", "'
        const at = text.indexOf(key)
        if (at < 0) continue
        const end = text.indexOf('");', at + key.length)
        // prefs.js 里的字符串是 JS 字面量：反斜杠写了两遍
        const value = text.slice(at + key.length, end).split(BS + BS).join(BS)
        const found = has(value)
        if (found) return found
      }
    }
  } catch {
    /* 读不了配置就按默认位置找 */
  }
  return has(join(homedir(), 'Zotero'))
}

/** 读一遍 Zotero 的库。原库不动：复制到临时目录再读，读完把副本删掉 */
export function readZotero(dataDir: string): ZoteroData {
  const src = join(dataDir, 'zotero.sqlite')
  if (!existsSync(src)) throw new Error(`「${dataDir}」里没有 zotero.sqlite，不是 Zotero 的数据目录。`)
  const tmp = join(app.getPath('temp'), `paperlite-zotero-${Date.now()}`)
  mkdirSync(tmp, { recursive: true })
  try {
    for (const name of ['zotero.sqlite', 'zotero.sqlite-wal', 'zotero.sqlite-shm']) {
      if (existsSync(join(dataDir, name))) copyFileSync(join(dataDir, name), join(tmp, name))
    }
    const z = new Database(join(tmp, 'zotero.sqlite'))
    try {
      return readAll(z, dataDir)
    } finally {
      z.close()
    }
  } catch (err) {
    throw new Error(`读不了 Zotero 的数据库（${String(err).slice(0, 160)}）。Zotero 正开着的话，关掉它再试一次。`)
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
}

function readAll(z: Database.Database, dataDir: string): ZoteroData {
  const q = <T>(sql: string, ...args: unknown[]): T[] => z.prepare(sql).all(...args) as T[]
  const libraryId = q<{ libraryID: number }>("SELECT libraryID FROM libraries WHERE type = 'user' LIMIT 1")[0]?.libraryID ?? 1
  const items = new Map<number, ZItem>()
  const add = (itemID: number, key: string, type: string, dateAdded: string): void => {
    items.set(itemID, {
      id: itemID, key, type, fields: {}, creators: [], dateAdded, collections: [], tags: [], notes: [], pdfs: [], lastPage: null, readLog: []
    })
  }
  // 普通条目（附件、笔记、批注不算），回收站里的不要
  for (const r of q<{ itemID: number; key: string; dateAdded: string; typeName: string }>(
    `SELECT i.itemID, i.key, i.dateAdded, it.typeName FROM items i JOIN itemTypes it USING(itemTypeID)
     WHERE i.libraryID = ? AND it.typeName NOT IN ('attachment', 'note', 'annotation')
       AND i.itemID NOT IN (SELECT itemID FROM deletedItems)`,
    libraryId
  ))
    add(r.itemID, r.key, r.typeName, r.dateAdded)
  // 不挂在任何条目下面的 PDF 附件：当成一个条目
  for (const r of q<{ itemID: number; key: string; dateAdded: string }>(
    `SELECT a.itemID, i.key, i.dateAdded FROM itemAttachments a JOIN items i ON i.itemID = a.itemID
     WHERE i.libraryID = ? AND a.parentItemID IS NULL AND i.itemID NOT IN (SELECT itemID FROM deletedItems)
       AND (a.contentType = 'application/pdf' OR lower(a.path) LIKE '%.pdf')`,
    libraryId
  ))
    add(r.itemID, r.key, 'attachment', r.dateAdded)

  for (const r of q<{ itemID: number; fieldName: string; value: string }>(
    'SELECT d.itemID, f.fieldName, v.value FROM itemData d JOIN fields f USING(fieldID) JOIN itemDataValues v USING(valueID)'
  )) {
    const it = items.get(r.itemID)
    if (it) it.fields[r.fieldName] = r.value
  }
  for (const r of q<{ itemID: number; firstName: string | null; lastName: string | null; fieldMode: number; creatorType: string }>(
    `SELECT ic.itemID, c.firstName, c.lastName, c.fieldMode, ct.creatorType FROM itemCreators ic
     JOIN creators c USING(creatorID) JOIN creatorTypes ct USING(creatorTypeID) ORDER BY ic.itemID, ic.orderIndex`
  )) {
    const it = items.get(r.itemID)
    if (it) it.creators.push({ first: r.firstName ?? '', last: r.lastName ?? '', mode: r.fieldMode, type: r.creatorType })
  }
  // 子笔记。Chartero 插件把阅读统计存在笔记里（一串 JSON），都挂在一条"阅读历史记录"条目下，
  // 每条开头写着被读的那篇的 key（pages 记录是附件 key，readingTime 记录是条目 key）。不算用户写的笔记；
  // pages 记录里每秒一个时间戳，按天数出来就是那几天的阅读时长，记到对应的那条论文上
  const keyToItem = new Map<string, number>()
  for (const it of items.values()) keyToItem.set(it.key, it.id)
  const attKeyToParent = new Map<string, number>()
  for (const r of q<{ key: string; parentItemID: number | null }>(
    'SELECT i.key AS key, a.parentItemID AS parentItemID FROM itemAttachments a JOIN items i ON i.itemID = a.itemID WHERE i.libraryID = ?',
    libraryId
  ))
    if (r.parentItemID !== null) attKeyToParent.set(r.key, r.parentItemID)
  for (const r of q<{ parentItemID: number; note: string }>(
    'SELECT n.parentItemID, n.note FROM itemNotes n JOIN items i ON i.itemID = n.itemID WHERE i.libraryID = ? AND n.parentItemID IS NOT NULL',
    libraryId
  )) {
    const cn = charteroNote(r.note)
    if (cn) {
      const targetId = (cn.key ? attKeyToParent.get(cn.key) ?? keyToItem.get(cn.key) : undefined) ?? r.parentItemID
      const target = items.get(targetId)
      if (target) {
        for (const h of cn.days) {
          const one = target.readLog.find((x) => x.day === h.day)
          if (one) one.seconds += h.seconds
          else target.readLog.push({ ...h })
        }
      }
      continue
    }
    const text = stripHtml(r.note)
    if (text) items.get(r.parentItemID)?.notes.push(text)
  }
  // 分类：有上级的写成 "上级 / 本级"
  const colls = new Map<number, { name: string; parent: number | null }>()
  for (const r of q<{ collectionID: number; collectionName: string; parentCollectionID: number | null }>(
    'SELECT collectionID, collectionName, parentCollectionID FROM collections'
  ))
    colls.set(r.collectionID, { name: r.collectionName, parent: r.parentCollectionID })
  const fullName = (id: number, depth = 0): string => {
    const c = colls.get(id)
    if (!c) return ''
    const up = c.parent !== null && depth < 8 ? fullName(c.parent, depth + 1) : ''
    return up ? `${up} / ${c.name}` : c.name
  }
  for (const r of q<{ collectionID: number; itemID: number }>('SELECT ci.collectionID, ci.itemID FROM collectionItems ci')) {
    const it = items.get(r.itemID)
    if (it) it.collections.push(fullName(r.collectionID))
  }
  for (const r of q<{ itemID: number; name: string; type: number }>(
    'SELECT it.itemID, t.name, it.type FROM itemTags it JOIN tags t USING(tagID) JOIN items i ON i.itemID = it.itemID WHERE i.libraryID = ?',
    libraryId
  )) {
    const it = items.get(r.itemID)
    if (it) it.tags.push({ tag: r.name, kind: r.type })
  }
  // 阅读进度：按附件的 key，值从 0 起算
  const lastPage = new Map<string, number>()
  for (const r of q<{ setting: string; value: string }>(
    "SELECT setting, value FROM syncedSettings WHERE setting LIKE 'lastPageIndex_u_%'"
  )) {
    const n = Number(r.value)
    if (Number.isInteger(n) && n >= 0) lastPage.set(r.setting.slice('lastPageIndex_u_'.length), n + 1)
  }
  // PDF
  const seen = new Set<string>()
  for (const r of q<{ itemID: number; key: string; parentItemID: number | null; linkMode: number; path: string | null }>(
    `SELECT a.itemID, i.key, a.parentItemID, a.linkMode, a.path FROM itemAttachments a JOIN items i ON i.itemID = a.itemID
     WHERE i.libraryID = ? AND (a.contentType = 'application/pdf' OR lower(a.path) LIKE '%.pdf')`,
    libraryId
  )) {
    // linkMode 0、1 是 Zotero 自己存的文件（在 storage/<key>/ 下），2 是链接到别处的文件，3 是只有网址
    const file = !r.path
      ? null
      : r.linkMode <= 1
        ? r.path.startsWith('storage:')
          ? join(dataDir, 'storage', r.key, r.path.slice(8))
          : null
        : r.path
    const target = items.get(r.parentItemID ?? r.itemID)
    if (!file || !existsSync(file) || !target) continue
    const k = `${target.id}|${file.toLowerCase()}`
    if (seen.has(k)) continue
    seen.add(k)
    target.pdfs.push({ path: file, key: r.key })
    const page = lastPage.get(r.key)
    if (page && (target.lastPage ?? 0) < page) target.lastPage = page
  }
  const count = (sql: string): number => (q<{ c: number }>(sql, libraryId)[0]?.c ?? 0)
  return {
    dataDir,
    libraryId,
    items: [...items.values()],
    collectionNames: [...colls.keys()].map((id) => fullName(id)).filter(Boolean),
    tagCount: count(
      'SELECT COUNT(DISTINCT t.tagID) AS c FROM itemTags it JOIN tags t USING(tagID) JOIN items i ON i.itemID = it.itemID WHERE i.libraryID = ?'
    ),
    annotationCount: count(
      'SELECT COUNT(*) AS c FROM itemAnnotations an JOIN items p ON p.itemID = an.parentItemID WHERE p.libraryID = ?'
    ),
    // 用户写的笔记数：读进来的那些
    noteCount: [...items.values()].reduce((n, it) => n + it.notes.length, 0)
  }
}

/* ── 扫描：看书架上有哪些已经有了 ── */

const sha256File = (file: string): Promise<string> =>
  new Promise((resolve, reject) => {
    const h = createHash('sha256')
    createReadStream(file)
      .on('data', (c: Buffer) => h.update(c))
      .on('error', reject)
      .on('end', () => resolve(h.digest('hex')))
  })

/** 没有题名的条目（单独的 PDF 附件）用文件名 */
const pdfName = (it: ZItem): string => basename(it.pdfs[0]?.path ?? '').replace(/\.pdf$/i, '')

export async function scanZotero(dataDir?: string | null): Promise<ZoteroScan> {
  const dir = dataDir?.trim() || findZoteroDataDir() || ''
  const fail = (error: string): ZoteroScan => ({
    ok: false,
    error,
    dataDir: dir,
    itemCount: 0,
    withPdf: 0,
    pdfCount: 0,
    collectionNames: [],
    tagCount: 0,
    annotationCount: 0,
    noteCount: 0,
    items: []
  })
  if (!dir) return fail('没找到 Zotero 的数据目录。Zotero 的数据在别处的话，在下面填那个目录。')
  let data: ZoteroData
  try {
    data = readZotero(dir)
  } catch (err) {
    return fail(err instanceof Error ? err.message : String(err))
  }
  // 算每个 PDF 的指纹（同时开四个文件），拿去和书架比对
  const files = data.items.flatMap((it) => it.pdfs)
  let next = 0
  const worker = async (): Promise<void> => {
    while (next < files.length) {
      const pdf = files[next++]
      if (!pdf) return
      try {
        pdf.sha = await sha256File(pdf.path)
      } catch {
        pdf.sha = undefined
      }
    }
  }
  await Promise.all([worker(), worker(), worker(), worker()])
  const db = getDb()
  const bySha = db.prepare('SELECT id, deleted_at FROM readings WHERE sha256 = ?')
  const linked = db.prepare('SELECT reading_id FROM zotero_items WHERE library_id = ? AND item_key = ?')
  const entries: ZoteroEntry[] = []
  for (const it of data.items) {
    const meta = metaOf(it)
    const ids = new Set<number>()
    const links = new Set((linked.all(data.libraryId, it.key) as Array<{ reading_id: number }>).map((r) => r.reading_id))
    let anyNew = false
    let anyLinked = false
    let anyTrashed = false
    let anyOnShelf = false
    for (const pdf of it.pdfs) {
      const row = pdf.sha ? (bySha.get(pdf.sha) as { id: number; deleted_at: string | null } | undefined) : undefined
      if (!row) {
        anyNew = true
        continue
      }
      ids.add(row.id)
      if (links.has(row.id)) anyLinked = true
      if (row.deleted_at) anyTrashed = true
      else anyOnShelf = true
    }
    entries.push({
      key: it.key,
      itemType: it.type,
      title: (meta.title as string | undefined) ?? pdfName(it),
      year: (meta.year as string | undefined) ?? null,
      journal: (meta.journal as string | undefined) ?? null,
      pdfs: it.pdfs.length,
      state:
        it.pdfs.length === 0 ? 'no_pdf' : anyNew ? 'new' : anyLinked ? 'imported' : anyOnShelf ? 'on_shelf' : 'trashed',
      readingIds: [...ids],
      collections: it.collections,
      tags: it.tags.length
    })
  }
  return {
    ok: true,
    dataDir: dir,
    itemCount: entries.length,
    withPdf: entries.filter((e) => e.pdfs > 0).length,
    pdfCount: files.length,
    collectionNames: data.collectionNames,
    tagCount: data.tagCount,
    annotationCount: data.annotationCount,
    noteCount: data.noteCount,
    items: entries
  }
}

/* ── 导入 ── */

export interface ImportOptions {
  /** Zotero 的分类 → 书架分类 */
  collections: boolean
  /** 标签带过来 */
  tags: boolean
  /** 阅读进度带过来 */
  progress: boolean
}

const isBlank = (v: unknown): boolean => v === null || v === undefined || (Array.isArray(v) && v.length === 0)

/** 给这篇写上 Zotero 里的信息。刚导进来的整份写；书架上原有的只补空着的字段——
 *  那篇的出版信息可能已经查过，用户也可能改过，不覆盖 */
function applyMeta(readingId: number, readingTitle: string, originalName: string, patch: MetaPatch, fresh: boolean): void {
  if (fresh) {
    updateMeta(readingId, { ...patch, lookup_at: now() })
    return
  }
  const m = getMeta(readingId)
  const cur = (m ?? {}) as unknown as Record<string, unknown>
  const fill: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(patch)) {
    if (k === 'lookup_status' || k === 'lookup_error') continue
    if (isBlank(cur[k]) && !isBlank(v)) fill[k] = v
  }
  // 这篇原来没查到出版信息：现在有了
  if (!m || m.lookup_status !== 'ok') Object.assign(fill, { lookup_status: 'ok', lookup_error: null, lookup_at: now() })
  if (Object.keys(fill).length > 0) updateMeta(readingId, fill as MetaPatch)
  // 标题还是文件名的（直接拖进来的），换成论文题目
  if (typeof patch.title === 'string' && patch.title && readingTitle === originalName.replace(/\.pdf$/i, ''))
    getDb().prepare('UPDATE readings SET title = ? WHERE id = ?').run(patch.title, readingId)
}

export async function importZotero(
  dataDir: string,
  keys: string[],
  opts: ImportOptions,
  onProgress: (p: ZoteroProgress) => void
): Promise<ZoteroImportResult> {
  const result: ZoteroImportResult = {
    imported: [], merged: [], failed: [], noPdf: [], alreadyImported: 0, categories: 0, tags: 0, progress: 0,
    historySeconds: 0, historyDays: 0
  }
  const historyDays = new Set<string>()
  const data = readZotero(dataDir)
  const want = new Set(keys)
  const chosen = data.items.filter((it) => want.has(it.key))
  const total = chosen.reduce((n, it) => n + it.pdfs.length, 0)
  const db = getDb()
  const link = db.prepare('INSERT OR IGNORE INTO zotero_items (library_id, item_key, reading_id, imported_at) VALUES (?, ?, ?, ?)')
  const setPage = db.prepare('UPDATE readings SET last_page = ? WHERE id = ? AND last_page <= 1')
  const catIds = new Map(
    (db.prepare('SELECT id, name FROM categories').all() as Array<{ id: number; name: string }>).map((r) => [r.name, r.id])
  )
  const categoryFor = (name: string): number => {
    let id = catIds.get(name)
    if (id === undefined) {
      id = ensureCategory(name).id
      result.categories++
      catIds.set(name, id)
    }
    return id
  }
  let done = 0
  // 单独的 PDF 没有出版信息，导入后要让它们自己联网查
  const needsLookup: number[] = []
  for (const it of chosen) {
    const patch = metaOf(it)
    const title = (patch.title as string | undefined) ?? it.key
    if (it.pdfs.length === 0) {
      result.noPdf.push(title)
      continue
    }
    const cats = opts.collections ? [...new Set(it.collections.map(categoryFor))] : []
    for (const pdf of it.pdfs) {
      onProgress({ done, total, title })
      try {
        // 加入 Zotero 的时间原样留着，书架按"最近添加"排的时候顺序不乱
        const addedAt = new Date(`${it.dateAdded.replace(' ', 'T')}Z`).toISOString()
        const { reading, created } = await importOnePdf(pdf.path, { title, addedAt, noLookup: true, quiet: true })
        if (it.type === 'attachment') {
          // 不挂在任何条目下面的单独 PDF 没有出版信息：和普通导入一样，让它自己联网查
          needsLookup.push(reading.id)
        } else applyMeta(reading.id, reading.title, reading.original_name, patch, created)
        if (cats.length > 0) addReadingCategories(reading.id, cats)
        if (opts.tags) result.tags += addReadingTags(reading.id, it.tags)
        if (opts.progress && it.lastPage) result.progress += setPage.run(it.lastPage, reading.id).changes
        link.run(data.libraryId, it.key, reading.id, now())
        // Chartero 记的阅读历史：只给新导进来的记，重复导入不重复算
        if (created && it.readLog.length > 0) {
          for (const h of it.readLog) {
            addReadSeconds(reading.id, h.seconds, h.day)
            result.historySeconds += h.seconds
            historyDays.add(h.day)
          }
        }
        if (created) result.imported.push({ ...reading, title })
        else result.merged.push(reading.id)
      } catch (err) {
        console.warn(`[paperlite-zotero] 导入失败 ${pdf.path}：`, String(err).slice(0, 200))
        result.failed.push(`${basename(pdf.path)}：${err instanceof Error ? err.message : String(err)}`)
      }
      done++
      onProgress({ done, total, title: '' })
    }
  }
  libraryChanged()
  result.historySeconds = Math.round(result.historySeconds)
  result.historyDays = historyDays.size
  if (result.imported.length > 0) queueIndex(result.imported.map((r) => r.id))
  // 新导入的：用 DOI 补被引次数、开放获取这些，查期刊分区，做标题翻译和简介；单独的 PDF 走普通的联网查询
  if (result.imported.length > 0) afterImportWithMeta(result.imported.filter((r) => !needsLookup.includes(r.id)).map((r) => r.id))
  if (needsLookup.length > 0) afterImport(needsLookup)
  return result
}

export function registerZoteroIpc(): void {
  ipcMain.handle('zotero:dataDir', (): string | null => findZoteroDataDir())
  ipcMain.handle('zotero:scan', (_e, dataDir?: string): Promise<ZoteroScan> => scanZotero(dataDir))
  ipcMain.handle(
    'zotero:import',
    (evt, dataDir: string, keys: string[], opts: ImportOptions): Promise<ZoteroImportResult> =>
      importZotero(dataDir, keys, opts, (p) => {
        try {
          evt.sender.send('zotero:progress', p)
        } catch {
          /* 窗口关了 */
        }
      })
  )
}
