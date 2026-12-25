/** 手动编辑论文信息：从卡片菜单打开。只把改动过的字段提交上去（它们会被锁定，以后联网重查时不覆盖）；
 *  已经锁定的字段旁边有「已改」，点一下可以解锁。 */
import { h } from './dom'
import type { MetaEdit, MetaField, PaperMeta, PubType, ShelfItem } from '../../shared/types'

interface FieldDef {
  key: MetaField
  label: string
  kind: 'input' | 'textarea' | 'select'
  wide?: boolean
  rows?: number
  placeholder?: string
}

const PUB_TYPES: Array<[PubType, string]> = [
  ['journal', '期刊论文 [J]'],
  ['conference', '会议论文 [C]'],
  ['preprint', '预印本 [A/OL]'],
  ['thesis', '学位论文 [D]'],
  ['book', '专著 [M]'],
  ['chapter', '专著章节 [M]'],
  ['report', '报告 [R]'],
  ['software', '软件 [CP]'],
  ['webpage', '网页 [EB/OL]'],
  ['other', '其它 [Z]']
]

const FIELDS: FieldDef[] = [
  { key: 'title', label: '英文标题（原文标题）', kind: 'input', wide: true },
  { key: 'title_zh', label: '中文标题', kind: 'input' },
  { key: 'title_en', label: '英文标题', kind: 'input' },
  { key: 'authors', label: '作者（一行一个，或 "姓, 名"）', kind: 'textarea', rows: 3, wide: true },
  { key: 'pub_type', label: '文献类型', kind: 'select' },
  { key: 'journal', label: '期刊 / 会议 / 学位授予单位所在刊物名', kind: 'input' },
  { key: 'year', label: '年份', kind: 'input' },
  { key: 'pub_date', label: '完整出版日期（2025-03-14）', kind: 'input' },
  { key: 'volume', label: '卷', kind: 'input' },
  { key: 'issue', label: '期', kind: 'input' },
  { key: 'pages', label: '页码 / 文章号', kind: 'input' },
  { key: 'doi', label: 'DOI', kind: 'input' },
  { key: 'publisher', label: '出版社 / 学位授予单位', kind: 'input' },
  { key: 'url', label: '网址', kind: 'input' },
  { key: 'keywords', label: '关键词（逗号分隔）', kind: 'input', wide: true },
  { key: 'abstract', label: '摘要', kind: 'textarea', rows: 3, wide: true },
  { key: 'remarks', label: '备注', kind: 'textarea', rows: 3, wide: true }
]

/** 界面上显示的初始值 */
function valueOf(meta: PaperMeta | null, key: MetaField): string {
  const m = meta as unknown as Record<string, unknown> | null
  const v = m?.[key]
  if (v === null || v === undefined) return ''
  if (Array.isArray(v)) return key === 'keywords' ? v.join('、') : v.join('\n')
  return String(v)
}

/** 把输入框里的字变成提交值 */
function parseValue(key: MetaField, raw: string): string | string[] | null {
  const s = raw.trim()
  if (key === 'authors') {
    const list = s.split(/\r?\n/).map((x) => x.replace(/\s+/g, ' ').trim()).filter(Boolean)
    return list.length > 0 ? list : null
  }
  if (key === 'keywords') {
    const list = s.split(/[,，、;；\n]+/).map((x) => x.trim()).filter(Boolean)
    return list.length > 0 ? list : null
  }
  return s || null
}

let onSavedCb: (() => Promise<void> | void) | null = null

function ensureModal(): HTMLElement {
  let box = document.querySelector<HTMLElement>('#meta-edit')
  if (box) return box
  box = h('div', { id: 'meta-edit', hidden: true })
  const inner = h('div', { class: 'xl-box wide', role: 'dialog', 'aria-modal': 'true' },
    h('button', { class: 'xl-close', type: 'button', title: '关闭' }, '✕'),
    h('h2', null, '编辑论文信息'),
    h('p', { class: 'xl-hint' }, '只保存改动过的字段。改过的字段会被锁定，以后「重新获取论文信息」时不会被联网结果覆盖；点字段旁的「已改」可以解锁。'),
    h('div', { id: 'meta-edit-body' }))
  box.appendChild(inner)
  document.body.appendChild(box)
  const close = (): void => {
    box!.hidden = true
  }
  inner.querySelector('.xl-close')!.addEventListener('click', close)
  box.addEventListener('mousedown', (e) => {
    if (e.target === box) close()
  })
  return box
}

