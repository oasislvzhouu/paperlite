/** 书架数据库的表结构与升级步骤。这里不依赖 Electron，可以单独测试（比如拿一个旧结构的库跑一遍升级）。
 *
 * 规矩（学 Zotero 的 schema 管理）：
 * - 库结构的版本记在 PRAGMA user_version 里
 * - 改表结构 = 在 MIGRATIONS 末尾追加一步，上面的 SCHEMA_SQL 同步改成最新结构（新库一次建好）
 * - 每一步升级都要能重复执行：新库建表时已经是最新的结构，这些步骤跑过去应该什么都不改
 * - 升级之前先备份（在 db.ts 里做）；库的版本比程序新时拒绝打开 */

/** 用得到的那几个 sqlite 接口。better-sqlite3 和 Node 自带的 node:sqlite 都满足 */
export interface Sqlite {
  exec(sql: string): unknown
  prepare(sql: string): {
    all(...params: unknown[]): unknown[]
    run(...params: unknown[]): unknown
  }
}

export const SCHEMA_SQL = `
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
      last_page        INTEGER NOT NULL DEFAULT 1,
      -- 这一篇的段落译文已经全部补齐的时间。有了它，启动时的全局预翻译不用再把它重排一遍查缓存
      warmed_at        TEXT,
      -- 移出书架的时间。不为空表示在回收站里，过 30 天清除；期间文件、笔记、讨论都还在
      deleted_at       TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_readings_recent
      ON readings(last_opened_at DESC, added_at DESC);
    -- deleted_at 上的索引（idx_readings_deleted）在升级步骤里建：老库要先补上这一列才建得了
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
    -- 论文元数据：联网查到的（Crossref / OpenAlex）、从 PDF 首页取的、AI 生成的（标题翻译、简介）、
    -- 从 Zotero 导入的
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
      pub_date      TEXT,
      volume        TEXT,
      issue         TEXT,
      pages         TEXT,
      url           TEXT,
      pub_type      TEXT,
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
      -- 用户自己的备注（从 Zotero 导入时是它那边的子笔记合在一起）
      remarks       TEXT,
      -- 用户手动改过的字段名（JSON 数组）。联网重查出版信息时不动这些字段
      edited        TEXT,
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
    -- 标签：kind 0 是手动打的，1 是来源自动带的（比如 arXiv 的分类、Zotero 里的自动标签）
    CREATE TABLE IF NOT EXISTS reading_tags (
      reading_id  INTEGER NOT NULL,
      tag         TEXT NOT NULL,
      kind        INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (reading_id, tag)
    );
    CREATE INDEX IF NOT EXISTS idx_reading_tags_tag ON reading_tags(tag);
    -- 从 Zotero 导入的对应关系：Zotero 的条目 ↔ 书架上的论文（一个条目带几个 PDF 时有几行）。
    -- 有了它，第二次导入时认得出哪些导过，以后要做同步也靠它
    CREATE TABLE IF NOT EXISTS zotero_items (
      library_id  INTEGER NOT NULL DEFAULT 1,
      item_key    TEXT NOT NULL,
      reading_id  INTEGER NOT NULL,
      imported_at TEXT NOT NULL,
      PRIMARY KEY (library_id, item_key, reading_id)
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
    -- 阅读记录：每天每篇读了多少秒。阅读器结算时长时写；从 Zotero（Chartero 插件）搬来的历史也记在这里
    CREATE TABLE IF NOT EXISTS reading_log (
      day        TEXT NOT NULL,
      reading_id INTEGER NOT NULL,
      seconds    INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (day, reading_id)
    );
    -- 全文索引：每页提取出的文字（MuPDF），以及分词后的 FTS5 表（西文按词、中文按相邻两个字）
    CREATE TABLE IF NOT EXISTS page_text (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      reading_id INTEGER NOT NULL,
      page       INTEGER NOT NULL,
      text       TEXT NOT NULL,
      UNIQUE (reading_id, page)
    );
    CREATE INDEX IF NOT EXISTS idx_page_text_reading ON page_text(reading_id);
    CREATE TABLE IF NOT EXISTS ft_meta (
      reading_id INTEGER PRIMARY KEY,
      pages      INTEGER NOT NULL,
      chars      INTEGER NOT NULL,
      indexed_at TEXT NOT NULL
    );
    CREATE VIRTUAL TABLE IF NOT EXISTS page_fts USING fts5(tokens, tokenize='unicode61');
  `

