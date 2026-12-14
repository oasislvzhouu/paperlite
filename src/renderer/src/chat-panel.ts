/** 与 AI 讨论论文的侧栏：回复流式显示，对话按论文保存，可以带着选中的原文提问 */
import './chat.css'
import { openAiSettings } from './ai-settings-view'
import { h } from './dom'
import { renderMarkdown } from './markdown'
import { paperContext } from './reader'
import type { ChatMessage, ChatSummary } from '../../shared/types'

const $ = <T extends HTMLElement>(sel: string): T => document.querySelector(sel) as T

const SUGGESTIONS = ['这篇论文要解决什么问题？用了什么方法？', '总结一下主要的结论和创新点', '这个方法的优点、局限和适用场景', '实验是怎么设计的？结果可靠吗？']
const NO_MODEL = '还没有配置模型。点书架右上角的「模型设置」添加一套之后再提问。'

let readingId = 0
let chatId: number | null = null
let chats: ChatSummary[] = []
/** 已经读过历史对话的论文 id（每篇只读一次） */
let loadedFor = 0
let streaming = false
let buffer = ''
let live: HTMLElement | null = null
let quote: string | null = null
let modelLabel = ''
let renderTimer = 0
/** 当前这篇论文的正文排好了没有（没排好之前提问带不上正文） */
let paperReady = false

const input = (): HTMLTextAreaElement => $('#chat-input')
const isOpen = (): boolean => !$('#chat-panel').hidden
const atBottom = (el: HTMLElement): boolean => el.scrollHeight - el.scrollTop - el.clientHeight < 80

/* ── 显示 ── */

function renderModel(): void {
  const el = $('#chat-model')
  el.replaceChildren()
  if (modelLabel) {
    el.textContent = modelLabel
    return
  }
  el.appendChild(h('span', { class: 'dim' }, '还没有配置模型 '))
  const b = h('button', { class: 'chat-link', type: 'button' }, '去设置')
  b.addEventListener('click', () => void openAiSettings())
  el.appendChild(b)
}

function autosize(): void {
  const t = input()
  t.style.height = 'auto'
  t.style.height = `${Math.min(160, t.scrollHeight)}px`
}

function setBusy(on: boolean): void {
  streaming = on
  $('#chat-send').hidden = on
  $('#chat-stop').hidden = !on
}

function scrollDown(force = false): void {
  const box = $('#chat-msgs')
  if (force || atBottom(box)) box.scrollTop = box.scrollHeight
}

/** 回复下面的两个小操作：复制、重新生成 */
function toolsOf(raw: string, canRegenerate: boolean): Node {
  const copy = h('button', { class: 'chat-tool', type: 'button', title: '复制这段回复' }, '复制')
  copy.addEventListener('click', () => {
    void navigator.clipboard?.writeText(raw)
    copy.textContent = '已复制'
    window.setTimeout(() => (copy.textContent = '复制'), 1500)
  })
  const box = h('div', { class: 'msg-tools' }, copy)
  if (canRegenerate) {
    const again = h('button', { class: 'chat-tool again', type: 'button', title: '让模型重新回答这个问题' }, '重新生成')
    again.addEventListener('click', () => void regenerate())
    box.appendChild(again)
  }
  return box
}

const userNode = (text: string): Node => h('div', { class: 'msg user' }, h('div', { class: 'bubble' }, text))

function assistantNode(md: string, canRegenerate: boolean, note?: string): Node {
  const body = h('div', { class: 'msg-body' }, renderMarkdown(md))
  if (note) body.appendChild(h('div', { class: 'msg-note' }, note))
  return h('div', { class: 'msg assistant' }, body, toolsOf(md, canRegenerate))
}

