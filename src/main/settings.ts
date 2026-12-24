import { app } from 'electron'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { FetchSettings, UsagePrices } from '../shared/types'

export interface LlmSettings {
  baseUrl: string
  apiKey: string
  model: string
}

/** AI 助手（讨论、简介、标题翻译）的一套模型配置。走 OpenAI 兼容格式（/chat/completions），
 *  智谱、DeepSeek、Kimi、OpenAI 以及各种自建网关都是这一种格式 */
export interface AiProfileSettings {
  id: string
  name: string
  /** 厂商预设的键：glm / deepseek / kimi / openai / custom */
  provider: string
  baseUrl: string
  apiKey: string
  model: string
}

export interface AssistantSettings {
  profiles: AiProfileSettings[]
  /** 讨论与简介用哪一套 */
  chat: string | null
  /** 标题翻译用哪一套（为空时同 chat） */
  light: string | null
}

/** 联网查论文信息时用到的两个可选密钥（都不要钱，但要用户自己去申请） */
export interface LookupKeys {
  /** EasyScholar 开放接口：期刊分区、影响因子只在这里有 */
  easyscholar?: string
  /** OpenAlex：不带密钥时与同网络的人共用一份很小的每日额度 */
  openalex?: string
}

export interface AppSettings {
  /** 段落翻译、公式识别用的配置（Anthropic 兼容格式） */
  llm: LlmSettings
  assistant: AssistantSettings
  keys: LookupKeys
  /** 各模型的单价（元 / 百万 tokens），用量统计据此估算费用；没填的模型只记 tokens */
  prices: UsagePrices
  /** 「论文下载」系统（走学校 VPN 下 PDF 的那套 Python 脚本）在哪、用哪个 Python 跑 */
  fetch: FetchSettings
}

const settingsPath = (): string => join(app.getPath('userData'), 'settings.json')

const DEFAULTS: AppSettings = {
  llm: {
    baseUrl: 'https://open.bigmodel.cn/api/anthropic',
    apiKey: '',
    model: 'glm-5.3-flash'
  },
  assistant: { profiles: [], chat: null, light: null },
  keys: {},
  prices: {},
  fetch: { systemDir: '', python: '' }
}

