/**
 * Markdown → DOM，给 AI 讨论面板渲染回复用。
 *
 * 只认常用语法：标题、段落、列表、引用、表格、代码块、行内代码、粗体/斜体/删除线、链接。
 * 源码里的 HTML 一律当普通文字（全部走 textNode），不解析也不执行。
 * $…$ 与 $$…$$ 交给 KaTeX，渲染不了的原样显示源码。
 */
import katex from 'katex'

type Node = globalThis.Node

const FENCE = /^\s*(```|~~~)\s*([\w+-]*)\s*$/
const HEADING = /^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/
const HR = /^\s{0,3}([-*_])(\s*\1){2,}\s*$/
const QUOTE = /^\s{0,3}>\s?(.*)$/
const LIST = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/
const TABLE_SEP = /^\s*\|?\s*:?-{1,}:?\s*(\|\s*:?-{1,}:?\s*)*\|?\s*$/
const MATH_BLOCK = /^\s*\$\$(.*)\$\$\s*$/
const TASK = /^\[( |x|X)\]\s+(.*)$/

// 各分支按出现先后匹配；成对符号要求内侧紧贴非空白，免得把 "5 * 3 * 2"、"a_b_c" 之类当成强调
const INLINE = new RegExp(
  [
    '(`[^`\\n]+`)',
    '(\\$\\$(?=\\S)[^$\\n]+?\\$\\$)',
    '(\\$(?!\\s)[^$\\n]+?(?<!\\s)\\$)',
    '(!?)\\[([^\\]\\n]*)\\]\\(([^)\\s]+)(?:\\s+"[^"]*")?\\)',
    '(\\*\\*(?=\\S)[^*\\n]+?(?<!\\s)\\*\\*)',
    '(~~(?!\\s)[^~\\n]+?(?<!\\s)~~)',
    '(\\*(?!\\s)[^*\\n]+?(?<!\\s)\\*)',
    '((?<![\\w\\\\])_(?!\\s)[^_\\n]+?(?<!\\s)_(?![\\w]))'
  ].join('|'),
  'g'
)
const M = { code: 1, mathD: 2, mathI: 3, img: 4, linkText: 5, linkUrl: 6, strong: 7, strike: 8, emA: 9, emU: 10 }

const el = <T extends HTMLElement = HTMLElement>(tag: string, cls?: string): T => {
  const e = document.createElement(tag) as T
  if (cls) e.className = cls
  return e
}

/** 模型有时把公式写成 \(…\) 和 \[…\]，换成 KaTeX 认的形式 */
export const normalizeMath = (s: string): string =>
  s
    .replace(/\\\(([\s\S]+?)\\\)/g, (_, tex: string) => `$${tex}$`)
    .replace(/\\\[([\s\S]+?)\\\]/g, (_, tex: string) => `$$${tex}$$`)

const mathNode = (tex: string, display: boolean): Node => {
  const wrap = el(display ? 'div' : 'span', display ? 'md-math' : 'md-math-i')
  try {
    wrap.innerHTML = katex.renderToString(tex.trim(), { throwOnError: false, displayMode: display, output: 'htmlAndMathml' })
  } catch {
    wrap.textContent = tex
    wrap.classList.add('md-math-raw')
  }
  return wrap
}

const safeHref = (url: string): string | null => {
  const u = url.trim()
  return /^(https?:|mailto:)/i.test(u) ? u : null
}

