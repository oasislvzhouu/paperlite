/** 阅读统计：reading_log 里每天每篇的阅读秒数。阅读器结算时长时写、从 Zotero 搬来的历史也在这里 */
import { getDb } from './db'
import type { ReadingDay, ReadingRange, ReadingStats, ReadingTopPaper } from '../shared/types'

/** 本地日期 YYYY-MM-DD（按电脑所在时区，不是 UTC） */
export function localDay(d: Date = new Date()): string {
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${d.getFullYear()}-${m}-${day}`
}

/** 加一笔阅读时长（秒）。同一天同一篇累加 */
export function addReadSeconds(readingId: number, seconds: number, day: string = localDay()): void {
  const sec = Math.round(seconds)
  if (!Number.isFinite(sec) || sec <= 0) return
  getDb()
    .prepare(
      `INSERT INTO reading_log (day, reading_id, seconds) VALUES (?, ?, ?)
       ON CONFLICT(day, reading_id) DO UPDATE SET seconds = seconds + excluded.seconds`
    )
    .run(day, readingId, sec)
}

const shiftDay = (day: string, delta: number): string => {
  const [y, m, d] = day.split('-').map(Number)
  const dt = new Date(y ?? 1970, (m ?? 1) - 1, (d ?? 1) + delta)
  return localDay(dt)
}

const DAYS_MS = 86_400_000

export function readingStats(range: ReadingRange): ReadingStats {
  const db = getDb()
  const today = localDay()
  const allTime = (db.prepare('SELECT COALESCE(SUM(seconds), 0) AS s FROM reading_log').get() as { s: number }).s
  let from: string | null = null
  let span = 0
  if (range === '7d') span = 7
  else if (range === '30d') span = 30
  if (span > 0) from = shiftDay(today, -(span - 1))
  const where = from ? 'WHERE l.day >= ?' : ''
  const args = from ? [from] : []

  const rows = db
    .prepare(`SELECT l.day AS day, SUM(l.seconds) AS seconds FROM reading_log l JOIN readings r ON r.id = l.reading_id
              ${where ? where + ' AND' : 'WHERE'} r.deleted_at IS NULL GROUP BY l.day ORDER BY l.day`)
    .all(...args) as ReadingDay[]
  const map = new Map(rows.map((r) => [r.day, r.seconds]))

  // 每一天都列出来（没读的日子是 0）。"全部"只画最近 60 天
  let first = from
  let truncated = false
  if (!first) {
    const minRow = db.prepare('SELECT MIN(day) AS d FROM reading_log').get() as { d: string | null }
    first = minRow.d ?? today
    const sixty = shiftDay(today, -59)
    if (first < sixty) {
      first = sixty
      truncated = true
    }
  }
  const byDay: ReadingDay[] = []
  for (let d = first; d <= today; d = shiftDay(d, 1)) byDay.push({ day: d, seconds: map.get(d) ?? 0 })

  const top = db
    .prepare(
      `SELECT l.reading_id AS readingId, COALESCE(m.title, r.title) AS title, SUM(l.seconds) AS seconds
       FROM reading_log l JOIN readings r ON r.id = l.reading_id LEFT JOIN paper_meta m ON m.reading_id = r.id
       ${where ? where + ' AND' : 'WHERE'} r.deleted_at IS NULL
       GROUP BY l.reading_id ORDER BY seconds DESC LIMIT 20`
    )
    .all(...args) as ReadingTopPaper[]
  const agg = db
    .prepare(
      `SELECT COUNT(DISTINCT l.day) AS days, COUNT(DISTINCT l.reading_id) AS papers, COALESCE(SUM(l.seconds), 0) AS total
       FROM reading_log l JOIN readings r ON r.id = l.reading_id ${where ? where + ' AND' : 'WHERE'} r.deleted_at IS NULL`
    )
    .get(...args) as { days: number; papers: number; total: number }
  return {
    range,
    totalSeconds: agg.total,
    activeDays: agg.days,
    papers: agg.papers,
    byDay,
    byPaper: top,
    allTimeSeconds: allTime,
    truncated
  }
}

export { DAYS_MS }
