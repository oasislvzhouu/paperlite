/**
 * 大模型用量统计：每次调用记一行——用途、模型、输入 / 输出 / 缓存的 tokens、耗时、成败。
 * tokens 取接口自己报的 usage，不自己估算；只存本地，移出书架也不清（它是账户层面的消耗）。
 */
import { ipcMain } from 'electron'
import type { UsageDay, UsageGroup, UsagePrices, UsageRange, UsageStats, UsageTotals } from '../shared/types'
import { getDb } from './db'
import { PROVIDER_NAMES, loadSettings, validPrices, saveSettings } from './settings'

export const USAGE_PURPOSES = ['translate', 'title', 'summary', 'chat', 'formula', 'explain', 'page', 'test'] as const
export type UsagePurpose = (typeof USAGE_PURPOSES)[number]

export const PURPOSE_NAMES: Record<string, string> = {
  translate: '段落翻译',
  title: '标题翻译',
  summary: '论文简介',
  chat: 'AI 讨论',
  formula: '公式识别',
  explain: '图表与公式解释',
  page: '整页公式解析',
  test: '连接测试'
}

export interface UsageInput {
  purpose: UsagePurpose
  provider: string
  model: string
  /** 没命中缓存的输入 tokens；接口没报用量时为 null */
  input?: number | null
  output?: number | null
  cacheRead?: number | null
  cacheWrite?: number | null
  ms?: number | null
  ok: boolean
  error?: string | null
}

/** 本地日期 "2026-12-24"：按天汇总、"今天 / 近 7 天"都按用户所在的时区算 */
const localDay = (d: Date): string =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`

const num = (v: number | null | undefined): number | null => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.round(v) : null)

/** 记一次调用。统计是顺手做的事，不能因为它把正经调用带崩 */
export function recordUsage(u: UsageInput): void {
  try {
    getDb()
      .prepare(
        `INSERT INTO llm_usage (at, day, purpose, provider, model, input_tokens, output_tokens, cache_read, cache_write, ms, ok, error)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        new Date().toISOString(),
        localDay(new Date()),
        u.purpose,
        u.provider,
        u.model,
        num(u.input),
        num(u.output),
        num(u.cacheRead) ?? 0,
        num(u.cacheWrite) ?? 0,
        typeof u.ms === 'number' ? Math.max(0, Math.round(u.ms)) : null,
        u.ok ? 1 : 0,
        u.ok ? null : (u.error ?? '').replace(/\s+/g, ' ').trim().slice(0, 200) || null
      )
  } catch (err) {
    console.warn('[paperlite-usage] 记录用量失败：', String(err).slice(0, 120))
  }
}

/* ── 汇总 ── */

interface RawGroup {
  purpose: string
  provider: string
  model: string
  calls: number
  failed: number
  unknown: number
  input: number | null
  output: number | null
  cacheRead: number | null
  cacheWrite: number | null
  ms: number | null
}

/** 一组调用的费用：输入、缓存命中、输出分别按单价算；这个模型没填全输入和输出的单价就是 null */
const costOf = (g: { model: string; input: number | null; output: number | null; cacheRead: number | null; cacheWrite: number | null }, prices: UsagePrices): number | null => {
  const p = prices[g.model]
  if (!p || p.input === undefined || p.output === undefined) return null
  const per = (tokens: number | null, unit: number): number => ((tokens ?? 0) * unit) / 1_000_000
  return per(g.input, p.input) + per(g.cacheRead, p.cached ?? p.input) + per(g.cacheWrite, p.input) + per(g.output, p.output)
}

const priced = (model: string, prices: UsagePrices): boolean => {
  const p = prices[model]
  return !!p && p.input !== undefined && p.output !== undefined
}

const empty = (): UsageTotals => ({ calls: 0, failed: 0, unknown: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: null })

const add = (t: UsageTotals, g: RawGroup, cost: number | null): UsageTotals => {
  t.calls += g.calls
  t.failed += g.failed
  t.unknown += g.unknown
  t.input += g.input ?? 0
  t.output += g.output ?? 0
  t.cacheRead += g.cacheRead ?? 0
  t.cacheWrite += g.cacheWrite ?? 0
  if (cost !== null) t.cost = (t.cost ?? 0) + cost
  return t
}

const RANGES: Record<UsageRange, { days: number | null; label: string }> = {
  today: { days: 1, label: '今天' },
  '7d': { days: 7, label: '近 7 天' },
  '30d': { days: 30, label: '近 30 天' },
  // 全部：趋势图只画最近 60 天，数字仍是全部的
  all: { days: null, label: '全部' }
}

const sinceDay = (days: number | null): string | null => {
  if (days === null) return null
  const d = new Date()
  d.setDate(d.getDate() - (days - 1))
  return localDay(d)
}