function failedNode(message: string, canRegenerate: boolean): Node {
  const box = h('div', { class: 'msg-tools' })
  if (canRegenerate) {
    const retry = h('button', { class: 'chat-tool again', type: 'button' }, '重试')
    retry.addEventListener('click', () => void regenerate())
    box.appendChild(retry)
  }
  return h('div', { class: 'msg assistant failed' }, h('div', { class: 'msg-body' }, h('p', { class: 'chat-error' }, `没有收到回复：${message}`)), box)
}

function emptyNode(): Node {
  const pick = (q: string): Node => {
    const b = h('button', { class: 'chat-suggest', type: 'button' }, q)
    b.addEventListener('click', () => void send(q))
    return b
  }
  return h(
    'div',
    { class: 'chat-empty' },
    h('p', { class: 'chat-empty-title' }, '想了解这篇论文的什么？'),
    h('div', { class: 'chat-suggests' }, ...SUGGESTIONS.map(pick)),
    h('p', { class: 'chat-empty-note' }, '提问时会把论文正文带给模型，回答以论文内容为准。在正文里选中一段文字，点「问 AI」，可以就那一段提问。')
  )
}

/** 画出整个消息区。list 为 null 表示论文还在载入 */
function renderMessages(list: ChatMessage[] | null): void {
  const box = $('#chat-msgs')
  live = null
  if (list === null) {
    box.replaceChildren(h('div', { class: 'chat-empty' }, h('p', { class: 'chat-wait' }, '正在载入这篇论文…')))
  } else if (list.length === 0) {
    box.replaceChildren(emptyNode())
    if (!modelLabel) box.querySelector('.chat-empty')?.appendChild(h('p', { class: 'chat-error' }, NO_MODEL))
  } else {
    const lastAi = list.map((m) => m.role).lastIndexOf('assistant')
    box.replaceChildren(
      ...list.map((m, i) =>
        m.role === 'user' ? userNode(m.content) : assistantNode(m.content, i === lastAi && i === list.length - 1)
      )
    )
  }
  scrollDown(true)
}

function renderHistory(): void {
  const box = $('#chat-history')
  if (box.hidden) return
  if (chats.length === 0) {
    box.replaceChildren(h('div', { class: 'hist-empty' }, '这篇论文还没有历史对话'))
    return
  }
  box.replaceChildren(
    ...chats.map((c) => {
      const pick = h('button', { class: 'hist-item' + (c.id === chatId ? ' on' : ''), type: 'button', title: c.title }, c.title)
      pick.addEventListener('click', () => void switchTo(c.id))
      const del = h('button', { class: 'hist-del', type: 'button', title: '删除这个对话' }, '✕')
      del.addEventListener('click', async () => {
        if (streaming && c.id === chatId) await window.paperlite.abortChat(c.id)
        await window.paperlite.deleteChat(c.id)
        if (c.id === chatId) chatId = null
        await loadChats()
      })
      return h('div', { class: 'hist-row' }, pick, del)
    })
  )
}

/* ── 数据 ── */

/** 只刷新历史对话列表，不动屏幕上的消息 */
async function refreshHistory(): Promise<void> {
  if (!readingId) return
  chats = await window.paperlite.listChats(readingId)
  loadedFor = readingId
  renderHistory()
}

async function showCurrent(): Promise<void> {
  renderMessages(chatId === null ? [] : await window.paperlite.listChatMessages(chatId))
}

async function loadChats(): Promise<void> {
  chats = await window.paperlite.listChats(readingId)
  loadedFor = readingId
  if (chatId !== null && !chats.some((c) => c.id === chatId)) chatId = null
  if (chatId === null && chats.length > 0) chatId = chats[0]!.id
  await showCurrent()
  renderHistory()
}

async function switchTo(id: number): Promise<void> {
  if (streaming && chatId !== null) await window.paperlite.abortChat(chatId)
  chatId = id
  $('#chat-history').hidden = true
  await showCurrent()
}

/* ── 收发 ── */