export function openMetaEdit(r: ShelfItem, onSaved: () => Promise<void> | void): void {
  onSavedCb = onSaved
  const box = ensureModal()
  const meta = r.meta
  const edited = new Set<MetaField>((meta?.edited ?? []) as MetaField[])
  const unlock = new Set<MetaField>()
  const inputs = new Map<MetaField, HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>()
  const originals = new Map<MetaField, string>()
  const locks = new Map<MetaField, HTMLElement>()

  const grid = h('div', { class: 'me-grid' })
  for (const f of FIELDS) {
    const init = f.key === 'pub_type' ? (meta?.pub_type ?? '') : valueOf(meta, f.key)
    originals.set(f.key, init)
    const label = h('label', { class: 'me-label' }, f.label)
    const lockBadge = h('span', { class: 'me-lock' })
    const lockBtn = h<HTMLButtonElement>('button', { class: 'me-unlock', type: 'button', hidden: true, title: '不再锁定：以后联网重查时可以覆盖这个字段' }, '已改 ✕')
    lockBtn.addEventListener('click', () => {
      unlock.add(f.key)
      lockBtn.hidden = true
      lockBadge.textContent = ''
    })
    locks.set(f.key, lockBtn)
    if (edited.has(f.key)) lockBtn.hidden = false
    label.append(lockBadge, lockBtn)

    let input: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement
    if (f.kind === 'textarea') {
      input = h<HTMLTextAreaElement>('textarea', { class: 'me-textarea', rows: f.rows ?? 2, spellcheck: 'false' })
      input.value = init
    } else if (f.kind === 'select') {
      const sel = h<HTMLSelectElement>('select', { class: 'me-select' })
      sel.appendChild(h('option', { value: '' }, '（没设）'))
      for (const [v, label2] of PUB_TYPES) sel.appendChild(h('option', { value: v }, label2))
      sel.value = PUB_TYPES.some(([v]) => v === init) ? init : ''
      input = sel
    } else {
      input = h<HTMLInputElement>('input', { class: 'me-input', type: 'text', spellcheck: 'false', placeholder: f.placeholder ?? '' })
      input.value = init
    }
    inputs.set(f.key, input)
    grid.appendChild(h('div', { class: `me-field${f.wide ? ' wide' : ''}` }, label, input))
  }

  const saveBtn = h<HTMLButtonElement>('button', { class: 'xl-btn primary', type: 'button' }, '保存')
  const cancelBtn = h<HTMLButtonElement>('button', { class: 'xl-btn', type: 'button' }, '取消')
  const foot = h('div', { class: 'xl-foot' }, h('span', { class: 'xl-hint', id: 'meta-edit-note' }, ''), cancelBtn, saveBtn)

  const close = (): void => {
    box.hidden = true
  }
  cancelBtn.addEventListener('click', close)
  saveBtn.addEventListener('click', async () => {
    const edits: MetaEdit = {}
    for (const f of FIELDS) {
      const now = (inputs.get(f.key)?.value ?? '').trim()
      if (f.key === 'pub_type') {
        if (now !== originals.get(f.key)) (edits as Record<string, unknown>)[f.key] = now || null
      } else if (f.key === 'authors' || f.key === 'keywords') {
        // 多行 / 逗号写法不同但内容一样的不算改动
        const norm = (s: string): string => parseValue(f.key, s) ? (parseValue(f.key, s) as string[]).join('\n') : ''
        if (norm(now) !== norm(originals.get(f.key) ?? '')) (edits as Record<string, unknown>)[f.key] = parseValue(f.key, now)
      } else if (now !== originals.get(f.key)) {
        (edits as Record<string, unknown>)[f.key] = parseValue(f.key, now)
      }
    }
    if (unlock.size > 0) edits.unlock = [...unlock]
    if (Object.keys(edits).length === 0) {
      close()
      return
    }
    saveBtn.disabled = true
    try {
      const res = await window.paperlite.saveMetaEdit(r.id, edits)
      if (!res) {
        ;(document.querySelector('#meta-edit-note') as HTMLElement).textContent = '保存失败：这篇论文可能已经不在书架上了'
        return
      }
      close()
      await onSavedCb?.()
    } catch (err) {
      ;(document.querySelector('#meta-edit-note') as HTMLElement).textContent = `保存失败：${err instanceof Error ? err.message : String(err)}`
    } finally {
      saveBtn.disabled = false
    }
  })

  ;(document.querySelector('#meta-edit-body') as HTMLElement).replaceChildren(grid, foot)
  box.hidden = false
  inputs.get('title')?.focus()
}

/* 窗口开着的时候 Esc 关闭、点外面关闭 */
export function initMetaEdit(): void {
  window.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return
    const box = document.querySelector<HTMLElement>('#meta-edit')
    if (box && !box.hidden) box.hidden = true
  })
  window.addEventListener('mousedown', (e) => {
    const box = document.querySelector<HTMLElement>('#meta-edit')
    if (box && !box.hidden && e.target === box) box.hidden = true
  })
}
