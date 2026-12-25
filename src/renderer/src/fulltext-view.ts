/** 全文检索窗口：在全部论文的正文里找词，点结果跳到那篇的那一页。
 *  索引在主进程后台建（ft-worker 取字 → FTS5），这里只发查询、画结果 */
import { h } from './dom'
import { openReader } from './reader'
import type { FtHit, FtResult, ShelfItem } from '../../shared/types'

let items: ShelfItem[] = []
let result: FtResult | null = null
let query = ''
let searching = false
let token = 0
let statusTimer: number | undefined

const TITLE_OF = (id: number): string => {
  const r = items.find((x) => x.id === id)
  return r ? r.meta?.title || r.title : `#${id}`
}

function ensureModal(): HTMLElement {
  let box = document.querySelector<HTMLElement>('#fulltext')
  if (box) return box
  box = h('div', { id: 'fulltext', hidden: true })
  const input = h<HTMLInputElement>('input', {
    id: 'ft-input',
    class: 'me-input',
    type: 'search',
    placeholder: '在全部论文的正文里搜：中文词、英文词都可以，多个词用空格隔开（都要有）',
    autocomplete: 'off',
    spellcheck: 'false'
  })
  let debounce = 0
  input.addEventListener('input', () => {
    clearTimeout(debounce)
    debounce = window.setTimeout(() => void runSearch(input.value), 350)
  })
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      clearTimeout(debounce)
      void runSearch(input.value)
    }
  })
  const inner = h('div', { class: 'xl-box wide', role: 'dialog', 'aria-modal': 'true' },
    h('button', { class: 'xl-close', type: 'button', title: '关闭' }, '✕'),
    h('h2', null, '全文检索'),
    input,
    h('div', { id: 'ft-status', class: 'xl-hint ft-status' }),
    h('div', { id: 'ft-results' }))
  box.appendChild(inner)
  document.body.appendChild(box)
  inner.querySelector('.xl-close')!.addEventListener('click', () => (box!.hidden = true))
  box.addEventListener('mousedown', (e) => {
    if (e.target === box) box.hidden = true
  })
  return box
}

function renderStatus(): void {
  const el = document.querySelector<HTMLElement>('#ft-status')
  if (!el || !result) return
  const r = result
  const parts: string[] = [`已建索引 ${r.indexed} / ${r.totalPapers} 篇`]
  if (r.building && r.progress) parts.push(`正在后台建立索引（${r.progress.done} / ${r.progress.total} 篇）…`)
  else if (r.indexed < r.totalPapers) parts.push('还有的论文没建索引，过一会儿会补上')
  el.replaceChildren(
    h('span', null, parts.join('；'))
  )
  const rebuild = h('button', { class: 'xl-link', type: 'button', style: 'margin-left:10px' }, '重建全部索引')
  rebuild.addEventListener('click', async () => {
    await window.paperlite.ftReindex()
    await pollStatus()
  })
  el.appendChild(rebuild)
}

function snippetNode(snippet: string, marks: Array<[number, number]>): Node {
  // 把重叠 / 相邻的标记合并
  const sorted = [...marks].sort((a, b) => a[0] - b[0])
  const merged: Array<[number, number]> = []
  for (const [s, e] of sorted) {
    const last = merged[merged.length - 1]
    if (last && s <= last[1]) last[1] = Math.max(last[1], e)
    else merged.push([s, e])
  }
  const parts: Node[] = []
  let at = 0
  for (const [s, e] of merged) {
    if (s > at) parts.push(document.createTextNode(snippet.slice(at, s)))
    parts.push(h('mark', null, snippet.slice(s, e)))
    at = e
  }
  if (at < snippet.length) parts.push(document.createTextNode(snippet.slice(at)))
  return h('span', { class: 'ft-snippet' }, ...parts)
}

