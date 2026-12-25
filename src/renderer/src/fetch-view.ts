/** 下载论文：给 DOI / 标题 / 链接 → 认出是哪篇 → 调「论文下载」系统下 PDF → 导入书架；
 *  或者把那套系统以前下过的论文直接导入。下载本身在主进程（fetcher.ts）和那套 Python 系统里，这里只收发。 */
import './fetch.css'
import { h } from './dom'
import { refreshShelf, showToast } from './shelf-view'
import type { FetchEvent, FetchItem, FetchStatus, HistoryEntry } from '../../shared/types'

const $ = <T extends HTMLElement>(sel: string): T => document.querySelector(sel) as T

const DB_NAMES: Record<string, string> = { springer: 'Springer', ieee: 'IEEE', sciencedirect: 'ScienceDirect', other: '其它来源' }

let tab: 'new' | 'history' = 'new'
let items: FetchItem[] = []
let checked = new Set<string>()
let status: FetchStatus | null = null
let history: HistoryEntry[] | null = null
let historyChecked = new Set<string>()
let historyLoading = false
let resolving = false
let running = false
/** 这次任务交出去的论文 id：有 id 没结果的算"排队中"，任务结束后算没下到 */
const started = new Set<string>()
/** 每篇的结果 */
const run = new Map<string, { status?: string; msg?: string; imported?: boolean }>()
let phase: 'start' | 'oa' | 'vpn' | null = null
let logs: string[] = []
let summary: string | null = null
let note = ''
/** 自动任务的时段里要点两下才开始下载 */
let warned = false
/** 下载设置里正在编辑的两项 */
let draft: { systemDir: string; python: string } | null = null

/* ── 骨架 ── */

function build(): void {
  $('#fetch-body').replaceChildren(
    h(
      'div',
      { class: 'fx-tabs' },
      h('button', { class: 'fx-tab', type: 'button', 'data-tab': 'new' }, '下载新的'),
      h('button', { class: 'fx-tab', type: 'button', 'data-tab': 'history' }, '导入已下载的')
    ),
    h(
      'div',
      { id: 'fetch-new' },
      h('textarea', {
        id: 'fetch-input',
        class: 'fx-textarea',
        rows: 5,
        spellcheck: 'false',
        placeholder:
          '每行一个 DOI、论文标题或链接，例如\n10.1016/j.ress.2025.110556\nhttps://ieeexplore.ieee.org/document/11424406\nHybrid learning framework for motor fault diagnosis'
      }),
      h(
        'div',
        { class: 'fx-row' },
        h('button', { class: 'fx-btn', type: 'button', 'data-act': 'resolve', id: 'fetch-resolve' }, '识别'),
        h('span', { class: 'fx-note', id: 'fetch-resolve-note' })
      ),
      h('p', { class: 'fx-hint' }, 'DOI 直接用；标题和链接会先到 OpenAlex / Crossref 查出是哪篇。认出来以后先看书架上有没有、以前下没下过，有的就不用再下了。'),
      h('div', { id: 'fetch-items' }),
      h('div', { id: 'fetch-run' })
    ),
    h('div', { id: 'fetch-history', hidden: true }),
    h('details', { class: 'fx-settings' }, h('summary', null, '下载设置'), h('div', { id: 'fetch-settings-body' }))
  )
  renderTabs()
  renderItems()
  renderRun()
  renderHistory()
  $('#fetch-settings-body').replaceChildren(h('p', { class: 'fx-hint' }, '正在检测…'))
  void refreshStatus()
}

const renderTabs = (): void => {
  for (const b of document.querySelectorAll<HTMLElement>('#fetch .fx-tab')) b.classList.toggle('on', b.dataset.tab === tab)
  $('#fetch-new').hidden = tab !== 'new'
  $('#fetch-history').hidden = tab !== 'history'
}

/* ── 下载新的 ── */

const baseName = (p: string): string => p.replace(/[\\/]+/g, '/').split('/').pop() ?? p

const stateText = (it: FetchItem): { text: string; cls: string; title?: string } => {
  if (it.state === 'unresolved') return { text: it.error ?? '认不出', cls: 'bad' }
  if (it.state === 'on_shelf') return { text: '已在书架', cls: 'dim' }
  const r = run.get(it.id)
  if (r?.status) return resultText(r.status, r.msg ?? '', r.imported)
  if (started.has(it.id)) return running ? { text: phase === 'vpn' ? '下载中…' : '排队中', cls: '' } : { text: '没有下到', cls: 'bad' }
  if (it.state === 'local') return { text: '下载目录里已有，直接导入', cls: 'ok' }
  return { text: it.tryOaFirst ? '开放获取，走公网下载' : '经学校 VPN 下载', cls: 'dim' }
}