function startStream(): void {
  buffer = ''
  setBusy(true)
  const box = $('#chat-msgs')
  // 只撤掉引导用的空白面板；刚发出去的那条提问已经在下面了，不能一起清掉
  box.querySelector('.chat-empty')?.remove()
  // "重新生成"只跟着最后一条回复
  box.querySelectorAll('.msg-tools .again').forEach((b) => b.remove())
  const body = h('div', { class: 'msg-body' }, h('span', { class: 'chat-wait' }, '正在思考…'), h('span', { class: 'cursor' }))
  live = h('div', { class: 'msg assistant streaming' }, body)
  box.appendChild(live)
  scrollDown(true)
}

function paint(): void {
  renderTimer = 0
  if (!live) return
  const body = live.querySelector('.msg-body') as HTMLElement
  if (buffer) body.replaceChildren(renderMarkdown(buffer), h('span', { class: 'cursor' }))
  scrollDown()
}

/** 回复一段段来。攒一攒再重画：每来几个字就把整段 Markdown 重新排一遍太浪费 */
function onDelta(delta: string): void {
  buffer += delta
  if (!renderTimer) renderTimer = window.setTimeout(paint, 70)
}

/** 一轮问答收尾时手里的结果：正常的、出错的，或者什么都没有 */
type EndState = { assistant?: ChatMessage | null; stopped?: boolean; error?: string } | null

function endStream(result: EndState): void {
  if (!streaming) return
  clearTimeout(renderTimer)
  renderTimer = 0
  setBusy(false)
  let node: Node
  if (result && 'error' in result && result.error) node = failedNode(result.error, true)
  else if (result?.assistant?.content) node = assistantNode(result.assistant.content, true, result.stopped ? '（已停止生成，这是停止前输出的部分）' : undefined)
  else node = failedNode('模型没有返回内容。', true)
  if (live) live.replaceWith(node)
  else $('#chat-msgs').appendChild(node)
  live = null
  scrollDown()
}

async function send(text: string): Promise<void> {
  const question = text.trim()
  if (!question || streaming || !readingId || !paperReady) return
  if (!modelLabel) {
    const box = $('#chat-msgs')
    if (box.querySelector('.chat-empty')) box.querySelector('.chat-empty')?.appendChild(h('p', { class: 'chat-error' }, NO_MODEL))
    else box.appendChild(failedNode(NO_MODEL, false))
    return
  }
  let id = chatId
  if (id === null) {
    const c = await window.paperlite.createChat(readingId)
    chatId = id = c.id
    chats = [c, ...chats]
  }
  const content = quote ? `「引用」\n${quote}\n\n${question}` : question
  setQuote(null)
  $('#chat-msgs').appendChild(userNode(content))
  startStream()
  endStream(await window.paperlite.sendChat(id, content, paperContext(), 'send'))
  await refreshHistory()
}

/** 让模型重新回答最后一个问题（上一条回复或半截回复会被替换掉） */
async function regenerate(): Promise<void> {
  const id = chatId
  if (id === null || streaming) return
  const msgs = await window.paperlite.listChatMessages(id)
  if (![...msgs].reverse().some((m) => m.role === 'user')) return
  // 最后一条回复（包括没答出来的那一条）让位给新的
  $('#chat-msgs').querySelector(':scope > .msg.assistant:last-child')?.remove()
  startStream()
  endStream(await window.paperlite.sendChat(id, '', paperContext(), 'retry'))
  await refreshHistory()
}

function setQuote(text: string | null): void {
  quote = text
  const q = $('#chat-quote')
  q.hidden = !text
  if (text) q.querySelector('.chat-quote-text')!.textContent = text.length > 160 ? `${text.slice(0, 160)}…` : text
}

/* ── 开合 ── */

function close(): void {
  $('#chat-panel').hidden = true
  $('#reader').classList.remove('chat-open')
  $('#chat-btn').classList.remove('toggle-on')
  $('#chat-history').hidden = true
}