/** 各厂商的 OpenAI 兼容地址与一个拿得出手的默认模型 */
export const AI_PRESETS: Array<{ provider: string; name: string; baseUrl: string; model: string }> = [
  { provider: 'glm', name: '智谱 GLM', baseUrl: 'https://open.bigmodel.cn/api/paas/v4', model: 'glm-5.3-flash' },
  { provider: 'deepseek', name: 'DeepSeek', baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-flash' },
  { provider: 'kimi', name: 'Kimi（月之暗面）', baseUrl: 'https://api.moonshot.cn/v1', model: 'kimi-k3.1-pro' },
  { provider: 'openai', name: 'OpenAI', baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini' },
  { provider: 'custom', name: '其它（OpenAI 兼容）', baseUrl: '', model: '' }
]

/**
 * 旧版 settings.json 里没有 assistant 和 keys 两节。段落翻译配的要是智谱的密钥，同一把密钥
 * 在智谱的 OpenAI 兼容地址上一样能用，就据此先备一套配置，升级后不用再填一遍
 * （只补在内存里，保存设置时才会写回文件）
 */
const deriveAssistant = (raw: Partial<AppSettings>): AssistantSettings => {
  if (raw.assistant && Array.isArray(raw.assistant.profiles))
    return { profiles: raw.assistant.profiles, chat: raw.assistant.chat ?? null, light: raw.assistant.light ?? null }
  const key = raw.llm?.apiKey ?? ''
  if (key && /bigmodel\.cn/.test(raw.llm?.baseUrl ?? '')) {
    const glm = AI_PRESETS[0]
    return {
      profiles: [
        {
          id: glm.provider,
          name: glm.name,
          provider: glm.provider,
          baseUrl: glm.baseUrl,
          apiKey: key,
          model: raw.llm?.model || glm.model
        }
      ],
      chat: glm.provider,
      light: glm.provider
    }
  }
  return { profiles: [], chat: null, light: null }
}

const validKeys = (k: Partial<LookupKeys> | undefined): LookupKeys => ({
  ...(typeof k?.easyscholar === 'string' && k.easyscholar ? { easyscholar: k.easyscholar } : {}),
  ...(typeof k?.openalex === 'string' && k.openalex ? { openalex: k.openalex } : {})
})

/** 单价只留不小于 0 的数（界面提交上来的可能是数字也可能是数字串）；三个都没填的模型不存 */
export const validPrices = (p: unknown): UsagePrices => {
  const out: UsagePrices = {}
  if (!p || typeof p !== 'object') return out
  const num = (v: unknown): number | undefined => {
    if (typeof v === 'number') return Number.isFinite(v) && v >= 0 ? v : undefined
    if (typeof v !== 'string' || v.trim() === '') return undefined
    const n = Number(v.trim())
    return Number.isFinite(n) && n >= 0 ? n : undefined
  }
  for (const [model, v] of Object.entries(p as Record<string, { input?: unknown; cached?: unknown; output?: unknown }>)) {
    if (!model.trim() || !v || typeof v !== 'object') continue
    const input = num(v.input)
    const cached = num(v.cached)
    const output = num(v.output)
    if (input !== undefined || cached !== undefined || output !== undefined)
      out[model] = { ...(input !== undefined ? { input } : {}), ...(cached !== undefined ? { cached } : {}), ...(output !== undefined ? { output } : {}) }
  }
  return out
}

export const PROVIDER_NAMES: Record<string, string> = {
  glm: '智谱 GLM',
  deepseek: 'DeepSeek',
  kimi: 'Kimi',
  openai: 'OpenAI',
  custom: '其它'
}

/** 接口地址是哪家的：段落翻译那一节只填了地址，没有厂商字段 */
export const providerOf = (baseUrl: string): string => {
  const u = (baseUrl ?? '').toLowerCase()
  if (u.includes('bigmodel.cn')) return 'glm'
  if (u.includes('deepseek.com')) return 'deepseek'
  if (u.includes('moonshot.cn') || u.includes('moonshot.ai')) return 'kimi'
  if (u.includes('api.openai.com')) return 'openai'
  return 'custom'
}

export function loadSettings(): AppSettings {
  try {
    if (!existsSync(settingsPath())) return structuredClone(DEFAULTS)
    const raw = JSON.parse(readFileSync(settingsPath(), 'utf-8')) as Partial<AppSettings>
    return {
      llm: {
        ...DEFAULTS.llm,
        ...(raw.llm ?? {}),
        baseUrl: raw.llm?.baseUrl || DEFAULTS.llm.baseUrl,
        model: raw.llm?.model || DEFAULTS.llm.model
      },
      assistant: deriveAssistant(raw),
      keys: validKeys(raw.keys),
      prices: validPrices(raw.prices),
      fetch: {
        // 默认放在桌面的「论文下载」；python 留空表示自动找
        systemDir: (typeof raw.fetch?.systemDir === 'string' && raw.fetch.systemDir.trim()) || join(app.getPath('home'), 'Desktop', '论文下载'),
        python: typeof raw.fetch?.python === 'string' ? raw.fetch.python.trim() : ''
      }
    }
  } catch {
    return structuredClone(DEFAULTS)
  }
}

export function saveSettings(s: AppSettings): void {
  writeFileSync(settingsPath(), JSON.stringify(s, null, 2), 'utf-8')
}

/** 指定用途（chat / light）实际生效的那套配置；没配或 id 失效时退回第一套带密钥的 */
export function profileFor(use: 'chat' | 'light', s: AppSettings = loadSettings()): AiProfileSettings | null {
  const want = use === 'light' ? s.assistant.light || s.assistant.chat : s.assistant.chat
  return s.assistant.profiles.find((p) => p.id === want && p.apiKey) ?? s.assistant.profiles.find((p) => p.apiKey) ?? null
}

export const newProfileId = (): string => `p${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`