/** 一眼看过去的一句；具体原因放在 title 里，鼠标停上去看 */
const resultText = (status: string, msg: string, imported?: boolean): { text: string; cls: string; title?: string } => {
  if (status === 'ok') return imported ? { text: '已导入书架', cls: 'ok' } : { text: '内容已在书架（重复）', cls: 'dim' }
  if (status === 'no_pdf') return { text: '仅摘要，全文拿不到', cls: 'bad', title: msg || undefined }
  if (status === 'rate_limited') return { text: '出版社反爬限制中，稍后再试', cls: 'bad', title: msg || undefined }
  if (status === 'unsupported') return { text: '这个来源不支持下载', cls: 'bad' }
  if (status === 'skipped') return { text: '已取消', cls: 'dim' }
  return { text: msg ? `失败：${msg}` : '失败', cls: 'bad' }
}

function renderItems(): void {
  const box = $('#fetch-items')
  if (!box) return
  if (items.length === 0) {
    box.replaceChildren()
    return
  }
  const selectable = items.filter((it) => it.state === 'ready' || it.state === 'local')
  box.replaceChildren(
    h(
      'div',
      { class: 'fx-list-head' },
      h('span', { class: 'fx-hint' }, `认出 ${items.length} 篇`),
      selectable.length > 1
        ? h('button', { class: 'fx-link', type: 'button', 'data-act': 'select-all' }, checked.size === selectable.length ? '都不选' : '全选')
        : null
    ),
    ...items.map((it) => {
      const st = stateText(it)
      const can = (it.state === 'ready' || it.state === 'local') && !running
      const meta = [it.journal, it.year, it.doi ?? (it.ident ? `#${it.ident}` : '')].filter(Boolean).join(' · ')
      return h(
        'div',
        { class: `fx-item${it.state === 'unresolved' ? ' off' : ''}` },
        h('input', { type: 'checkbox', 'data-id': it.id, checked: can && checked.has(it.id), disabled: !can }),
        h(
          'div',
          { class: 'fx-item-main' },
          h('div', { class: 'fx-item-title', title: it.title ?? it.line }, it.title ?? it.line),
          meta && meta !== (it.title ?? it.line) ? h('div', { class: 'fx-item-meta' }, meta) : null
        ),
        h('span', { class: 'fx-badges' }, h('span', { class: 'fx-badge' }, DB_NAMES[it.db] ?? it.db), it.oa ? h('span', { class: 'fx-badge oa' }, '开放获取') : null),
        h('span', { class: `fx-state ${st.cls}`, title: st.title }, st.text)
      )
    })
  )
}

async function resolve(): Promise<void> {
  if (resolving) return
  const lines = $<HTMLTextAreaElement>('#fetch-input')
    .value.split('\n')
    .map((l: string) => l.trim())
    .filter(Boolean)
  if (lines.length === 0) {
    $('#fetch-resolve-note').textContent = '先在上面粘贴 DOI、标题或链接，一行一篇'
    return
  }
  resolving = true
  started.clear()
  run.clear()
  summary = null
  warned = false
  $('#fetch-resolve').textContent = '识别中…'
  $('#fetch-resolve-note').textContent = `正在查 ${lines.length} 行…`
  try {
    items = await window.paperlite.fetchResolve(lines)
    checked = new Set(items.filter((it) => it.state === 'ready' || it.state === 'local').map((it) => it.id))
    const unresolved = items.filter((it) => it.state === 'unresolved').length
    $('#fetch-resolve-note').textContent = unresolved ? `有 ${unresolved} 行认不出，可以改一改再识别` : ''
  } catch (err) {
    items = []
    $('#fetch-resolve-note').textContent = `识别失败：${err instanceof Error ? err.message : String(err)}`
  } finally {
    resolving = false
    $('#fetch-resolve').textContent = '识别'
    renderItems()
    renderRun()
  }
}

