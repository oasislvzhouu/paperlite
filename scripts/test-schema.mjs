/** 书架数据库结构升级的回归测试：拿一个旧结构的库跑一遍升级（用 Node 自带的 sqlite）。
 *  用法：npm run test:schema */
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { SCHEMA_SQL, SCHEMA_VERSION, runMigrations, schemaVersion, tableCount } from '../src/main/schema.ts'

let n = 0
const ok = (cond, label) => {
  assert.ok(cond, label)
  n++
}
const cols = (db, table) => db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name)
const has = (db, name) => db.prepare('SELECT COUNT(*) AS c FROM sqlite_master WHERE name = ?').get(name).c === 1

// 这次升级之前的建表语句：把新加的列、新加的表从最新结构里去掉
const old = SCHEMA_SQL.split('-- 阅读记录：')[0]
  .split('\n')
  .filter(
    (l) =>
      !/^\s+(deleted_at|warmed_at|pub_date|volume|issue|pages|url|pub_type|issns|remarks|edited)\s+TEXT/.test(l) &&
      !l.includes('idx_readings_deleted') &&
      !l.includes('-- 移出书架的时间') &&
      !l.includes('-- 这一篇的段落译文') &&
      !l.includes('-- 用户手动改过的字段名')
  )
  // 删掉的正好是表的最后一列时，收尾会多一个逗号
  .join('\n')
  .replace(/,\s*\);/g, '\n    );')
  .replace(/-- 标签：[\s\S]*?PRIMARY KEY \(library_id, item_key, reading_id\)\s*\);/, '')

{
  // ---- 老库（版本 0，有数据）升级
  const db = new DatabaseSync(':memory:')
  db.exec(old)
  ok(!cols(db, 'readings').includes('deleted_at'), '旧结构没有 deleted_at')
  ok(!cols(db, 'paper_meta').includes('volume'), '旧结构没有 volume')
  ok(!cols(db, 'paper_meta').includes('issns'), '旧结构没有 issns')
  ok(!cols(db, 'paper_meta').includes('edited'), '旧结构没有 edited')
  ok(!has(db, 'reading_tags') && !has(db, 'zotero_items'), '旧结构没有 reading_tags / zotero_items')
  ok(!has(db, 'reading_log') && !has(db, 'page_text') && !has(db, 'ft_meta') && !has(db, 'page_fts'), '旧结构没有阅读记录和全文索引')
  db.exec(`INSERT INTO readings (title, file_path, original_name, size_bytes, sha256, added_at) VALUES ('旧论文', 'a.pdf', 'a.pdf', 1, 'abc', '2026-01-01')`)
  db.exec(`INSERT INTO paper_meta (reading_id, title, lookup_status) VALUES (1, '旧论文', 'ok')`)
  ok(schemaVersion(db) === 0, '老库的版本是 0')

  // 和 db.ts 里一样的顺序：先建新表，再跑升级
  db.exec(SCHEMA_SQL)
  const done = runMigrations(db, schemaVersion(db))
  ok(done.length === SCHEMA_VERSION, '把每一步升级都跑了')
  ok(schemaVersion(db) === SCHEMA_VERSION, '版本号写到最新')
  ok(cols(db, 'readings').includes('deleted_at'), '补上了 deleted_at')
  for (const c of ['issns', 'pub_date', 'volume', 'issue', 'pages', 'url', 'pub_type', 'remarks', 'edited']) ok(cols(db, 'paper_meta').includes(c), `补上了 paper_meta.${c}`)
  ok(cols(db, 'readings').includes('warmed_at'), '补上了 readings.warmed_at')
  ok(has(db, 'reading_tags') && has(db, 'zotero_items'), '建了 reading_tags 和 zotero_items')
  ok(has(db, 'reading_log') && has(db, 'page_text') && has(db, 'ft_meta') && has(db, 'page_fts'), '建了阅读记录和全文索引表')
  ok(db.prepare('SELECT title FROM readings WHERE id = 1').get().title === '旧论文', '老库的数据还在')
  ok(db.prepare('SELECT lookup_status FROM paper_meta WHERE reading_id = 1').get().lookup_status === 'ok', '老库的元数据还在')
  ok(db.prepare('SELECT deleted_at FROM readings WHERE id = 1').get().deleted_at === null, '老库的论文都不在回收站里')
  db.prepare('INSERT INTO reading_tags (reading_id, tag, kind) VALUES (1, ?, 0)').run('测试')
  ok(db.prepare('SELECT tag FROM reading_tags').get().tag === '测试', '新表能写')
  db.prepare('INSERT INTO zotero_items (library_id, item_key, reading_id, imported_at) VALUES (1, ?, 1, ?)').run('ABCD2345', '2026-12-25')
  db.prepare('INSERT OR IGNORE INTO zotero_items (library_id, item_key, reading_id, imported_at) VALUES (1, ?, 1, ?)').run('ABCD2345', '2026-12-25')
  ok(db.prepare('SELECT COUNT(*) AS c FROM zotero_items').get().c === 1, '同一个 Zotero 条目重复登记只算一次')
  db.prepare('INSERT INTO reading_log (day, reading_id, seconds) VALUES (?, 1, 60)').run('2026-12-25')
  ok(db.prepare('SELECT seconds FROM reading_log WHERE reading_id = 1').get().seconds === 60, '阅读记录能写')
  db.prepare('INSERT INTO page_text (reading_id, page, text) VALUES (1, 1, ?)').run('hello')
  const rid = db.prepare('SELECT id FROM page_text WHERE reading_id = 1 AND page = 1').get().id
  db.prepare('INSERT INTO page_fts (rowid, tokens) VALUES (?, ?)').run(rid, '故障 障诊 诊断 bearing')
  ok(db.prepare(`SELECT rowid FROM page_fts WHERE page_fts MATCH ?`).all('"故障 障诊 诊断"')[0]?.rowid === rid, '全文索引（FTS5）能用，中文按两字一组匹配')
  db.close()
}