/** 把一段行内 Markdown 渲染进 parent（递归调用各用各的正则实例，免得 lastIndex 互相干扰） */
export function renderInline(src: string, parent: HTMLElement): void {
  const re = new RegExp(INLINE.source, 'g')
  let last = 0
  for (let m = re.exec(src); m; m = re.exec(src)) {
    if (m.index > last) addText(parent, src.slice(last, m.index))
    const whole = m[0] ?? ''
    if (m[M.code] !== undefined) {
      const c = el('code', 'md-code')
      c.textContent = (m[M.code] ?? '').slice(1, -1)
      parent.appendChild(c)
    } else if (m[M.mathD] !== undefined) parent.appendChild(mathNode(whole.slice(2, -2), true))
    else if (m[M.mathI] !== undefined) {
      const t = (m[M.mathI] ?? '').slice(1, -1)
      parent.appendChild(mathNode(t, false))
    } else if (m[M.linkUrl] !== undefined) {
      const href = safeHref(m[M.linkUrl] ?? '')
      if (m[M.img] === '!') {
        if (href) {
          const img = el<HTMLImageElement>('img', 'md-img')
          img.alt = m[M.linkText] ?? ''
          img.src = href
          img.loading = 'lazy'
          parent.appendChild(img)
        } else parent.appendChild(document.createTextNode(whole))
      } else {
        const a = el<HTMLAnchorElement>('a', 'md-link')
        if (href) {
          a.href = href
          renderInline(m[M.linkText] ?? '', a)
        } else a.textContent = m[M.linkText] ?? ''
        parent.appendChild(a)
      }
    } else if (m[M.strong] !== undefined) renderInline((m[M.strong] ?? '').slice(2, -2), parent.appendChild(el('strong')))
    else if (m[M.strike] !== undefined) renderInline((m[M.strike] ?? '').slice(2, -2), parent.appendChild(el('s')))
    else if (m[M.emA] !== undefined) renderInline((m[M.emA] ?? '').slice(1, -1), parent.appendChild(el('em')))
    else if (m[M.emU] !== undefined) renderInline((m[M.emU] ?? '').slice(1, -1), parent.appendChild(el('em')))
    last = m.index + whole.length
  }
  if (last < src.length) addText(parent, src.slice(last))
}

/** 往 parent 里加一段纯文字，其中的换行渲染成换行 */
const addText = (parent: HTMLElement, s: string): void => {
  const parts = s.split('\n')
  parts.forEach((part, i) => {
    if (i > 0) parent.appendChild(document.createElement('br'))
    if (part) parent.appendChild(document.createTextNode(part))
  })
}

const startsBlock = (line: string, next: string | undefined): boolean =>
  FENCE.test(line) || HEADING.test(line) || HR.test(line) || QUOTE.test(line) || LIST.test(line) || MATH_BLOCK.test(line) || /^\s*\$\$\s*$/.test(line) || (!!next && line.includes('|') && TABLE_SEP.test(next))

const splitRow = (line: string): string[] => {
  const t = line.trim().replace(/^\|/, '').replace(/\|$/, '')
  return t.split('|').map((c) => c.trim())
}

