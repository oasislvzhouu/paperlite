/** 阅读统计窗口：每天读了多少、读得最多的论文。数据来自 reading_log（阅读器每分钟结算一次 + Zotero 历史迁移） */
import { h } from './dom'
import { openReader } from './reader'
import type { ReadingRange, ReadingStats } from '../../shared/types'

let range: ReadingRange = '30d'
let stats: ReadingStats | null = null
let loading = false
let token = 0

const fmtDur = (sec: number): string => {
  const s = Math.max(0, Math.round(sec))
  if (s < 60) return `${s} 秒`
  const m = Math.round(s / 60)
  if (m < 60) return `${m} 分钟`
  const hh = Math.floor(m / 60)
  const mm = m % 60
  return mm > 0 ? `${hh} 小时 ${mm} 分` : `${hh} 小时`
}

const shortDay = (d: string): string => `${Number(d.slice(5, 7))}/${Number(d.slice(8, 10))}`

function ensureModal(): HTMLElement {
  let box = document.querySelector<HTMLElement>('#read-stats')
  if (box) return box
  box = h('div', { id: 'read-stats', hidden: true })
  const inner = h('div', { class: 'xl-box wide', role: 'dialog', 'aria-modal': 'true' },
    h('button', { class: 'xl-close', type: 'button', title: '关闭' }, '✕'),
    h('h2', null, '阅读统计'),
    h('div', { class: 'xl-tabs', id: 'rs-tabs' },
      h('button', { class: 'xl-tab', type: 'button', 'data-range': '7d' }, '近 7 天'),
      h('button', { class: 'xl-tab', type: 'button', 'data-range': '30d' }, '近 30 天'),
      h('button', { class: 'xl-tab', type: 'button', 'data-range': 'all' }, '全部')),
    h('div', { id: 'rs-body' }))
  box.appendChild(inner)
  document.body.appendChild(box)
  inner.querySelector('.xl-close')!.addEventListener('click', () => (box!.hidden = true))
  box.addEventListener('mousedown', (e) => {
    if (e.target === box) box.hidden = true
  })
  inner.querySelector('#rs-tabs')!.addEventListener('click', (e) => {
    const b = (e.target as HTMLElement).closest<HTMLElement>('[data-range]')
    if (!b?.dataset.range) return
    range = b.dataset.range as ReadingRange
    void load()
  })
  return box
}

function render(): void {
  const box = document.querySelector<HTMLElement>('#read-stats')
  if (!box) return
  for (const b of box.querySelectorAll<HTMLElement>('.xl-tab')) b.classList.toggle('on', b.dataset.range === range)
  const body = box.querySelector<HTMLElement>('#rs-body')!
  if (loading && !stats) {
    body.replaceChildren(h('p', { class: 'xl-hint' }, '正在统计…'))
    return
  }
  if (!stats) {
    body.replaceChildren(h('p', { class: 'xl-hint bad' }, '阅读统计读不出来，稍后再试。'))
    return
  }
  const s = stats
  const days = s.byDay.length
  const perDay = s.activeDays > 0 ? s.totalSeconds / (range === 'all' ? s.activeDays : Math.max(1, days)) : 0
  const card = (label: string, value: string, sub = ''): Node =>
    h('div', { class: 'rs-card' }, h('div', { class: 'rs-card-v' }, value), h('div', { class: 'rs-card-k' }, label), sub ? h('div', { class: 'rs-card-sub' }, sub) : null)

  const max = Math.max(1, ...s.byDay.map((d) => d.seconds))
  const colW = days > 40 ? 10 : days > 14 ? 16 : 26
  const chart = h('div', { class: 'rs-chart', style: `--cw:${colW}px` },
    ...s.byDay.map((d) => {
      const pct = Math.round((d.seconds / max) * 100)
      return h('div', { class: `rs-col${d.seconds > 0 ? ' has' : ''}`, title: `${d.day}：${d.seconds > 0 ? fmtDur(d.seconds) : '没有记录'}` },
        h('i', { style: `height:${Math.max(d.seconds > 0 ? 6 : 0, pct)}%` }))
    }))
  const axis = h('div', { class: 'rs-axis', style: `--cw:${colW}px` },
    ...s.byDay.map((d, i) => h('span', null, i === 0 || i === days - 1 || d.day.endsWith('-01') || (days <= 14 && i % 2 === 0) || (i === Math.floor(days / 2)) ? shortDay(d.day) : '')))

  const topMax = Math.max(1, ...s.byPaper.map((p) => p.seconds))
  const top = s.byPaper.length > 0
    ? h('div', { class: 'rs-top' },
        h('h3', null, '读得最多的论文'),
        ...s.byPaper.slice(0, 10).map((p) => {
          const row = h('button', { class: 'rs-top-row', type: 'button', title: '打开这篇' },
            h('span', { class: 'rs-top-bar' }, h('i', { style: `width:${Math.max(4, Math.round((p.seconds / topMax) * 100))}%` })),
            h('span', { class: 'rs-top-title' }, p.title),
            h('span', { class: 'rs-top-time' }, fmtDur(p.seconds)))
          row.addEventListener('click', () => {
            box.hidden = true
            void openReader(p.readingId)
          })
          return row
        }))
    : null

  const empty = s.totalSeconds === 0 && s.byPaper.length === 0
  body.replaceChildren(
    h('div', { class: 'rs-cards' },
      card('这段时间读的', fmtDur(s.totalSeconds)),
      card('阅读天数', `${s.activeDays} 天`),
      card('日均', s.activeDays > 0 ? fmtDur(perDay) : '—'),
      card('读过的论文', `${s.papers} 篇`)),
    empty
      ? h('p', { class: 'xl-hint rs-empty' }, '这段时间还没有阅读记录。打开一篇论文读上一会儿，这里就会有数了。')
      : h('div', { class: 'rs-days' },
          h('h3', null, s.truncated ? '每天读了多少（只画最近 60 天）' : '每天读了多少'),
          chart, axis),
    ...(top ? [top] : []),
    h('p', { class: 'xl-hint rs-total' }, `全部时间累计：${fmtDur(s.allTimeSeconds)}。阅读器里打开论文时计时，窗口看不见的时候不计；从 Zotero 搬来的历史（Chartero 插件记的）也算在内。`)
  )
}

async function load(): Promise<void> {
  const my = ++token
  loading = true
  if (!stats) render()
  try {
    const s = await window.paperlite.readingStats(range)
    if (my !== token) return
    stats = s
  } catch (err) {
    console.warn('[paperlite] 读取阅读统计失败：', err)
    if (my === token) stats = null
  } finally {
    if (my === token) loading = false
  }
  if (my === token) render()
}

export async function openReadingStats(): Promise<void> {
  const box = ensureModal()
  box.hidden = false
  stats = null
  await load()
}

export function initReadingStats(): void {
  document.querySelector('#read-stats-btn')?.addEventListener('click', () => void openReadingStats())
  window.addEventListener('keydown', (e) => {
    const box = document.querySelector<HTMLElement>('#read-stats')
    if (e.key === 'Escape' && box && !box.hidden) box.hidden = true
  })
}