async function start(): Promise<void> {
  const selected = items.filter((it) => checked.has(it.id))
  // 下载目录里已有的：不用下，直接导进来
  const locals = selected.filter((it) => it.state === 'local' && it.localPath)
  if (locals.length > 0) {
    const r = await window.paperlite.fetchImportPaths(locals.map((it) => it.localPath as string))
    const names = new Set(r.imported.map((x) => x.original_name))
    for (const it of locals) run.set(it.id, { status: 'ok', imported: names.has(baseName(it.localPath as string)) })
    if (r.imported.length > 0) void refreshShelf()
    if (r.invalid.length > 0) showToast(`${r.invalid.length} 个文件没能导入`)
  }
  const ready = selected.filter((it) => it.state === 'ready')
  if (ready.length === 0) {
    summary = locals.length > 0 ? `已导入下载目录里已有的 ${locals.length} 篇` : summary
    renderItems()
    renderRun()
    return
  }
  note = ''
  const st = await window.paperlite.fetchStatus()
  status = st
  if (!st.ok) note = st.problems.join('；')
  else if (st.busy) note = `${st.busyBy.join('；')}。同一时间只能有一个下载会话，等它跑完再来`
  else if (st.scheduleWarning && !warned) {
    warned = true
  } else {
    warned = false
    try {
      await window.paperlite.fetchStart(ready)
      running = true
      phase = 'start'
      logs = []
      summary = null
      for (const it of ready) {
        started.add(it.id)
        run.delete(it.id)
      }
    } catch (err) {
      note = err instanceof Error ? err.message : String(err)
    }
  }
  renderItems()
  renderRun()
}

function onEvent(e: FetchEvent): void {
  let imported = false
  if (e.type === 'phase') phase = e.phase ?? null
  else if (e.type === 'log' && e.msg) {
    logs.push(`${e.level === 'ERROR' ? '出错：' : ''}${e.msg}`)
    if (logs.length > 80) logs = logs.slice(-80)
  } else if (e.type === 'item' && e.id) {
    run.set(e.id, { status: e.status, msg: e.msg, imported: !!e.readingId })
    imported = !!e.readingId
  } else if (e.type === 'done') {
    running = false
    const got = [...run.values()].filter((r) => r.status === 'ok').length
    summary = e.stopped ? `已停止：下到 ${got} 篇` : `下载结束：${got} 篇下到了全文`
  } else if (e.type === 'fatal') {
    running = false
    summary = `下载程序没能继续：${e.msg ?? ''}`
  } else if (e.type === 'exit') {
    running = false
    summary = e.msg ?? '下载任务结束了'
  }
  if (!running) {
    // 任务已经结束：交出去却没报结果的，按取消处理
    for (const id of started) if (!run.has(id)) run.set(id, { status: 'skipped', msg: '' })
    started.clear()
    if (imported || e.type === 'done' || e.type === 'fatal' || e.type === 'exit') {
      const open = !$('#fetch').hidden
      if (!open && summary) showToast(summary)
      if (e.type === 'done' || e.type === 'fatal' || e.type === 'exit') void refreshShelf()
    }
  }
  renderItems()
  renderRun()
}

function renderRun(): void {
  const box = $('#fetch-run')
  if (!box) return
  const selected = items.filter((it) => checked.has(it.id) && (it.state === 'ready' || it.state === 'local'))
  const parts: Array<Node | null> = []
  if (running) {
    const done = [...started].filter((id) => run.has(id)).length
    parts.push(
      h(
        'div',
        { class: 'fx-progress' },
        h('span', { class: 'fx-progress-text' }, phase === 'vpn' ? '登录学校 VPN 并下载（登录约 2 分钟）…' : phase === 'oa' ? '找开放获取的副本…' : '准备中…'),
        h('span', { class: 'fx-progress-count' }, `${done} / ${started.size}`),
        h('button', { class: 'fx-btn danger', type: 'button', 'data-act': 'cancel' }, '停止')
      ),
      logs.length ? h('pre', { class: 'fx-log' }, logs.slice(-8).join('\n')) : null
    )
  } else {
    if (summary) parts.push(h('p', { class: `fx-summary${/没能继续|退出了/.test(summary) ? ' bad' : ''}` }, summary))
    if (note) parts.push(h('p', { class: 'fx-note bad' }, note))
    parts.push(
      h(
        'div',
        { class: 'fx-foot' },
        selected.length > 0
          ? h('button', { class: 'fx-btn primary', type: 'button', 'data-act': 'start' }, `下载并导入（${selected.length}）`)
          : items.length > 0
            ? h('span', { class: 'fx-hint' }, '勾选要下载的论文')
            : null,
        status?.scheduleWarning && !running
          ? h('span', { class: 'fx-warn' }, warned ? `${status.scheduleWarning}。这时登录会把自动任务挤掉线（同一账号只能有一个会话）。再点一次就开始` : `${status.scheduleWarning}，这时登录学校 VPN 可能把自动任务挤掉线`)
          : null
      )
    )
  }
  box.replaceChildren(...(parts.filter(Boolean) as Node[]))
}

/* ── 导入已下载的 ── */

