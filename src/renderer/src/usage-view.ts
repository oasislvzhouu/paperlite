/** 用量统计窗口：大模型每次调用的 tokens、耗时、成败，按时间段 / 用途 / 模型汇总；填了单价还算费用 */
import './usage.css'
import { h } from './dom'
import { showToast } from './shelf-view'
import type { UsageDay, UsageGroup, UsagePrices, UsageRange, UsageStats } from '../../shared/types'

const $ = <T extends HTMLElement>(sel: string): T => document.querySelector(sel) as T

const RANGES: Array<{ key: UsageRange; label: string }> = [
  { key: 'today', label: '今天' },
  { key: '7d', label: '近 7 天' },
  { key: '30d', label: '近 30 天' },
  { key: 'all', label: '全部' }
]

let range: UsageRange = '30d'
let stats: UsageStats | null = null
let loading = false
/** 清空要点两下：第一下只是把按钮变成"确认清空" */
let confirming = false
let confirmTimer = 0
/** 单价编辑区里的内容（可能是还没写完的数字串）；打开窗口时从主进程读一次，之后只在保存时提交 */
let priceDraft: Record<string, { input: string; cached: string; output: string }> = {}
let saveTimer = 0

const fmtInt = (n: number | null | undefined): string => (n === null || n === undefined ? '—' : n.toLocaleString('zh-CN'))
/** 金额：越大越粗，小额多留几位小数（¥0.0003 这种也要看得出不是 0） */
const fmtCost = (c: number | null): string => {
  if (c === null) return '—'
  if (c >= 1000) return `¥${Math.round(c).toLocaleString('zh-CN')}`
  if (c >= 1) return `¥${c.toFixed(2)}`
  if (c >= 0.01) return `¥${c.toFixed(3)}`
  return `¥${c.toFixed(4)}`
}
/** 表格里的大数写成"1.2 万" */
const fmtTokens = (n: number): string => (n >= 10000 ? `${(n / 10000).toFixed(n >= 100000 ? 0 : 1)} 万` : fmtInt(n))

const tile = (k: string, v: string, sub = ''): Node =>
  h('div', { class: 'us-tile' }, h('span', { class: 'us-tile-k' }, k), h('span', { class: 'us-tile-v' }, v), sub ? h('span', { class: 'us-tile-sub' }, sub) : null)

/** 每天的输入 / 输出柱子（纯 CSS，高度按这段时间里的最大值折算） */
function chart(days: UsageDay[]): Node | null {
  if (days.length < 2) return null
  const max = Math.max(1, ...days.map((d) => d.input + d.output))
  const every = Math.max(1, Math.ceil(days.length / 6))
  return h('div', { class: 'us-chart-wrap' },
    h('div', { class: 'us-legend' }, h('i', { class: 'us-sw us-in' }), '输入', h('i', { class: 'us-sw us-out' }), '输出'),
    h(
      'div',
      { class: 'us-chart' },
      ...days.map((d, i) =>
        h(
          'div',
          {
            class: 'us-col',
            title: `${d.day}：调用 ${d.calls} 次，输入 ${fmtInt(d.input)}、输出 ${fmtInt(d.output)} tokens${d.cost !== null ? `，约 ${fmtCost(d.cost)}` : ''}`
          },
          h('div', { class: 'us-bar' }, h('i', { class: 'us-in', style: `height:${(d.input / max) * 100}%` }), h('i', { class: 'us-out', style: `height:${(d.output / max) * 100}%` })),
          h('span', { class: 'us-col-label' }, i % every === 0 || i === days.length - 1 ? d.day.slice(5) : '')
        )
      )
    ))
}

function table(title: string, rows: UsageGroup[], withCost: boolean): Node {
  return h(
    'section',
    { class: 'us-sec' },
    h('h3', null, title),
    rows.length
      ? h(
          'table',
          { class: 'us-table' },
          h('thead', null, h('tr', null, h('th', null, ''), h('th', { class: 'num' }, '次数'), h('th', { class: 'num' }, '输入'), h('th', { class: 'num' }, '输出'), withCost ? h('th', { class: 'num' }, '费用') : null)),
          h(
            'tbody',
            null,
            ...rows.map((g) =>
              h(
                'tr',
                null,
                h('td', null, h('span', { class: 'us-name' }, g.label), g.sub ? h('span', { class: 'us-sub' }, g.sub) : null),
                h('td', { class: 'num' }, fmtInt(g.calls), g.failed ? h('span', { class: 'us-fail', title: '失败的调用也计一次，接口报了用量的同样算进 tokens' }, `（${g.failed} 失败）`) : null),
                h('td', { class: 'num' }, fmtTokens(g.input)),
                h('td', { class: 'num' }, fmtTokens(g.output)),
                withCost ? h('td', { class: 'num' }, fmtCost(g.cost)) : null
              )
            )
          )
        )
      : h('p', { class: 'us-empty' }, '这段时间里没有调用')
  )
}

