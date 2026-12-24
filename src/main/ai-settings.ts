/** AI 相关设置的读写（渲染层拿不到密钥本体）、取模型列表、连通性测试 */
import { ipcMain, shell } from 'electron'
import type { AiProfile, AiProfileInput, AiSettingsInput, AiSettingsView } from '../shared/types'
import { aiChat, aiListModels } from './ai'
import { loadSettings, newProfileId, saveSettings, type AiProfileSettings } from './settings'

const view = (): AiSettingsView => {
  const s = loadSettings()
  return {
    profiles: s.assistant.profiles.map((x) => toView(x)),
    chat: s.assistant.chat,
    light: s.assistant.light,
    translate: { baseUrl: s.llm.baseUrl, model: s.llm.model, hasKey: s.llm.apiKey.length > 0 },
    keys: { easyscholar: !!s.keys.easyscholar, openalex: !!s.keys.openalex }
  }
}

const toView = (x: AiProfileSettings): AiProfile => ({
  id: x.id,
  name: x.name,
  provider: x.provider,
  baseUrl: x.baseUrl,
  model: x.model,
  hasKey: x.apiKey.length > 0
})

const validUrl = (u: string): boolean => /^https?:\/\/[^\s/]+([^\s]*)$/i.test(u)

const profileFrom = (p: AiProfileInput, existing: AiProfileSettings | undefined): AiProfileSettings => {
  const name = (p.name ?? existing?.name ?? '').trim().slice(0, 40) || '未命名'
  const baseUrl = (p.baseUrl ?? existing?.baseUrl ?? '').trim()
  if (!validUrl(baseUrl)) throw new Error(`「${name}」的接口地址要以 http:// 或 https:// 开头`)
  return {
    id: existing?.id ?? p.id ?? newProfileId(),
    name,
    provider: p.provider ?? existing?.provider ?? 'custom',
    baseUrl,
    model: (p.model ?? existing?.model ?? '').trim(),
    apiKey: p.apiKey === undefined ? (existing?.apiKey ?? '') : p.apiKey.trim()
  }
}

export function registerAiSettingsIpc(): void {
  ipcMain.handle('ai:settings', (): AiSettingsView => view())

  ipcMain.handle('ai:save', (_e, input: AiSettingsInput): AiSettingsView => {
    if (!input || !Array.isArray(input.profiles)) throw new Error('保存内容不完整')
    const s = loadSettings()
    const profiles = input.profiles.map((p) => profileFrom(p, s.assistant.profiles.find((x) => x.id === p.id)))
    // 用途指向的配置必须存在且带密钥，否则留空（运行时会退回第一套带密钥的）
    const pick = (want: string | null | undefined): string | null =>
      profiles.some((p) => p.id === want && p.apiKey) ? (want as string) : null
    s.assistant = { profiles, chat: pick(input.chat), light: pick(input.light) }

    if (input.translate) {
      if (input.translate.baseUrl !== undefined) {
        const url = input.translate.baseUrl.trim().replace(/\/+$/, '')
        if (!validUrl(url)) throw new Error('段落翻译的接口地址要以 http:// 或 https:// 开头')
        s.llm.baseUrl = url
      }
      if (input.translate.model !== undefined && input.translate.model.trim()) s.llm.model = input.translate.model.trim()
      if (input.translate.apiKey !== undefined) s.llm.apiKey = input.translate.apiKey.trim()
    }

    if (input.keys) {
      const es = input.keys.easyscholar?.trim() ?? ''
      const oa = input.keys.openalex?.trim() ?? ''
      s.keys = { ...(es ? { easyscholar: es } : {}), ...(oa ? { openalex: oa } : {}) }
    }
    saveSettings(s)
    return view()
  })

  ipcMain.handle('ai:models', async (_e, p: AiProfileInput): Promise<string[]> => {
    const profile = profileFrom(p, p.id ? loadSettings().assistant.profiles.find((x) => x.id === p.id) : undefined)
    if (!profile.apiKey) throw new Error('请先填 API Key，再获取模型列表')
    return aiListModels(profile)
  })

  ipcMain.handle(
    'ai:test',
    async (_e, p: AiProfileInput): Promise<{ ok: boolean; message: string; ms: number }> => {
      const profile = profileFrom(p, p.id ? loadSettings().assistant.profiles.find((x) => x.id === p.id) : undefined)
      if (!profile.apiKey) return { ok: false, message: '还没有填 API Key', ms: 0 }
      if (!profile.model) return { ok: false, message: '还没有填模型名', ms: 0 }
      const t0 = Date.now()
      try {
        const text = await aiChat([{ role: 'user', content: '请只回复两个字：收到' }], {
          profile,
          maxTokens: 2048,
          timeoutMs: 60_000,
          purpose: 'test'
        })
        return { ok: text.trim().length > 0, message: text.trim().slice(0, 40) || '接口通了，但模型没有返回内容', ms: Date.now() - t0 }
      } catch (err) {
        return { ok: false, message: err instanceof Error ? err.message : String(err), ms: Date.now() - t0 }
      }
    }
  )

  ipcMain.handle('shell:openExternal', async (_e, url: string): Promise<boolean> => {
    if (!/^https?:\/\/[^\s]+$/i.test(url)) return false
    await shell.openExternal(url)
    return true
  })
}