async function loadHistory(): Promise<void> {
  if (historyLoading) return
  historyLoading = true
  renderHistory()
  try {
    history = await window.paperlite.fetchHistory(60)
  } catch (err) {
    history = []
    showToast(`读不到下载目录的记录：${err instanceof Error ? err.message : String(err)}`)
  } finally {
    historyLoading = false
  }
  renderHistory()
}

function renderHistory(): void {
  const box = $('#fetch-history')
  if (!box) return
  if (historyLoading || history === null) {
    box.replaceChildren(h('p', { class: 'fx-hint' }, '正在核对下载目录里的文件…'))
    return
  }
  const fresh = history.filter((x) => !x.inLibrary)
  const picked = fresh.filter((x) => historyChecked.has(x.path))
  box.replaceChildren(
    h(
      'div',
      { class: 'fx-list-head' },
      h('span', { class: 'fx-hint' }, `最近 60 天下载过 ${history.length} 篇，其中 ${fresh.length} 篇还没导入书架`),
      fresh.length > 0 ? h('button', { class: 'fx-link', type: 'button', 'data-act': 'hist-all' }, picked.length === fresh.length ? '都不选' : '全选') : null
    ),
    history.length === 0
      ? h('p', { class: 'fx-hint' }, '最近 60 天没有下载记录。每周自动下载和日报下载的论文都在这里。')
      : h(
          'div',
          { class: 'fx-list' },
          ...history.map((x) =>
            h(
              'div',
              { class: `fx-item${x.inLibrary ? ' off' : ''}` },
              h('input', { type: 'checkbox', 'data-hpath': x.path, checked: historyChecked.has(x.path), disabled: x.inLibrary }),
              h(
                'div',
                { class: 'fx-item-main' },
                h('div', { class: 'fx-item-title', title: x.title }, x.title),
                h('div', { class: 'fx-item-meta' }, [x.date, DB_NAMES[x.db] ?? x.db].filter(Boolean).join(' · '))
              ),
              x.inLibrary ? h('span', { class: 'fx-state dim' }, '已在书架') : null
            )
          )
        ),
    ...(fresh.length > 0
      ? [
          h(
            'div',
            { class: 'fx-foot' },
            h('button', { class: 'fx-btn primary', type: 'button', 'data-act': 'hist-import', disabled: picked.length === 0 }, `导入选中的 ${picked.length} 篇`)
          )
        ]
      : [])
  )
}

async function importHistory(): Promise<void> {
  const paths = (history ?? []).filter((x) => !x.inLibrary && historyChecked.has(x.path)).map((x) => x.path)
  if (paths.length === 0) return
  showToast(`正在导入 ${paths.length} 篇…`)
  const r = await window.paperlite.fetchImportPaths(paths)
  historyChecked.clear()
  showToast([r.imported.length ? `导入了 ${r.imported.length} 篇` : '', r.duplicates.length ? `${r.duplicates.length} 篇已经在书架上` : '', r.invalid.length ? `${r.invalid.length} 篇没能导入` : ''].filter(Boolean).join('；'))
  void refreshShelf()
  await loadHistory()
}

/* ── 设置 ── */

async function refreshStatus(): Promise<void> {
  status = await window.paperlite.fetchStatus()
  renderSettings()
  renderRun()
}

function renderSettings(): void {
  const box = $('#fetch-settings-body')
  if (!box) return
  if (!status) {
    box.replaceChildren(h('p', { class: 'fx-hint' }, '正在检测…'))
    return
  }
  draft ??= { systemDir: status.systemDir, python: status.python === 'python' ? '' : status.python }
  const dirInput = h<HTMLInputElement>('input', { class: 'fx-input', type: 'text', value: draft.systemDir, placeholder: '论文下载系统的目录' })
  dirInput.addEventListener('input', () => {
    if (draft) draft.systemDir = dirInput.value
  })
  const pyInput = h<HTMLInputElement>('input', { class: 'fx-input', type: 'text', value: draft.python, placeholder: '留空自动找' })
  pyInput.addEventListener('input', () => {
    if (draft) draft.python = pyInput.value
  })
  box.replaceChildren(
    h('p', { class: 'fx-hint' }, '下载靠本机那套「论文下载」系统（downloader.py，走学校 VPN）。VPN 账号密码只在它自己的 config.json 里，PaperLite 不保存。'),
    h('label', { class: 'fx-field' }, h('span', { class: 'fx-field-k' }, '系统目录'), dirInput),
    h('label', { class: 'fx-field' }, h('span', { class: 'fx-field-k' }, 'Python'), pyInput),
    h(
      'div',
      { class: 'fx-row' },
      h('button', { class: 'fx-btn', type: 'button', 'data-act': 'settings-save' }, '保存并检测'),
      h(
        'span',
        { class: `fx-note ${status.ok ? '' : 'bad'}` },
        status.ok ? `可用：${status.python}` : status.problems.join('；')
      )
    )
  )
}