function renderMain(): void {
  const body = $('#usage-main')
  const s = stats
  if (!s) {
    body.replaceChildren(h('p', { class: 'us-empty' }, loading ? '正在统计…' : '还没有统计数据。'))
    return
  }
  const t = s.totals
  const withCost = Object.keys(s.prices).length > 0
  const parts: Node[] = [
    h('div', { class: 'us-ranges' }, ...RANGES.map((r) => h('button', { class: `us-range${r.key === range ? ' on' : ''}`, type: 'button', 'data-range': r.key }, r.label)))
  ]
  if (t.calls === 0) {
    parts.push(
      h('p', { class: 'us-empty' }, range === 'all' ? '还没有调用过大模型。' : '这段时间里没有调用过大模型。'),
      foot()
    )
    body.replaceChildren(...parts)
    return
  }
  parts.push(
    h(
      'div',
      { class: 'us-tiles' },
      tile('调用', fmtInt(t.calls), t.failed ? `${t.failed} 次失败` : '全部成功'),
      tile('输入', fmtTokens(t.input), t.cacheRead + t.cacheWrite > 0 ? `另有缓存 ${fmtTokens(t.cacheRead + t.cacheWrite)}` : ''),
      tile('输出', fmtTokens(t.output)),
      tile('估算费用', fmtCost(t.cost), t.cost === null ? '在下面填单价后显示' : s.unpriced.length ? `不含没填单价的 ${s.unpriced.length} 个模型` : '按下面的单价')
    ),
    chart(s.byDay) ?? h('p', { class: 'us-hint' }, '只有今天有数据，画不成趋势。'),
    h('p', { class: 'us-hint' }, `tokens 是接口自己报的数；失败的调用也计一次。${t.unknown ? `有 ${t.unknown} 次接口没报用量，没算进 tokens。` : ''}`),
    h('div', { class: 'us-tables' }, table('按用途', s.byPurpose, withCost), table('按模型', s.byModel, withCost)),
    foot()
  )
  body.replaceChildren(...parts)
}

const foot = (): Node =>
  h(
    'div',
    { class: 'us-foot' },
    h('span', { class: 'us-hint' }, '只记这台电脑上的调用，从这一版开始的才有数据。'),
    h('button', { class: 'us-btn', id: 'usage-clear', type: 'button' }, '清空统计')
  )

/* ── 单价 ── */

type PriceKey = 'input' | 'cached' | 'output'
const PRICE_COLS: Array<{ key: PriceKey; label: string; hint: string }> = [
  { key: 'input', label: '输入', hint: '没命中缓存的输入' },
  { key: 'cached', label: '缓存命中', hint: '留空时按输入的单价算' },
  { key: 'output', label: '输出', hint: '' }
]

function renderPrices(): void {
  const s = stats
  if (!s) return
  const box = $('#usage-prices')
  const row = (model: string, head = false): Node =>
    h(
      'div',
      { class: `us-price-row${head ? ' head' : ''}` },
      h('span', { class: 'us-name', title: model }, model),
      ...PRICE_COLS.map((c) => {
        if (head) return h('span', { class: 'us-price-cell', title: c.hint }, c.label)
        const el = h<HTMLInputElement>('input', {
          class: 'us-price-input',
          type: 'number',
          min: '0',
          step: 'any',
          inputmode: 'decimal',
          placeholder: '—',
          'aria-label': `${model} ${c.label}单价`,
          value: priceDraft[model]?.[c.key] ?? ''
        })
        el.addEventListener('input', () => {
          priceDraft[model] ??= { input: '', cached: '', output: '' }
          priceDraft[model]![c.key] = el.value
          scheduleSave()
        })
        return h('span', { class: 'us-price-cell' }, el)
      })
    )
  box.replaceChildren(
    h(
      'section',
      { class: 'us-sec' },
      h('h3', null, '单价'),
      h('p', { class: 'us-hint' }, '单位：元 / 百万 tokens，按各家官网现价填。填了输入和输出两栏的模型才会算费用。'),
      s.priceModels.length
        ? h('div', { class: 'us-prices' }, row('', true), ...s.priceModels.map((m) => row(m)))
        : h('p', { class: 'us-empty' }, '还没有调用过，也没有配置模型。'),
      h('span', { class: 'us-save-state', id: 'usage-save-state' })
    )
  )
}