/** 渲染 [from, to) 这一段块级内容 */
function renderBlocks(lines: string[], from: number, to: number, parent: HTMLElement): void {
  let i = from
  while (i < to) {
    const line = lines[i] ?? ''
    const next = i + 1 < to ? lines[i + 1] : undefined

    if (!line.trim()) {
      i++
      continue
    }

    const fence = FENCE.exec(line)
    if (fence) {
      const body: string[] = []
      i++
      while (i < to && !/^\s*(```|~~~)\s*$/.test(lines[i] ?? '')) body.push(lines[i++] ?? '')
      i++
      const pre = el('pre', 'md-pre')
      const lang = fence[2] ?? ''
      if (lang) pre.dataset['lang'] = lang
      const code = el('code')
      code.textContent = body.join('\n')
      pre.appendChild(code)
      parent.appendChild(pre)
      continue
    }

    const heading = HEADING.exec(line)
    if (heading) {
      const h = el('h' + (heading[1] ?? '#').length)
      renderInline(heading[2] ?? '', h)
      parent.appendChild(h)
      i++
      continue
    }

    if (HR.test(line)) {
      parent.appendChild(el('hr'))
      i++
      continue
    }

    if (QUOTE.test(line)) {
      const inner: string[] = []
      while (i < to && QUOTE.test(lines[i] ?? '')) inner.push(QUOTE.exec(lines[i++] ?? '')?.[1] ?? '')
      renderBlocks(inner, 0, inner.length, parent.appendChild(el('blockquote', 'md-quote')))
      continue
    }

    const math = MATH_BLOCK.exec(line)
    if (math) {
      parent.appendChild(mathNode(math[1] ?? '', true))
      i++
      continue
    }
    if (/^\s*\$\$\s*$/.test(line)) {
      const body: string[] = []
      i++
      while (i < to && !/^\s*\$\$\s*$/.test(lines[i] ?? '')) body.push(lines[i++] ?? '')
      i++
      parent.appendChild(mathNode(body.join('\n'), true))
      continue
    }

    if (next !== undefined && line.includes('|') && TABLE_SEP.test(next)) {
      const head = splitRow(line)
      const aligns = splitRow(next).map((c) => (/^:-/.test(c) ? 'left' : /-:$/.test(c) ? 'right' : 'center'))
      const table = el('table', 'md-table')
      const thead = el('thead')
      const trh = el('tr')
      head.forEach((c, k) => {
        const th = el('th')
        th.textContent = c
        if (aligns[k]) th.style.textAlign = aligns[k] ?? ''
        trh.appendChild(th)
      })
      thead.appendChild(trh)
      table.appendChild(thead)
      const tbody = el('tbody')
      i += 2
      while (i < to && (lines[i] ?? '').includes('|') && (lines[i] ?? '').trim()) {
        const tr = el('tr')
        splitRow(lines[i] ?? '').forEach((c, k) => {
          const td = el('td')
          if (aligns[k]) td.style.textAlign = aligns[k] ?? ''
          renderInline(c, td)
          tr.appendChild(td)
        })
        tbody.appendChild(tr)
        i++
      }
      table.appendChild(tbody)
      parent.appendChild(table)
      continue
    }

    if (LIST.test(line)) {
      const [list, ni] = parseList(lines, i, to)
      parent.appendChild(list)
      i = ni
      continue
    }

    const body: string[] = [line]
    i++
    while (i < to && (lines[i] ?? '').trim() && !startsBlock(lines[i] ?? '', i + 1 < to ? lines[i + 1] : undefined)) {
      body.push(lines[i] ?? '')
      i++
    }
    const p = el('p')
    // 段落里的各行不拼成一句：换行交给行内渲染，保留成换行（模型常用单个换行分段）
    renderInline(body.join('\n'), p)
    parent.appendChild(p)
  }
}

/** 从第 i 行起解析一个列表（含嵌套），返回列表元素和结束后的行号 */
function parseList(lines: string[], i: number, to: number): [HTMLElement, number] {
  const first = LIST.exec(lines[i] ?? '')!
  const ordered = /\d/.test(first[2] ?? '')
  const baseIndent = (first[1] ?? '').length
  const list = el(ordered ? 'ol' : 'ul', 'md-list')
  let item: HTMLElement | null = null
  while (i < to) {
    const line = lines[i] ?? ''
    const m = LIST.exec(line)
    if (m) {
      const indent = (m[1] ?? '').length
      if (indent > baseIndent) {
        const [sub, ni] = parseList(lines, i, to)
        ;(item ?? list).appendChild(sub)
        i = ni
        continue
      }
      if (indent < baseIndent) break
      item = el('li')
      let text = m[3] ?? ''
      const task = TASK.exec(text)
      if (task) {
        const box = el<HTMLInputElement>('input', 'md-task')
        box.type = 'checkbox'
        box.disabled = true
        box.checked = (task[1] ?? '') !== ' '
        item.appendChild(box)
        item.classList.add('md-item-task')
        text = task[2] ?? ''
      }
      renderInline(text, item)
      list.appendChild(item)
      i++
      continue
    }
    // 缩进的续行并入当前条目
    if (line.trim() && /^\s{2,}\S/.test(line) && item) {
      item.appendChild(document.createTextNode(' '))
      renderInline(line.trim(), item)
      i++
      continue
    }
    break
  }
  return [list, i]
}

/** 把 Markdown 渲染成一个 div.md */
export function renderMarkdown(src: string): HTMLElement {
  const root = el('div', 'md')
  const lines = normalizeMath(src).replace(/\r\n?/g, '\n').split('\n')
  renderBlocks(lines, 0, lines.length, root)
  return root
}
