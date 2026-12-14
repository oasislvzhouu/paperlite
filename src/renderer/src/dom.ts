/** 建 DOM 的小工具：标题、期刊名这些内容来自联网接口和模型，一律走 textContent，不拼 HTML */

export type Kid = Node | string | number | Kid[] | null | undefined | false
export type Attrs = Record<string, string | number | boolean | null | undefined> | null | undefined
export type Point = { x: number; y: number }

export function h<T extends HTMLElement = HTMLElement>(tag: string, attrs: Attrs = {}, ...kids: Kid[]): T {
  const e = document.createElement(tag) as T
  for (const [k, v] of Object.entries(attrs ?? {})) {
    if (v === undefined || v === null || v === false) continue
    if (k === 'class') e.className = String(v)
    else if (v === true) e.setAttribute(k, '')
    else e.setAttribute(k, String(v))
  }
  addAll(e, kids)
  return e
}

function addAll(e: HTMLElement, kids: Kid[]): void {
  for (const kid of kids) {
    if (kid === null || kid === undefined || kid === false) continue
    if (Array.isArray(kid)) addAll(e, kid)
    else e.append(typeof kid === 'number' ? String(kid) : kid)
  }
}

/** 鼠标停一会儿才触发；移开时若进了 keep() 指的元素就不收起（比如从卡片移进悬停卡） */
export function hoverDelay(
  target: HTMLElement,
  onShow: () => void,
  onHide: () => void,
  opts: { show?: number; hide?: number; keep?: () => Element | null } = {}
): void {
  let timer = 0
  let shown = false
  const cancel = (): void => {
    clearTimeout(timer)
    timer = 0
  }
  const hideNow = (): void => {
    cancel()
    if (shown) {
      shown = false
      onHide()
    }
  }
  // 鼠标从目标移进 keep() 指的元素（比如从卡片移进简介卡）时不能收起：把本目标的控制器挂到那个元素上，
  // 由那里的一对监听统一处理（同一个元素只挂一次）
  let keepBound = false
  const bindKeep = (): void => {
    const keepEl = opts.keep?.()
    if (!keepEl) return
    ;(keepEl as HTMLElement & { __hover?: { cancel(): void; hide(): void } }).__hover = { cancel, hide: hideNow }
    if (keepBound) return
    keepBound = true
    const ctl = keepEl as HTMLElement & { __hover?: { cancel(): void; hide(): void } }
    keepEl.addEventListener('mouseenter', () => ctl.__hover?.cancel())
    keepEl.addEventListener('mouseleave', () => {
      cancel()
      timer = window.setTimeout(hideNow, opts.hide ?? 140)
    })
  }
  target.addEventListener('mouseenter', () => {
    cancel()
    if (!shown)
      timer = window.setTimeout(() => {
        shown = true
        bindKeep()
        onShow()
      }, opts.show ?? 240)
  })
  target.addEventListener('mouseleave', (e) => {
    cancel()
    const keep = opts.keep?.()
    if (keep && e.relatedTarget instanceof Node && keep.contains(e.relatedTarget)) return
    timer = window.setTimeout(hideNow, opts.hide ?? 140)
  })
  target.addEventListener('focusout', (e: FocusEvent) => {
    if (e.relatedTarget instanceof Node && target.contains(e.relatedTarget)) return
    hideNow()
  })
}
