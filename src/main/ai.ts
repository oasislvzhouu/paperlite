/**
 * AI 助手的大模型客户端：OpenAI 兼容的 /chat/completions，带流式输出。
 * 智谱、DeepSeek、Kimi、OpenAI 以及各种自建网关都是这一种格式；只发 Authorization: Bearer。
 * （段落翻译走的仍是 llm.ts 里的 Anthropic 兼容接口，两者互不相干。）
 */
import { profileFor, type AiProfileSettings } from './settings'
import { recordUsage, type UsagePurpose } from './usage'

export interface AiMessage {
  role: 'system' | 'user' | 'assistant'
  content: string
}

export interface AiChatOptions {
  profile?: AiProfileSettings | null
  onDelta?: (text: string) => void
  signal?: AbortSignal
  maxTokens?: number
  temperature?: number
  timeoutMs?: number
  /** 思考强度（只有智谱、DeepSeek、Kimi 认）：low / high / max */
  effort?: 'low' | 'high' | 'max'
  /** 这次调用是干什么的，记到用量统计里；不填按 AI 讨论算 */
  purpose?: UsagePurpose
}

/** 带 HTTP 状态码的接口错误；status 为 0 表示断网、超时一类没有状态码的失败 */
export class AiHttpError extends Error {
  constructor(
    readonly status: number,
    message: string
  ) {
    super(message)
  }
}

interface Delta {
  content?: string | null
  reasoning_content?: string | null
}

/** OpenAI 格式报的用量：prompt_tokens 里含命中缓存的部分 */
interface OpenAiUsage {
  prompt_tokens?: number
  completion_tokens?: number
  prompt_tokens_details?: { cached_tokens?: number }
  prompt_cache_hit_tokens?: number
}

/** 一轮调用的 tokens：input 是没命中缓存的输入 */
interface Tokens {
  input: number | null
  output: number | null
  cacheRead: number | null
}

/** 接口没报、或者报的不是数：都当不知道（null），不拿 0 冒充 */
const tokensOf = (u: OpenAiUsage | undefined): Tokens | null => {
  const n = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.round(v) : null)
  const prompt = n(u?.prompt_tokens)
  const output = n(u?.completion_tokens)
  if (prompt === null && output === null) return null
  const cached = n(u?.prompt_tokens_details?.cached_tokens) ?? n(u?.prompt_cache_hit_tokens) ?? 0
  return { input: prompt === null ? null : Math.max(0, prompt - cached), output, cacheRead: cached }
}

const endpoint = (baseUrl: string): string => {
  const base = baseUrl.trim().replace(/\/+$/, '')
  return /\/chat\/completions$/.test(base) ? base : `${base}/chat/completions`
}

/** 把各家接口的报错翻译成能看懂的一句话 */
const describeError = async (status: number, body: string): Promise<string> => {
  let detail = ''
  try {
    const j = JSON.parse(body) as { error?: { message?: string } | string; message?: string }
    detail = (typeof j.error === 'string' ? j.error : j.error?.message) ?? j.message ?? ''
  } catch {
    detail = body
  }
  detail = detail.replace(/\s+/g, ' ').trim().slice(0, 200)
  if (status === 401 || status === 403) return `API Key 无效或没有权限（${status}）${detail ? `：${detail}` : ''}`
  if (status === 402) return `账户余额不足（402）${detail ? `：${detail}` : ''}`
  if (status === 404) return `接口地址或模型名不对（404）：请检查 base URL 和模型名${detail ? `；${detail}` : ''}`
  if (status === 429) return `请求过于频繁或超出额度（429）${detail ? `：${detail}` : ''}`
  if (status >= 500) return `服务商接口出错（${status}），稍后再试${detail ? `：${detail}` : ''}`
  return `接口返回 ${status}${detail ? `：${detail}` : ''}`
}

