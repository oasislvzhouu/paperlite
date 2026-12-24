/** 与 AI 讨论论文：讨论记录存本地库，回复经 IPC 流式推给发起的那个窗口 */
import { BrowserWindow, ipcMain } from 'electron'
import type { ChatDelta, ChatMessage, ChatSendResult, ChatSummary } from '../shared/types'
import { aiChat, type AiMessage } from './ai'
import { appendMessage, createChat, deleteChat, listChats, listMessages, truncateAfter } from './shelf'

const SYSTEM_PROMPT = `你是论文阅读助手，正在和读者讨论同一篇论文。论文的题目、出处和正文放在 <paper> 标签里（正文可能被截断）。
回答要求：
- 用读者提问所用的语言回答（默认中文）；专业术语第一次出现时在括号里给出英文原词。
- 紧扣论文内容。论文里没有的信息要明说"论文中没有提到"，不要编造数据、结论或参考文献。
- 先给结论，再给依据，能对应到具体章节时点出来。可以用 Markdown 的列表、表格，公式用 LaTeX（行内 $…$，独立成行 $$…$$）。
- 读者用「引用」标出一段原文时，针对那段原文回答。`

/** 带上的历史消息条数（一问一答算两条） */
const HISTORY = 24
/** 论文正文最多带这么多字符 */
const CONTEXT_LIMIT = 60_000

const running = new Map<number, AbortController>()

const stopChat = (chatId: number): void => {
  running.get(chatId)?.abort()
  running.delete(chatId)
}

export function registerChatIpc(): void {
  ipcMain.handle('chat:list', (_e, readingId: number): ChatSummary[] => listChats(readingId))
  ipcMain.handle('chat:create', (_e, readingId: number): ChatSummary => createChat(readingId))
  ipcMain.handle('chat:delete', (_e, chatId: number): boolean => {
    stopChat(chatId)
    return deleteChat(chatId)
  })
  ipcMain.handle('chat:messages', (_e, chatId: number) => listMessages(chatId))
  ipcMain.handle('chat:abort', (_e, chatId: number): boolean => {
    stopChat(chatId)
    return true
  })

  ipcMain.handle(
    'chat:send',
    async (evt, chatId: number, text: string, context: string, mode: 'send' | 'retry' = 'send'): Promise<ChatSendResult> => {
      const win = BrowserWindow.fromWebContents(evt.sender)
      const send = (d: ChatDelta): void => {
        if (win && !win.isDestroyed()) win.webContents.send('chat:delta', d)
      }
      let user: ChatMessage
      if (mode === 'retry') {
        // 重新回答最后一个问题：上一条回复（或者停止时留下的半截）去掉
        const last = [...listMessages(chatId)].reverse().find((m) => m.role === 'user')
        if (!last) throw new Error('这个对话里还没有提问')
        user = last
        truncateAfter(chatId, last.id)
      } else {
        const question = String(text ?? '').trim()
        if (!question) throw new Error('内容为空')
        user = appendMessage(chatId, 'user', question)
      }
      stopChat(chatId)
      const ac = new AbortController()
      running.set(chatId, ac)

      const history: AiMessage[] = listMessages(chatId)
        .slice(0, -1)
        .slice(-HISTORY)
        .map((m) => ({ role: m.role, content: m.content }))
      const paper = String(context ?? '').slice(0, CONTEXT_LIMIT)
      const messages: AiMessage[] = [
        {
          role: 'system',
          content: paper
            ? `${SYSTEM_PROMPT}\n\n<paper>\n${paper}\n</paper>`
            : `${SYSTEM_PROMPT}\n\n（这篇论文的正文暂时取不到。请依据读者给出的信息回答，并提醒读者正文没有带上。）`
        },
        ...history,
        { role: 'user', content: user.content }
      ]

      let partial = ''
      try {
        const answer = await aiChat(messages, {
          purpose: 'chat',
          signal: ac.signal,
          onDelta: (delta) => {
            partial += delta
            send({ chatId, delta, done: false })
          }
        })
        if (!answer.trim()) {
          // 什么都没回：按失败处理，读者可以点"重试"
          const error = '模型没有返回内容，请重试。'
          send({ chatId, delta: '', done: true, error })
          return { user, assistant: null, error }
        }
        const assistant = appendMessage(chatId, 'assistant', answer.trim())
        send({ chatId, delta: '', done: true })
        return { user, assistant }
      } catch (err) {
        if (ac.signal.aborted) {
          // 读者点了停止：已经输出的部分留档
          const kept = partial.trim()
          const assistant = kept ? appendMessage(chatId, 'assistant', kept) : null
          send({ chatId, delta: '', done: true })
          return { user, assistant, stopped: true }
        }
        const message = err instanceof Error ? err.message : String(err)
        send({ chatId, delta: '', done: true, error: message })
        return { user, assistant: null, error: message }
      } finally {
        running.delete(chatId)
      }
    }
  )
}
