/** 查重与合并窗口：列出可能是同一篇的论文，选一篇保留，把别的合并进来。
 *  高亮的重新对位在渲染进程里做（先取出保留那篇的排版块，再按高亮文字找位置），其余在主进程。 */
import { h } from './dom'
import { extractBlocksForReading } from './reader'
import { refreshShelf, showToast } from './shelf-view'
import type { DupGroup, DupGroupItem, MovedHighlight } from '../../shared/types'

let groups: DupGroup[] = []
let loading = false
let working = false
/** 每组选中的"保留"条目 id */
const chosen = new Map<number, number>()
/** 正在处理的组 */
let busyGroup: number | null = null
let statusLine = ''

const fmtSize = (n: number): string => (n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`)

/* ── 高亮按文字重新对位（纯函数） ── */

interface BlockLike {
  kind?: string
  text: string
  html?: string
}

/** 把 HTML 片段变成纯文字（和阅读器里 p[data-bi] 的 textContent 一致：标签去掉、实体解开） */
function plainFromHtml(html: string): string {
  const el = document.createElement('div')
  el.innerHTML = html
  return el.textContent ?? ''
}

/** 在目标块里按文字找高亮的新位置。高亮文字是原篇里划出来的：先在块里直接找；
 *  找不到再去掉空白、转小写后找（版面不同时换行、空格会变）。找不到返回 null */
export function locateText(blocks: BlockLike[], text: string): { block_index: number; start: number; end: number } | null {
  const needle = (text ?? '').replace(/\s+/g, ' ').trim()
  if (!needle) return null
  // 直接找
  for (let bi = 0; bi < blocks.length; bi++) {
    const b = blocks[bi]!
    if (b.kind === 'image' || b.kind === 'table' || b.kind === 'formula') continue
    const p = b.html ? plainFromHtml(b.html) : b.text
    if (!p) continue
    const at = p.indexOf(needle)
    if (at >= 0) return { block_index: bi, start: at, end: at + needle.length }
  }
  // 去掉空白、转小写后找，再映射回原文偏移
  const normNeedle = needle.replace(/\s+/g, '').toLowerCase()
  if (!normNeedle) return null
  for (let bi = 0; bi < blocks.length; bi++) {
    const b = blocks[bi]!
    if (b.kind === 'image' || b.kind === 'table' || b.kind === 'formula') continue
    const p = b.html ? plainFromHtml(b.html) : b.text
    if (!p) continue
    let norm = ''
    const map: number[] = []
    for (let i = 0; i < p.length; i++) {
      const ch = p[i]!
      if (/\s/.test(ch) || ch === '\u00ad') continue
      const lower = ch.toLowerCase()
      for (let k = 0; k < lower.length; k++) {
        norm += lower[k]
        map.push(i)
      }
    }
    const at = norm.indexOf(normNeedle)
    if (at >= 0) {
      const start = map[at]!
      const end = map[at + normNeedle.length - 1]! + 1
      if (end > start) return { block_index: bi, start, end }
    }
  }
  return null
}

function ensureModal(): HTMLElement {
  let box = document.querySelector<HTMLElement>('#dups')
  if (box) return box
  box = h('div', { id: 'dups', hidden: true })
  const inner = h('div', { class: 'xl-box wide', role: 'dialog', 'aria-modal': 'true' },
    h('button', { class: 'xl-close', type: 'button', title: '关闭' }, '✕'),
    h('h2', null, '查重与合并'),
    h('p', { class: 'xl-hint' }, '找出可能是同一篇的论文：DOI 相同、标题一样，或标题很像且第一作者相同、年份相近。合并时保留选中的那篇：别的高亮按文字对到它上面，讨论、分类、标签、阅读记录和空着的出版信息并过来；合并完的原篇移进回收站，30 天内可以找回。'),
    h('div', { id: 'dups-body' }))
  box.appendChild(inner)
  document.body.appendChild(box)
  inner.querySelector('.xl-close')!.addEventListener('click', () => {
    if (!working) box!.hidden = true
  })
  box.addEventListener('mousedown', (e) => {
    if (e.target === box && !working) box.hidden = true
  })
  return box
}

function reasonText(g: DupGroup): string {
  return g.reason === 'doi' ? 'DOI 相同' : g.reason === 'title' ? '标题相同' : '标题很像、第一作者相同'
}

function itemRow(g: DupGroup, gi: number, it: DupGroupItem): HTMLElement {
  const input = h<HTMLInputElement>('input', { type: 'radio', name: `dup-${gi}`, checked: (chosen.get(gi) ?? g.suggest) === it.id, disabled: working })
  input.addEventListener('change', () => {
    chosen.set(gi, it.id)
  })
  const metaBits = [it.journal, it.year, it.pages ? `p.${it.pages}` : '', `${fmtSize(it.size_bytes)}`, it.page_count ? `${it.page_count} 页` : '', it.notes > 0 ? `${it.notes} 条笔记` : '', it.opened || it.last_page > 1 ? `读到第 ${it.last_page} 页` : '未读', it.doi ? `DOI ${it.doi}` : '']
    .filter(Boolean)
    .join(' · ')
  return h('label', { class: 'dp-item' }, input,
    h('div', { class: 'dp-item-main' },
      h('div', { class: 'dp-item-title', title: it.title }, it.title || '（没有标题）'),
      it.titleAlt ? h('div', { class: 'dp-item-alt' }, it.titleAlt) : null,
      h('div', { class: 'dp-item-meta' }, metaBits)),
    it.suggested ? h('span', { class: 'dp-badge' }, '建议保留') : null)
}

function render(): void {
  const box = document.querySelector<HTMLElement>('#dups')
  if (!box) return
  const body = box.querySelector<HTMLElement>('#dups-body')!
  if (loading) {
    body.replaceChildren(h('p', { class: 'xl-hint' }, '正在比对书架上的论文…'))
    return
  }
  if (groups.length === 0) {
    body.replaceChildren(
      h('p', { class: 'xl-hint' }, '没有发现重复的论文。'),
      h('div', { class: 'xl-foot' }, h('span', { class: 'xl-hint' }), h('button', { class: 'xl-btn', type: 'button', id: 'dups-close' }, '关闭'))
    )
    box.querySelector('#dups-close')?.addEventListener('click', () => (box.hidden = true))
    return
  }
  const nodes: Node[] = [h('p', { class: 'xl-hint' }, `找到 ${groups.length} 组可能是重复的论文。每组选一篇保留（默认选了建议保留的那篇），别的合并进来。`)]
  groups.forEach((g, gi) => {
    const keepId = chosen.get(gi) ?? g.suggest
    const others = g.items.filter((it) => it.id !== keepId)
    const busy = busyGroup === gi
    const btn = h<HTMLButtonElement>('button', { class: 'xl-btn primary', type: 'button', disabled: working }, busy ? '正在合并…' : `合并 ${others.length} 篇到选中的这篇`)
    btn.addEventListener('click', () => void mergeGroup(gi, keepId))
    nodes.push(
      h('div', { class: 'dp-group' },
        h('div', { class: 'dp-group-head' }, h('span', { class: 'dp-reason' }, `第 ${gi + 1} 组 · ${reasonText(g)}`), h('span', { class: 'xl-hint' }, `${g.items.length} 篇`)),
        ...g.items.map((it) => itemRow(g, gi, it)),
        h('div', { class: 'dp-actions' }, btn))
    )
  })
  if (statusLine) nodes.push(h('p', { class: 'xl-hint', id: 'dups-status' }, statusLine))
  nodes.push(
    h('div', { class: 'xl-foot' },
      h('span', { class: 'xl-hint' }, '合并后原篇在回收站里，后悔了可以放回来。'),
      h('button', { class: 'xl-btn', type: 'button', id: 'dups-rescan', disabled: working }, '重新查一次')))
  body.replaceChildren(...nodes)
  box.querySelector('#dups-rescan')?.addEventListener('click', () => void load())
}

async function load(): Promise<void> {
  loading = true
  statusLine = ''
  render()
  try {
    groups = await window.paperlite.findDuplicates()
    chosen.clear()
    for (let i = 0; i < groups.length; i++) chosen.set(i, groups[i]!.suggest)
  } catch (err) {
    console.warn('[paperlite] 查重失败：', err)
    groups = []
  } finally {
    loading = false
  }
  render()
}

async function mergeGroup(gi: number, keepId: number): Promise<void> {
  const g = groups[gi]
  if (!g || working) return
  const others = g.items.filter((it) => it.id !== keepId).map((it) => it.id)
  if (others.length === 0) return
  working = true
  busyGroup = gi
  statusLine = ''
  render()
  try {
    // 1) 取保留那篇的排版块（在渲染进程里做，用和阅读器同一条提取管线）
    statusLine = '正在取出保留那篇的排版…'
    const blocks = await extractBlocksForReading(keepId)
    const moved: MovedHighlight[] = []
    if (blocks) {
      statusLine = '正在给高亮重新对位…'
      for (const other of others) {
        let hls: Array<{ id: number; text: string }> = []
        try {
          hls = (await window.paperlite.listHighlights(other)) as Array<{ id: number; text: string }>
        } catch {
          hls = []
        }
        for (const hl of hls) {
          const at = locateText(blocks as unknown as BlockLike[], hl.text)
          if (at) moved.push({ hlId: hl.id, ...at })
        }
      }
    }
    // 2) 主进程合并
    const res = await window.paperlite.mergeReadings(keepId, others, moved)
    if (!res.ok) {
      statusLine = res.error ?? '合并失败'
      return
    }
    const parts = [`已合并：移过来 ${res.movedHighlights} 条高亮`]
    if (res.lostHighlights > 0) parts.push(`${res.lostHighlights} 条没对上（留在回收站的原篇里）`)
    if (res.movedChats > 0) parts.push(`讨论记录 ${res.movedChats} 条`)
    parts.push(`原篇 ${others.length} 篇已移进回收站`)
    showToast(parts.join('，'))
    await refreshShelf()
    // 重新查一遍（合并后各组的成员变了）
    await load()
  } catch (err) {
    statusLine = `合并失败：${err instanceof Error ? err.message : String(err)}`
  } finally {
    working = false
    busyGroup = null
    render()
  }
}

export async function openDuplicates(): Promise<void> {
  const box = ensureModal()
  box.hidden = false
  await load()
}

export function initDuplicates(): void {
  document.querySelector('#dups-btn')?.addEventListener('click', () => void openDuplicates())
  window.addEventListener('keydown', (e) => {
    const box = document.querySelector<HTMLElement>('#dups')
    if (e.key === 'Escape' && box && !box.hidden && !working) box.hidden = true
  })
}