/** 发一轮对话，返回完整的回复文字；流式输出时每来一段就调一次 onDelta */
export async function aiChat(messages: AiMessage[], opts: AiChatOptions = {}): Promise<string> {
  const profile = opts.profile === undefined ? profileFor('chat') : opts.profile
  if (!profile) throw new Error('还没有配置 AI 助手的模型，请到设置里添加')
  if (!profile.apiKey) throw new Error(`配置「${profile.name}」还没有填 API Key`)
  const signals = [AbortSignal.timeout(opts.timeoutMs ?? 180_000)]
  if (opts.signal) signals.push(opts.signal)
  const t0 = Date.now()
  let usage: Tokens | null = null
  let ok = false
  let failure = ''
  try {
    // 智谱、DeepSeek、Kimi 的思考模型默认高档起步，回一句话要等很久，默认降到低档；
    // OpenAI 和自建网关不认这个参数，不发
    const domestic = profile.provider === 'glm' || profile.provider === 'deepseek' || profile.provider === 'kimi'
    const base: Record<string, unknown> = { model: profile.model, messages, stream: true }
    const maxTokens = opts.maxTokens ?? 8192
    const signal = AbortSignal.any(signals)
    const post = (body: Record<string, unknown>): Promise<Response> =>
      fetch(endpoint(profile.baseUrl), {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${profile.apiKey}` },
        body: JSON.stringify(body),
        signal
      })
    // 请接口在最后一个分片里报用量（智谱、DeepSeek 本来就报；OpenAI 格式要这个参数才报）
    const withUsage = { stream_options: { include_usage: true } }
    // 个别型号不认其中的可选参数（回 400）：逐级去掉重发。max_tokens 放在最后才去掉，
    // 因为智谱默认只给 1024，长回答会被截断
    const attempts: Array<Record<string, unknown>> = [
      { ...base, max_tokens: maxTokens, ...withUsage, ...(domestic ? { reasoning_effort: opts.effort ?? 'low' } : {}), ...(opts.temperature !== undefined ? { temperature: opts.temperature } : {}) },
      { ...base, max_tokens: Math.min(maxTokens, 4096), ...withUsage },
      { ...base, max_tokens: Math.min(maxTokens, 4096) },
      base
    ]
    let res = await post(attempts[0] ?? base)
    for (let i = 1; res.status === 400 && i < attempts.length; i++) {
      await res.text().catch(() => '')
      res = await post(attempts[i] ?? base)
    }
    if (!res.ok) throw new AiHttpError(res.status, await describeError(res.status, await res.text().catch(() => '')))
    if (!res.body) throw new AiHttpError(res.status, '接口没有返回内容')

    // 不支持流式的服务会直接回一段 JSON
    if (!(res.headers.get('content-type') ?? '').includes('text/event-stream')) {
      const data = (await res.json()) as { choices?: Array<{ message?: { content?: string | null } }>; usage?: OpenAiUsage }
      const text = data.choices?.[0]?.message?.content ?? ''
      usage = tokensOf(data.usage)
      if (text) opts.onDelta?.(text)
      ok = true
      return text
    }

    const reader = res.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
    let out = ''
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      for (let nl = buffer.indexOf('\n'); nl >= 0; nl = buffer.indexOf('\n')) {
        const line = buffer.slice(0, nl).trim()
        buffer = buffer.slice(nl + 1)
        if (!line.startsWith('data:')) continue
        const payload = line.slice(5).trim()
        if (!payload || payload === '[DONE]') continue
        let delta: Delta | undefined
        let err: string | undefined
        try {
          const j = JSON.parse(payload) as { choices?: Array<{ delta?: Delta }>; error?: { message?: string } | string; usage?: OpenAiUsage }
          delta = j.choices?.[0]?.delta
          err = typeof j.error === 'string' ? j.error : j.error?.message
          // 用量在最后一个分片里（有的接口每个分片都带，留最后一个就是）
          if (j.usage) usage = tokensOf(j.usage)
        } catch {
          continue // 半截 JSON：这一行丢弃
        }
        if (err) throw new AiHttpError(0, err)
        // reasoning_content 是推理模型的思考过程，不当作正文
        if (typeof delta?.content === 'string' && delta.content) {
          out += delta.content
          opts.onDelta?.(delta.content)
        }
      }
    }
    ok = true
    return out
  } catch (err) {
    if (err instanceof AiHttpError) {
      failure = err.message
      throw err
    }
    if (opts.signal?.aborted) {
      failure = '已停止'
      throw err
    }
    const e = err as { name?: string; cause?: { code?: string }; message?: string }
    if (e?.name === 'TimeoutError' || e?.name === 'AbortError') {
      failure = '请求超时，请稍后重试'
      throw new Error(failure)
    }
    const cause = e?.cause as { code?: string; errors?: Array<{ code?: string }> } | undefined
    const code = cause?.code ?? cause?.errors?.[0]?.code ?? ''
    failure = `连不上模型服务（${code || '网络错误'}），请检查网络和接口地址`
    throw new Error(failure)
  } finally {
    recordUsage({
      purpose: opts.purpose ?? 'chat',
      provider: profile.provider,
      model: profile.model,
      input: usage?.input,
      output: usage?.output,
      cacheRead: usage?.cacheRead,
      ms: Date.now() - t0,
      ok,
      error: ok ? null : failure
    })
  }
}

/** 列出某个配置可用的模型（GET /models） */
export async function aiListModels(profile: AiProfileSettings): Promise<string[]> {
  const base = profile.baseUrl.trim().replace(/\/+$/, '').replace(/\/chat\/completions$/, '')
  const res = await fetch(`${base}/models`, {
    headers: { authorization: `Bearer ${profile.apiKey}` },
    signal: AbortSignal.timeout(20_000)
  })
  if (!res.ok) throw new AiHttpError(res.status, await describeError(res.status, await res.text().catch(() => '')))
  const data = (await res.json()) as { data?: Array<{ id: string }> }
  return (data.data ?? []).map((m) => m.id).filter(Boolean).sort()
}

/** 从回复里取出一段 JSON（允许包在 ```json 代码块里） */
export function extractJson<T>(text: string): T {
  const fence = /```(?:json)?\s*([\s\S]*?)```/.exec(text)
  const body = (fence ? fence[1] : text).trim()
  const firstObj = body.indexOf('{')
  const firstArr = body.indexOf('[')
  const starts = firstArr === -1 || (firstObj !== -1 && firstObj < firstArr) ? firstObj : firstArr
  if (starts === -1) throw new Error('回复里没有 JSON')
  const closer = body[starts] === '{' ? '}' : ']'
  return JSON.parse(body.slice(starts, body.lastIndexOf(closer) + 1)) as T
}