{
  // ---- 新库：建表已经是最新的结构，升级步骤跑过去什么都不改、不报错
  const db = new DatabaseSync(':memory:')
  ok(tableCount(db) === 0, '刚打开是空库')
  db.exec(SCHEMA_SQL)
  const before = db.prepare('SELECT name, sql FROM sqlite_master ORDER BY name').all()
  ok(runMigrations(db, schemaVersion(db)).length === SCHEMA_VERSION, '空库也走一遍升级（版本号从 0 写起）')
  ok(schemaVersion(db) === SCHEMA_VERSION, '新库的版本号是最新')
  const after = db.prepare('SELECT name, sql FROM sqlite_master ORDER BY name').all()
  // 新库跑升级只多一样东西：deleted_at 上的索引（老库要先补上这一列才建得了，所以它不在建表语句里）
  ok(JSON.stringify(after.filter((r) => r.name !== 'idx_readings_deleted')) === JSON.stringify(before), '升级没有改动新库的表')
  ok(after.some((r) => r.name === 'idx_readings_deleted'), '升级补上了回收站的索引')
  ok(runMigrations(db, schemaVersion(db)).length === 0, '已经是最新就什么都不做')
  db.close()
}

{
  // ---- 升级到一半出错：整体回滚，之前补上的列也不留下
  const db = new DatabaseSync(':memory:')
  db.exec(old)
  // 把 readings 换成一个同名的视图：升级到"给 readings 加列"时就会失败
  db.exec('DROP TABLE readings')
  db.exec('CREATE VIEW readings AS SELECT 1 AS id')
  let threw = false
  try {
    runMigrations(db, 0)
  } catch {
    threw = true
  }
  ok(threw, '升级失败了')
  ok(schemaVersion(db) === 0, '版本号没变')
  ok(!cols(db, 'paper_meta').includes('issns'), '失败前补上的列回滚了')
  db.close()
}

console.log(`库结构升级：全部通过，${n} 条断言`)