/** 空串表示没填，不提交；其余转不成数的也不提交 */
function scheduleSave(): void {
  clearTimeout(saveTimer)
  saveTimer = window.setTimeout(() => {
    const out: UsagePrices = {}
    for (const [model, v] of Object.entries(priceDraft)) {
      const num = (s: string): number | undefined => (s.trim() === '' || !Number.isFinite(Number(s)) || Number(s) < 0 ? undefined : Number(s))
      const input = num(v.input)
      const cached = num(v.cached)
      const output = num(v.output)
      if (input !== undefined || cached !== undefined || output !== undefined)
        out[model] = { ...(input !== undefined ? { input } : {}), ...(cached !== undefined ? { cached } : {}), ...(output !== undefined ? { output } : {}) }
    }
    const state = $('#usage-save-state')
    window.paperlite
      .usageSavePrices(out)
      .then(() => {
        state.textContent = '单价已保存'
        state.className = 'us-save-state ok'
        return refresh()
      })
      .catch((err) => {
        state.textContent = `单价保存失败：${err instanceof Error ? err.message : String(err)}`
        state.className = 'us-save-state bad'
      })
  }, 600)
}

/* ── 打开 / 关闭 ── */

async function refresh(): Promise<UsageStats | null> {
  loading = true
  renderMain()
  try {
    stats = await window.paperlite.usageStats(range)
  } catch (err) {
    stats = null
    console.warn('[paperlite] 读取用量统计失败：', err)
  } finally {
    loading = false
  }
  if (!stats) {
    $('#usage-main').replaceChildren(h('p', { class: 'us-empty' }, '用量统计读不出来，稍后再试。'))
    return null
  }
  renderMain()
  return stats
}

export async function openUsage(): Promise<void> {
  const box = $('#usage-stats')
  box.hidden = false
  confirming = false
  clearTimeout(confirmTimer)
  stats = null
  renderMain()
  const s = await refresh()
  // 单价编辑区只在打开时画一次：改时间段、保存单价后重画主区域，不会把正在输入的框冲掉
  if (s) {
    priceDraft = {}
    for (const [model, p] of Object.entries(s.prices))
      priceDraft[model] = { input: p.input !== undefined ? String(p.input) : '', cached: p.cached !== undefined ? String(p.cached) : '', output: p.output !== undefined ? String(p.output) : '' }
    renderPrices()
  }
  box.querySelector<HTMLElement>('.us-range.on')?.focus()
}

function close(): void {
  $('#usage-stats').hidden = true
}

export function initUsage(): void {
  $('#usage-btn').addEventListener('click', () => void openUsage())
  $('#usage-close').addEventListener('click', () => close())
  $('#usage-stats').addEventListener('mousedown', (e) => {
    if (e.target === $('#usage-stats')) close()
  })
  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !$('#usage-stats').hidden) close()
  })
  $('#usage-main').addEventListener('click', (e) => {
    const t = (e.target as HTMLElement).closest<HTMLElement>('[data-range]')
    if (t?.dataset.range) {
      range = t.dataset.range as UsageRange
      void refresh()
      return
    }
    const clear = (e.target as HTMLElement).closest<HTMLElement>('#usage-clear')
    if (!clear) return
    if (!confirming) {
      confirming = true
      clear.textContent = '再点一次确认清空'
      clear.classList.add('danger')
      confirmTimer = window.setTimeout(() => {
        confirming = false
        clear.textContent = '清空统计'
        clear.classList.remove('danger')
      }, 4000)
      return
    }
    confirming = false
    clearTimeout(confirmTimer)
    window.paperlite
      .usageClear()
      .then(() => refresh())
      .catch((err) => showToast(`清空失败：${err instanceof Error ? err.message : String(err)}`))
  })
}