async function open(): Promise<void> {
  if (!$('#notes-panel').hidden) $('#notes-close')?.click()
  $('#chat-panel').hidden = false
  $('#reader').classList.add('chat-open')
  $('#chat-btn').classList.add('toggle-on')
  if (paperReady && readingId && loadedFor !== readingId && !streaming) await loadChats()
  // 面板开着就不能是空的（比如论文还在载入时点开的）
  if (!$('#chat-msgs').children.length) renderMessages(paperReady ? [] : null)
  input().focus()
}

/** 阅读器开始载入一篇论文：上一篇的对话先撤下来。面板开着的话显示"正在载入"，载入后接着用 */
export function chatPaperOpening(): void {
  if (streaming && chatId !== null) void window.paperlite.abortChat(chatId)
  paperReady = false
  chatId = null
  chats = []
  loadedFor = 0
  setBusy(false)
  setQuote(null)
  $('#chat-history').hidden = true
  if (isOpen()) renderMessages(null)
}

/** 这篇论文的正文排好了，可以就它讨论了 */
export function chatPaperOpened(id: number): void {
  readingId = id
  paperReady = true
  if (isOpen()) void open()
  else close()
}

export function initChatPanel(): void {
  $('#chat-btn').addEventListener('click', () => void (isOpen() ? close() : open()))
  $('#chat-close').addEventListener('click', close)
  $('#chat-new').addEventListener('click', async () => {
    if (streaming && chatId !== null) await window.paperlite.abortChat(chatId)
    chatId = null
    setBusy(false)
    renderMessages([])
    renderHistory()
    input().focus()
  })
  $('#chat-history-btn').addEventListener('click', () => {
    const box = $('#chat-history')
    box.hidden = !box.hidden
    renderHistory()
  })
  $('#chat-form').addEventListener('submit', (e) => {
    e.preventDefault()
    // 还在生成、或者论文还没载入完：这一条先不受理，输入框里的字留着，免得悄悄丢掉
    if (streaming || !paperReady) return
    const t = input().value
    input().value = ''
    autosize()
    void send(t)
  })
  $('#chat-stop').addEventListener('click', () => {
    if (chatId !== null) void window.paperlite.abortChat(chatId)
  })
  input().addEventListener('keydown', (e) => {
    // 输入法选字时按的 Enter 不是发送
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault()
      $('#chat-form').dispatchEvent(new Event('submit', { cancelable: true, bubbles: true }))
    }
  })
  input().addEventListener('input', autosize)
  $('#chat-quote .chat-quote-x').addEventListener('click', () => setQuote(null))

  // 选中正文后点「问 AI」：带着这段原文打开面板
  document.addEventListener('pl:ask-ai', (e) => {
    const text = String((e as CustomEvent<{ text?: string }>).detail?.text ?? '').trim()
    setQuote(text ? text.slice(0, 2000) : null)
    void open()
  })
  // 右侧一次只放一个侧栏
  document.addEventListener('pl:notes-open', close)

  window.paperlite.onChatDelta((d) => {
    if (d.chatId !== chatId) return
    if (d.error) endStream({ error: d.error })
    else if (!d.done) onDelta(d.delta)
  })
  // 消息里的外链交给系统浏览器
  $('#chat-panel').addEventListener('click', (e) => {
    const a = e.target instanceof Element ? e.target.closest('a[href]') : null
    if (!a) return
    e.preventDefault()
    void window.paperlite.openExternal((a as HTMLAnchorElement).href)
  })

  const loadModel = (): void => {
    window.paperlite.aiSettings().then(
      (s) => {
        const p = s.profiles.find((x) => x.id === s.chat && x.hasKey) ?? s.profiles.find((x) => x.hasKey)
        modelLabel = p ? `${p.name}，${p.model}` : ''
        renderModel()
      },
      () => {}
    )
  }
  loadModel()
  window.addEventListener('pl:ai-settings', loadModel)
}
