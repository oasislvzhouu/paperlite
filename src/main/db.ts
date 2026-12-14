import Database from 'better-sqlite3'
import { app } from 'electron'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import type { ReadingMeta } from '../shared/types'

let db: Database.Database | null = null

export const libraryDir = (): string => join(app.getPath('userData'), 'library')
export const thumbsDir = (): string => join(app.getPath('userData'), 'thumbs')
export const thumbPath = (id: number): string => join(thumbsDir(), `${id}.png`)

export function getDb(): Database.Database {
  if (!db) throw new Error('database not initialised')
  return db
}

export function initDb(): void {
  mkdirSync(libraryDir(), { recursive: true })
  mkdirSync(thumbsDir(), { recursive: true })
  db = new Database(join(app.getPath('userData'), 'paperlite.db'))
  db.pragma('journal_mode = WAL')
  db.exec(`
    CREATE TABLE IF NOT EXISTS readings (
      id               INTEGER PRIMARY KEY AUTOINCREMENT,
      title            TEXT NOT NULL,
      file_path        TEXT NOT NULL UNIQUE,
      original_name    TEXT NOT NULL,
      page_count       INTEGER,
      size_bytes       INTEGER NOT NULL,
      sha256           TEXT NOT NULL UNIQUE,
      added_at         TEXT NOT NULL,
      last_opened_at   TEXT,
      last_page        INTEGER NOT NULL DEFAULT 1
    );
    CREATE INDEX IF NOT EXISTS idx_readings_recent
      ON readings(last_opened_at DESC, added_at DESC);
    CREATE TABLE IF NOT EXISTS page_parses (
      reading_id INTEGER NOT NULL,
      page       INTEGER NOT NULL,
      blocks_json TEXT NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY (reading_id, page)
    );
    CREATE TABLE IF NOT EXISTS translations (
      src_sha    TEXT PRIMARY KEY,
      trans      TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS highlights (
      id           INTEGER PRIMARY KEY AUTOINCREMENT,
      reading_id   INTEGER NOT NULL,
      block_index  INTEGER NOT NULL,
      start_offset INTEGER NOT NULL,
      end_offset   INTEGER NOT NULL,
      text         TEXT NOT NULL,
      color        TEXT NOT NULL DEFAULT 'yellow',
      note         TEXT NOT NULL DEFAULT '',
      created_at   TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_highlights_reading ON highlights(reading_id, block_index);
    -- 扫描件整页识别的结果：键是 PDF 的 SHA-256 + 模型版本 + 页码
    CREATE TABLE IF NOT EXISTS ocr_pages (
      key         TEXT PRIMARY KEY,
      lines       TEXT NOT NULL,
      created_at  TEXT NOT NULL
    );
    -- 论文元数据：联网查到的（Crossref / OpenAlex）、从 PDF 首页取的、AI 生成的（标题翻译、简介）
    CREATE TABLE IF NOT EXISTS paper_meta (
      reading_id    INTEGER PRIMARY KEY,
      doi           TEXT,
      title         TEXT,
      title_zh      TEXT,
      title_en      TEXT,
      journal       TEXT,
      issn          TEXT,
      publisher     TEXT,
      year          TEXT,
      authors       TEXT,
      is_oa         INTEGER,
      oa_url        TEXT,
      abstract      TEXT,
      keywords      TEXT,
      impact_factor REAL,
      jcr_quartile  TEXT,
      cas_zone      TEXT,
      zone_tags     TEXT,
      cited_by      INTEGER,
      field         TEXT,
      summary       TEXT,
      lookup_status TEXT NOT NULL DEFAULT 'pending',
      lookup_error  TEXT,
      lookup_at     TEXT,
      summary_at    TEXT
    );
    -- 分类：一篇论文可以同时属于几个分类
    CREATE TABLE IF NOT EXISTS categories (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      name       TEXT NOT NULL UNIQUE,
      color      TEXT NOT NULL,
      position   INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS reading_categories (
      reading_id  INTEGER NOT NULL,
      category_id INTEGER NOT NULL,
      PRIMARY KEY (reading_id, category_id)
    );
    -- 与 AI 的讨论记录（按论文保存，可开多个对话）
    CREATE TABLE IF NOT EXISTS chats (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      reading_id INTEGER NOT NULL,
      title      TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_chats_reading ON chats(reading_id, updated_at DESC);
    CREATE TABLE IF NOT EXISTS chat_messages (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      chat_id    INTEGER NOT NULL,
      role       TEXT NOT NULL,
      content    TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_chat_messages_chat ON chat_messages(chat_id, id);
  `)
}

export function resolveReadingById(id: number): ReadingMeta | null {
  return (
    (getDb().prepare('SELECT * FROM readings WHERE id = ?').get(id) as ReadingMeta | undefined) ?? null
  )
}