export function usageStats(range: UsageRange): UsageStats {
  const db = getDb()
  const since = sinceDay(RANGES[range].days)
  const prices = loadSettings().prices
  const rows = db
    .prepare(
      `SELECT purpose, provider, model, COUNT(*) AS calls, SUM(1 - ok) AS failed, SUM(input_tokens IS NULL) AS unknown,
              SUM(input_tokens) AS input, SUM(output_tokens) AS output, SUM(cache_read) AS cacheRead,
              SUM(cache_write) AS cacheWrite, SUM(ms) AS ms
       FROM llm_usage WHERE (? IS NULL OR day >= ?)
       GROUP BY purpose, provider, model`
    )
    .all(since, since) as RawGroup[]

  const totals = empty()
  const byPurposeMap = new Map<string, RawGroup[]>()
  const byModelMap = new Map<string, RawGroup[]>()
  const unpriced = new Set<string>()
  for (const g of rows) {
    add(totals, g, costOf(g, prices))
    push(byPurposeMap, g.purpose, g)
    push(byModelMap, `${g.provider}|${g.model}`, g)
    // 没成功过的模型（比如填错的模型名）不催人填单价
    if (g.calls > g.failed && !priced(g.model, prices)) unpriced.add(g.model)
  }

  const fold = (map: Map<string, RawGroup[]>, label: (g: RawGroup) => string, sub: (g: RawGroup) => string | undefined): UsageGroup[] =>
    [...map.entries()]
      .map(([key, list]) => {
        const t = empty()
        for (const g of list) add(t, g, costOf(g, prices))
        const first = list[0] as RawGroup
        return { ...t, key, label: label(first), sub: sub(first) }
      })
      .sort((a, b) => b.calls - a.calls || b.input + b.output - (a.input + a.output))

  interface RawDay {
    day: string
    model: string
    calls: number
    input: number | null
    output: number | null
    cacheRead: number | null
    cacheWrite: number | null
  }
  const dayRows = db
    .prepare(
      `SELECT day, model, COUNT(*) AS calls, SUM(input_tokens) AS input, SUM(output_tokens) AS output,
              SUM(cache_read) AS cacheRead, SUM(cache_write) AS cacheWrite
       FROM llm_usage WHERE (? IS NULL OR day >= ?) AND day >= ?
       GROUP BY day, model ORDER BY day`
    )
    .all(since, since, since ?? sinceDay(60)) as RawDay[]

  const dayMap = new Map<string, UsageDay>()
  for (const r of dayRows) {
    const d = dayMap.get(r.day) ?? { day: r.day, calls: 0, input: 0, output: 0, cost: null }
    d.calls += r.calls
    d.input += r.input ?? 0
    d.output += r.output ?? 0
    const c = costOf(r, prices)
    if (c !== null) d.cost = (d.cost ?? 0) + c
    dayMap.set(r.day, d)
  }
  // 今天 / 近 7 天 / 近 30 天：没有调用的日子也占一格，图才是连续的
  const days = RANGES[range].days
  const byDay: UsageDay[] = days
    ? Array.from({ length: days }, (_, i) => {
        const d = new Date()
        d.setDate(d.getDate() - (days - 1 - i))
        return dayMap.get(localDay(d)) ?? { day: localDay(d), calls: 0, input: 0, output: 0, cost: null }
      })
    : [...dayMap.values()].sort((a, b) => (a.day < b.day ? -1 : 1))

  // 单价编辑区：调用成功过的（不限时间段）+ 当前配置的模型
  const models = new Set<string>((db.prepare('SELECT DISTINCT model FROM llm_usage WHERE ok = 1').all() as Array<{ model: string }>).map((r) => r.model))
  const s = loadSettings()
  for (const p of s.assistant.profiles) if (p.model) models.add(p.model)
  if (s.llm.model) models.add(s.llm.model)

  return {
    range,
    days: byDay.filter((d) => d.calls > 0).length,
    totals,
    byPurpose: fold(byPurposeMap, (g) => PURPOSE_NAMES[g.purpose] ?? g.purpose, () => undefined),
    byModel: fold(byModelMap, (g) => g.model, (g) => PROVIDER_NAMES[g.provider] ?? g.provider),
    byDay,
    prices,
    unpriced: [...unpriced].sort(),
    priceModels: [...models].sort()
  }
}

const push = <T>(map: Map<string, T[]>, key: string, v: T): void => {
  const list = map.get(key)
  if (list) list.push(v)
  else map.set(key, [v])
}

export function clearUsage(): void {
  getDb().prepare('DELETE FROM llm_usage').run()
}

/** 保存单价（整份替换）：只动 prices 这一节，别的设置原样保留 */
export function savePrices(prices: unknown): UsagePrices {
  const s = loadSettings()
  s.prices = validPrices(prices)
  saveSettings(s)
  return s.prices
}

export function registerUsageIpc(): void {
  ipcMain.handle('usage:stats', (_e, range: UsageRange = '30d'): UsageStats => usageStats(RANGES[range] ? range : '30d'))
  ipcMain.handle('usage:clear', (): boolean => {
    clearUsage()
    return true
  })
  ipcMain.handle('usage:prices:save', (_e, prices: unknown): UsagePrices => savePrices(prices))
}