const columnExists = (db: Sqlite, table: string, col: string): boolean =>
  (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).some((c) => c.name === col)

const addColumn = (db: Sqlite, table: string, col: string, type: string): void => {
  if (!columnExists(db, table, col)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${type}`)
}

/** 第 i 步把库从版本 i 升到版本 i+1 */
const MIGRATIONS: Array<{ note: string; up: (db: Sqlite) => void }> = [
  {
    note: '回收站、卷期页码、标签、Zotero 对应关系',
    up: (db) => {
      // issns 这一列在引入版本号之前是靠一句临时的 ALTER TABLE 补的，老库可能没有
      addColumn(db, 'paper_meta', 'issns', 'TEXT')
      addColumn(db, 'readings', 'deleted_at', 'TEXT')
      addColumn(db, 'readings', 'warmed_at', 'TEXT')
      for (const c of ['pub_date', 'volume', 'issue', 'pages', 'url', 'pub_type', 'remarks']) addColumn(db, 'paper_meta', c, 'TEXT')
      db.exec('CREATE INDEX IF NOT EXISTS idx_readings_deleted ON readings(deleted_at)')
    }
  },
  {
    note: '元数据编辑：记下用户改过的字段',
    up: (db) => addColumn(db, 'paper_meta', 'edited', 'TEXT')
  },
  {
    note: '阅读记录、全文索引',
    up: (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS reading_log (
          day        TEXT NOT NULL,
          reading_id INTEGER NOT NULL,
          seconds    INTEGER NOT NULL DEFAULT 0,
          PRIMARY KEY (day, reading_id)
        );
        CREATE TABLE IF NOT EXISTS page_text (
          id         INTEGER PRIMARY KEY AUTOINCREMENT,
          reading_id INTEGER NOT NULL,
          page       INTEGER NOT NULL,
          text       TEXT NOT NULL,
          UNIQUE (reading_id, page)
        );
        CREATE INDEX IF NOT EXISTS idx_page_text_reading ON page_text(reading_id);
        CREATE TABLE IF NOT EXISTS ft_meta (
          reading_id INTEGER PRIMARY KEY,
          pages      INTEGER NOT NULL,
          chars      INTEGER NOT NULL,
          indexed_at TEXT NOT NULL
        );
        CREATE VIRTUAL TABLE IF NOT EXISTS page_fts USING fts5(tokens, tokenize='unicode61');
      `)
    }
  }
]

/** 程序认得的最高结构版本 */
export const SCHEMA_VERSION = MIGRATIONS.length

export const schemaVersion = (db: Sqlite): number => {
  const row = db.prepare('PRAGMA user_version').all()[0] as { user_version?: number } | undefined
  return Number(row?.user_version ?? 0)
}

export const tableCount = (db: Sqlite): number =>
  (db.prepare("SELECT COUNT(*) AS c FROM sqlite_master WHERE type = 'table'").all()[0] as { c: number }).c

/** 把库从 from 版本一路升到最新，整个升级在一个事务里，任何一步出错就整体回滚。返回做过的步骤 */
export function runMigrations(db: Sqlite, from: number): string[] {
  const steps = MIGRATIONS.slice(Math.max(0, from))
  if (steps.length === 0) return []
  db.exec('BEGIN')
  try {
    for (const step of steps) step.up(db)
    db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`)
    db.exec('COMMIT')
  } catch (err) {
    try {
      db.exec('ROLLBACK')
    } catch {
      /* 事务已经不在了 */
    }
    throw err
  }
  return steps.map((s) => s.note)
}