/* ── 开关与事件 ── */

export async function openFetch(): Promise<void> {
  if (!$('#fetch-body').firstChild) build()
  $('#fetch').hidden = false
  renderItems()
  renderRun()
  if (tab === 'history') void loadHistory()
  else void refreshStatus()
}

/** 打开下载窗口，把这几行（DOI / 标题）填进去并立刻识别一遍。参考文献面板的"一键取全文"用 */
export async function openFetchWith(lines: string[]): Promise<void> {
  if (!$('#fetch-body').firstChild) build()
  const clean = [...new Set(lines.map((l) => l.trim()).filter(Boolean))]
  if (clean.length === 0) return
  tab = 'new'
  renderTabs()
  const ta = $('#fetch-input') as HTMLTextAreaElement
  ta.value = clean.join('\n')
  items = []
  checked = new Set()
  started.clear()
  run.clear()
  summary = null
  warned = false
  phase = null
  logs = []
  note = ''
  $('#fetch').hidden = false
  renderItems()
  renderRun()
  void refreshStatus()
  await resolve()
}

function close(): void {
  $('#fetch').hidden = true
}

export function initFetch(): void {
  $('#fetch-btn').addEventListener('click', () => void openFetch())
  $('#fetch-close').addEventListener('click', () => close())
  $('#fetch').addEventListener('mousedown', (e) => {
    if (e.target === $('#fetch')) close()
  })
  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !$('#fetch').hidden && $('#ai-settings').hidden && $('#usage-stats').hidden) close()
  })
  $('#fetch-body').addEventListener('click', (e) => {
    const tabBtn = (e.target as HTMLElement).closest<HTMLElement>('[data-tab]')
    if (tabBtn?.dataset.tab) {
      tab = tabBtn.dataset.tab === 'history' ? 'history' : 'new'
      renderTabs()
      if (tab === 'history' && history === null) void loadHistory()
      return
    }
    const btn = (e.target as HTMLElement).closest<HTMLElement>('[data-act]')
    if (!btn || (btn as HTMLButtonElement).disabled) return
    const act = btn.dataset.act
    if (act === 'resolve') void resolve()
    else if (act === 'start') void start()
    else if (act === 'cancel') {
      void window.paperlite.fetchCancel()
      const b = btn as HTMLButtonElement
      b.disabled = true
      b.textContent = '正在停止（做完手上这篇）…'
    } else if (act === 'select-all') {
      const selectable = items.filter((it) => it.state === 'ready' || it.state === 'local')
      if (checked.size === selectable.length) checked = new Set()
      else checked = new Set(selectable.map((it) => it.id))
      renderItems()
      renderRun()
    } else if (act === 'hist-all') {
      const fresh = (history ?? []).filter((x) => !x.inLibrary)
      historyChecked = pickedCount() === fresh.length ? new Set() : new Set(fresh.map((x) => x.path))
      renderHistory()
    } else if (act === 'hist-import') void importHistory()
    else if (act === 'settings-save') {
      if (!draft) return
      void window.paperlite
        .fetchSaveSettings({ systemDir: draft.systemDir, python: draft.python })
        .then((s) => {
          draft = { systemDir: s.systemDir, python: s.python }
          return refreshStatus()
        })
        .then(() => showToast(status?.ok ? '下载系统可用' : '有问题，看下面的说明'))
        .catch((err) => showToast(`保存失败：${err instanceof Error ? err.message : String(err)}`))
    }
  })
  $('#fetch-body').addEventListener('change', (e) => {
    const box = e.target as HTMLInputElement
    const id = box.dataset.id
    if (id) {
      if (box.checked) checked.add(id)
      else checked.delete(id)
      renderItems()
      renderRun()
      return
    }
    const p = box.dataset.hpath
    if (p) {
      if (box.checked) historyChecked.add(p)
      else historyChecked.delete(p)
      renderHistory()
    }
  })
  window.paperlite.onFetchEvent(onEvent)
  // 参考文献面板点了"下载全文"：把这几个 DOI / 标题填进去并自动识别
  window.addEventListener('pl:fetch-lines', (e) => {
    const lines = (e as CustomEvent<string[]>).detail
    if (Array.isArray(lines) && lines.length > 0) void openFetchWith(lines)
  })
}

const pickedCount = (): number => (history ?? []).filter((x) => !x.inLibrary && historyChecked.has(x.path)).length
