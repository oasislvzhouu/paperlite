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
      issns         TEXT,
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
    -- 期刊指标的缓存：按 ISSN 存，值是从 LetPub 公开页面解析出来的结果（JSON）。
    -- 一本期刊的印刷版 ISSN、电子版 ISSN 各存一行，内容相同
    CREATE TABLE IF NOT EXISTS journal_cache (
      issn        TEXT PRIMARY KEY,
      status      TEXT NOT NULL,
      data        TEXT,
      error       TEXT,
      fetched_at  TEXT NOT NULL
    );
    -- 导入的期刊数据文件（JCR、中科院分区表、新锐分区表、CCF 目录），用户自己下载后导入。
    -- key 是规范化的 ISSN；CCF 目录没有 ISSN，用 "name:" + 规范化刊名
    CREATE TABLE IF NOT EXISTS journal_rows (
      key         TEXT NOT NULL,
      kind        TEXT NOT NULL,
      scope       TEXT NOT NULL DEFAULT '',
      year        TEXT NOT NULL,
      data        TEXT NOT NULL,
      PRIMARY KEY (key, kind, scope)
    );
    -- 大模型用量：每次调用一行（用途、模型、tokens、耗时、成败），只存本地。
    -- 不跟着论文走：移出书架不清，它是账户层面的消耗。tokens 为 NULL 表示接口没返回用量
    CREATE TABLE IF NOT EXISTS llm_usage (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      at            TEXT NOT NULL,
      day           TEXT NOT NULL,
      purpose       TEXT NOT NULL,
      provider      TEXT NOT NULL,
      model         TEXT NOT NULL,
      input_tokens  INTEGER,
      output_tokens INTEGER,
      cache_read    INTEGER NOT NULL DEFAULT 0,
      cache_write   INTEGER NOT NULL DEFAULT 0,
      ms            INTEGER,
      ok            INTEGER NOT NULL,
      error         TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_llm_usage_day ON llm_usage(day);
  `)
  // 后来加的列：老库里没有就补上
  const cols = new Set((db.prepare('PRAGMA table_info(paper_meta)').all() as Array<{ name: string }>).map((c) => c.name))
  if (!cols.has('issns')) db.exec('ALTER TABLE paper_meta ADD COLUMN issns TEXT')
}

export function resolveReadingById(id: number): ReadingMeta | null {
  return (
    (getDb().prepare('SELECT * FROM readings WHERE id = ?').get(id) as ReadingMeta | undefined) ?? null
  )
}