function renderResults(): void {
  const box = document.querySelector<HTMLElement>('#ft-results')
  if (!box) return
  if (!result) {
    box.replaceChildren()
    return
  }
  const r = result
  if (!query.trim()) {
    box.replaceChildren(h('p', { class: 'xl-hint' }, '输入关键词开始搜。点一条结果会打开那篇论文并跳到对应页。'))
    return
  }
  if (r.hits.length === 0) {
    const noIndex = r.indexed === 0
    box.replaceChildren(
      h('p', { class: 'xl-hint' }, noIndex ? '全文索引还没建好，等后台建完再搜。' : `没有找到「${query.trim()}」${r.building ? '（后台还在建索引，可能还有论文没搜到）' : ''}。`)
    )
    return
  }
  // 按论文分组
  const groups = new Map<number, FtHit[]>()
  for (const hit of r.hits) {
    const list = groups.get(hit.readingId) ?? []
    list.push(hit)
    groups.set(hit.readingId, list)
  }
  const head = h('p', { class: 'xl-hint' }, `找到 ${r.total} 处${r.total > r.hits.length ? `（显示前 ${r.hits.length} 处）` : ''}，分布在 ${groups.size} 篇里`)
  const nodes: Node[] = [head]
  for (const [rid, hits] of groups) {
    const head2 = h('button', { class: 'ft-paper', type: 'button', title: '打开这篇论文' }, TITLE_OF(rid))
    head2.addEventListener('click', () => void openAt(rid, hits[0]!.page))
    nodes.push(h('div', { class: 'ft-group' }, head2,
      ...hits.slice(0, 12).map((hit) => {
        const row = h('button', { class: 'ft-hit', type: 'button', title: `打开第 ${hit.page} 页` },
          h('span', { class: 'ft-page' }, `第 ${hit.page} 页`),
          snippetNode(hit.snippet, hit.marks))
        row.addEventListener('click', () => void openAt(rid, hit.page))
        return row
      }),
      hits.length > 12 ? h('p', { class: 'xl-hint' }, `这篇还有 ${hits.length - 12} 处没列出`) : null))
  }
  box.replaceChildren(...nodes)
}

async function openAt(readingId: number, page: number): Promise<void> {
  const box = document.querySelector<HTMLElement>('#fulltext')
  if (box) box.hidden = true
  await openReader(readingId, { page })
}

async function runSearch(q: string): Promise<void> {
  query = q
  const my = ++token
  searching = true
  try {
    const res = await window.paperlite.ftSearch(query)
    if (my !== token) return
    result = res
  } catch (err) {
    if (my === token) result = null
    console.warn('[paperlite] 全文检索失败：', err)
  } finally {
    if (my === token) searching = false
  }
  if (my !== token) return
  renderStatus()
  renderResults()
}

async function pollStatus(): Promise<void> {
  clearTimeout(statusTimer)
  const box = document.querySelector<HTMLElement>('#fulltext')
  if (!box || box.hidden) return
  if (!query.trim()) {
    // 还没输入查询：也把索引状态显示出来
    try {
      result = await window.paperlite.ftStatus()
    } catch {
      /* 忽略 */
    }
    renderStatus()
    renderResults()
  }
  if (result?.building) statusTimer = window.setTimeout(() => void pollStatus(), 1500)
}

export async function openFulltext(): Promise<void> {
  const box = ensureModal()
  box.hidden = false
  items = await window.paperlite.listReadings().catch(() => [] as ShelfItem[])
  result = null
  const input = box.querySelector<HTMLInputElement>('#ft-input')!
  input.value = query
  renderResults()
  renderStatus()
  input.focus()
  input.select()
  await pollStatus()
  if (result && query.trim()) await runSearch(query)
}

export function initFulltext(): void {
  document.querySelector('#ft-btn')?.addEventListener('click', () => void openFulltext())
  window.addEventListener('keydown', (e) => {
    const box = document.querySelector<HTMLElement>('#fulltext')
    if (e.key === 'Escape' && box && !box.hidden) box.hidden = true
  })
}
