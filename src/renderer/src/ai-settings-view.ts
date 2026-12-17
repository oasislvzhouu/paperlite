/** 模型与论文信息的设置窗口：AI 助手用哪套模型、各厂商的密钥、段落翻译的配置、查询用的两个可选密钥。
 *  密钥只进不出：界面里永远读不到已保存的密钥，只能替换或清除。 */
import './ai-settings.css'
import { h } from './dom'
import { showToast } from './shelf-view'
import type { AiProfileInput, AiSettingsView } from '../../shared/types'

const $ = <T extends HTMLElement>(sel: string): T => document.querySelector(sel) as T

/** 厂商预设：选了之后填上缺省的接口地址和一个常用模型 */
const PRESETS: Array<{ provider: string; name: string; baseUrl: string; model: string; note: string }> = [
  { provider: 'glm', name: '智谱 GLM', baseUrl: 'https://open.bigmodel.cn/api/paas/v4', model: 'glm-5.3-flash', note: '密钥在 open.bigmodel.cn 的 API Keys 页面申请。' },
  { provider: 'deepseek', name: 'DeepSeek', baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-flash', note: '密钥在 platform.deepseek.com 的 API keys 页面申请。' },
  { provider: 'kimi', name: 'Kimi（月之暗面）', baseUrl: 'https://api.moonshot.cn/v1', model: 'kimi-k3.1-pro', note: '密钥在 platform.moonshot.cn 的 API Key 管理页申请。' },
  { provider: 'openai', name: 'OpenAI', baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini', note: '密钥在 platform.openai.com 的 API keys 页面申请。' },
  { provider: 'custom', name: '其它（OpenAI 兼容）', baseUrl: '', model: '', note: '任何提供 /chat/completions 接口的服务：填它的接口地址、密钥和模型名。' }
]
const presetOf = (provider: string | undefined): (typeof PRESETS)[number] => PRESETS.find((p) => p.provider === provider) ?? PRESETS[4]!

/** 窗口里正在编辑的内容。密钥只有用户敲了字才出现在这里 */
interface Draft {
  profiles: AiProfileInput[]
  /** 主进程那边的现状：只用来看哪些配置已经存了密钥 */
  saved: AiSettingsView['profiles']
  chat: string | null
  light: string | null
  translate: { baseUrl: string; model: string; apiKey?: string }
  keys: { easyscholar?: string; openalex?: string }
}

let view: AiSettingsView
let draft: Draft

const hasKey = (p: AiProfileInput): boolean => !!p.apiKey || !!draft.saved.some((s) => s.id === p.id && s.hasKey)

/* ── 表单小部件 ── */

const input = (value: string, attrs: Record<string, string> = {}): HTMLInputElement =>
  h<HTMLInputElement>('input', { class: 'as-input', type: 'text', value, ...attrs })

const field = (label: string, control: Node, hint?: string | Node): Node =>
  h('div', { class: 'field' },
    h('span', { class: 'field-k' }, label),
    h('span', { class: 'field-v' }, control, hint ? h('span', { class: 'field-hint' }, hint) : null))

function select(options: Array<{ value: string; label: string }>, value: string, onChange: (v: string) => void): HTMLSelectElement {
  const s = h<HTMLSelectElement>('select', { class: 'as-input' })
  for (const o of options) s.appendChild(h('option', { value: o.value, selected: o.value === value || undefined }, o.label))
  s.value = value
  s.addEventListener('change', () => onChange(s.value))
  return s
}

const btn = (label: string, onClick: () => void, cls = ''): HTMLButtonElement => {
  const b = h<HTMLButtonElement>('button', { class: `as-btn ${cls}`, type: 'button' }, label)
  b.addEventListener('click', onClick)
  return b
}

const section = (title: string, ...kids: Node[]): Node => h('section', { class: 'as-sec' }, h('h3', null, title), ...kids)

const extLink = (text: string, url: string): Node => {
  const a = h('a', { class: 'ext', href: url }, text)
  a.addEventListener('click', (e) => {
    e.preventDefault()
    void window.paperlite.openExternal(url)
  })
  return a
}

/** 调一次接口，把结果写在 host 里：成功一行绿字，失败一行红字 */
function runner(host: HTMLElement, fn: () => Promise<string>): () => void {
  return () => {
    const line = h('span', { class: 'as-result' }, '测试中…')
    host.replaceChildren(line)
    fn()
      .then((msg) => {
        line.textContent = msg
        line.classList.add('ok')
      })
      .catch((err) => {
        line.textContent = err instanceof Error ? err.message : String(err)
        line.classList.add('bad')
      })
  }
}

/** 保存到主进程，并把主进程回传的现状记下来 */
async function persist(): Promise<void> {
  view = await window.paperlite.aiSave({
    profiles: draft.profiles,
    chat: draft.chat,
    light: draft.light,
    translate: {
      baseUrl: draft.translate.baseUrl,
      model: draft.translate.model,
      ...(draft.translate.apiKey === undefined ? {} : { apiKey: draft.translate.apiKey })
    },
    // 两个查询密钥：没提交就保持原样，提交空串表示清除
    keys: {
      ...(draft.keys.easyscholar === undefined ? {} : { easyscholar: draft.keys.easyscholar }),
      ...(draft.keys.openalex === undefined ? {} : { openalex: draft.keys.openalex })
    }
  })
  draft.profiles = view.profiles.map((p) => ({ id: p.id, name: p.name, provider: p.provider, baseUrl: p.baseUrl, model: p.model }))
  draft.saved = view.profiles
  draft.chat = view.chat
  draft.light = view.light
  draft.translate.apiKey = undefined
  draft.translate.baseUrl = view.translate.baseUrl
  draft.translate.model = view.translate.model
  draft.keys = {}
}

/* ── 一套模型配置的新增 / 编辑 ── */

function renderForm(index: number): void {
  const isNew = index < 0
  const p: AiProfileInput = isNew
    ? { provider: 'glm', name: PRESETS[0]!.name, baseUrl: PRESETS[0]!.baseUrl, model: PRESETS[0]!.model, apiKey: '' }
    : { ...draft.profiles[index]! }
  const keySaved = !isNew && draft.saved.some((s) => s.id === p.id && s.hasKey)
  const name = input(p.name ?? '')
  const url = input(p.baseUrl ?? '')
  const model = input(p.model ?? '', { list: 'as-model-list' })
  const key = input('', { type: 'password', autocomplete: 'off', spellcheck: 'false', placeholder: keySaved ? '已保存，不改动就留空' : '粘贴 API Key' })
  const note = h('span', { class: 'field-hint' }, presetOf(p.provider).note)
  const testHost = h('span', { class: 'as-test' })
  const list = h('datalist', { id: 'as-model-list' })

  const current = (): AiProfileInput => ({
    ...p,
    provider: p.provider ?? 'custom',
    name: name.value.trim(),
    baseUrl: url.value.trim(),
    model: model.value.trim(),
    apiKey: key.value.trim()
  })
  const test = runner(testHost, async () => {
    const r = await window.paperlite.aiTest(current())
    if (!r.ok) throw new Error(r.message)
    return `连接正常，用时 ${r.ms} 毫秒，回复「${r.message}」`
  })
  const provider = select(
    PRESETS.map((x) => ({ value: x.provider, label: x.name })),
    p.provider ?? 'custom',
    (v) => {
      const preset = presetOf(v)
      p.provider = v
      name.value = preset.name
      url.value = v === 'custom' ? '' : preset.baseUrl
      model.value = preset.model
      note.textContent = preset.note
      testHost.replaceChildren()
    }
  )
  const save = async (): Promise<void> => {
    const c = current()
    if (!c.baseUrl) {
      showToast('请填接口地址')
      url.focus()
      return
    }
    if (isNew) draft.profiles.push(c)
    else draft.profiles[index] = c
    try {
      await persist()
      window.dispatchEvent(new CustomEvent('pl:ai-settings'))
      renderMain()
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err))
    }
  }
  $('#ai-settings-body').replaceChildren(
    h('h2', { id: 'ai-settings-title' }, isNew ? '添加模型配置' : '编辑模型配置'),
    h('div', { class: 'as-form' },
      field('厂商', provider),
      field('名称', name),
      field('接口地址', url, 'OpenAI 兼容地址，通常以 /v1 结尾。'),
      field('API Key', key, keySaved ? '密钥已保存，留空表示不改动。' : ''),
      field('模型', h('span', { class: 'as-inline' }, model, btn('获取可用模型', () => {
        testHost.replaceChildren()
        note.textContent = '正在向接口要模型列表…'
        window.paperlite
          .aiModels(current())
          .then((ids) => {
            list.replaceChildren(...ids.map((id) => h('option', { value: id })))
            note.textContent = ids.length ? `接口报告了 ${ids.length} 个模型，点模型框的下拉箭头选择，也可以直接填。` : '接口没有给出模型列表，请直接填写模型名。'
          })
          .catch((err) => {
            note.textContent = `没能取到模型列表（${err instanceof Error ? err.message : String(err)}），请直接填写模型名。`
          })
      })), note),
      list,
      h('div', { class: 'as-inline' }, btn('测试连接', test), testHost)),
    h('div', { class: 'as-foot' }, btn('返回', () => renderMain()), h('span', { class: 'spacer' }), btn('保存', () => void save(), 'primary')))
}

/* ── 主页面 ── */

function profileRow(p: AiProfileInput, index: number): Node {
  const testHost = h('span', { class: 'as-test' })
  const test = runner(testHost, async () => {
    const r = await window.paperlite.aiTest(p)
    if (!r.ok) throw new Error(r.message)
    return `连接正常，用时 ${r.ms} 毫秒`
  })
  return h('div', { class: 'as-profile' },
    h('div', { class: 'as-profile-main' },
      h('div', { class: 'as-profile-name' }, p.name || '未命名', h('span', { class: 'as-model' }, p.model || '未填模型')),
      h('div', { class: 'as-url' }, p.baseUrl),
      testHost),
    h('div', { class: 'as-profile-side' },
      h('span', { class: 'as-key' + (hasKey(p) ? '' : ' none') }, hasKey(p) ? '密钥已保存' : '没有密钥'),
      btn('测试连接', test, 'ghost'),
      btn('编辑', () => renderForm(index), 'ghost'),
      btn('删除', () => {
        draft.profiles.splice(index, 1)
        renderMain()
      }, 'ghost')))
}

function renderMain(): void {
  const usable = draft.profiles.filter(hasKey)
  const options = usable.map((p) => ({ value: p.id ?? '', label: `${p.name || '未命名'}，${p.model || '未填模型'}` }))
  const chatSel = select(
    options.length > 0 ? options : [{ value: '', label: '还没有带密钥的配置' }],
    draft.chat && options.some((o) => o.value === draft.chat) ? draft.chat : (options[0]?.value ?? ''),
    (v) => (draft.chat = v || null)
  )
  const lightSel = select(
    [{ value: '', label: '与「讨论与简介」相同' }, ...options],
    draft.light && options.some((o) => o.value === draft.light) ? draft.light : '',
    (v) => (draft.light = v || null)
  )

  const tUrl = input(draft.translate.baseUrl)
  tUrl.addEventListener('input', () => (draft.translate.baseUrl = tUrl.value.trim()))
  const tModel = input(draft.translate.model)
  tModel.addEventListener('input', () => (draft.translate.model = tModel.value.trim()))
  const tKey = input('', { type: 'password', autocomplete: 'off', spellcheck: 'false', placeholder: view.translate.hasKey ? '已保存，不改动就留空' : '粘贴 API Key' })
  tKey.addEventListener('input', () => (draft.translate.apiKey = tKey.value.trim()))

  const keyField = (which: 'easyscholar' | 'openalex', configured: boolean): Node => {
    const ctrl = input('', { type: 'password', autocomplete: 'off', spellcheck: 'false', placeholder: configured ? '已配置，留空不改动' : '还没有配置' })
    ctrl.addEventListener('input', () => (draft.keys[which] = ctrl.value.trim()))
    const clear = btn('清除', () => {
      ctrl.value = ''
      ctrl.placeholder = '保存后清除'
      draft.keys[which] = ''
    }, 'ghost')
    return h('span', { class: 'as-inline' }, ctrl, configured ? clear : null)
  }

  // 期刊数据：导入的数据文件列表（异步读），导入按钮和它的结果
  const jcrList = h('div', { class: 'as-files' })
  const importLine = h('span', { class: 'as-result' })
  const loadStatus = async (): Promise<void> => {
    const st = await window.paperlite.jcrStatus()
    jcrList.replaceChildren(
      ...(st.files.length
        ? st.files.map((f) => h('div', { class: 'as-file' }, h('span', { class: 'as-file-name' }, fileLabel(f)), h('span', { class: 'as-file-n' }, `${f.rows.toLocaleString()} 条`)))
        : [h('p', { class: 'as-empty' }, '还没有导入数据文件。')]))
  }
  void loadStatus().catch(() => {})
  const importFiles = (): void => {
    importLine.className = 'as-result'
    importLine.textContent = ''
    window.paperlite
      .jcrImport()
      .then((res) => {
        const ok = res.files.filter((f) => !f.error)
        const bad = res.files.filter((f) => f.error)
        importLine.textContent = [
          ok.length ? `导入成功：${ok.map((f) => `${fileLabel(f)}，${(f.rows ?? 0).toLocaleString()} 条`).join('；')}` : '',
          bad.length ? `没能导入：${bad.map((f) => `${f.name}（${f.error}）`).join('；')}` : ''
        ]
          .filter(Boolean)
          .join('。')
        importLine.classList.add(bad.length ? 'bad' : 'ok')
        if (ok.length > 0) void loadStatus().catch(() => {})
      })
      .catch((err) => {
        importLine.textContent = err instanceof Error ? err.message : String(err)
        importLine.classList.add('bad')
      })
  }

  const errorLine = h('span', { class: 'as-result bad' })
  const save = async (): Promise<void> => {
    errorLine.textContent = ''
    try {
      await persist()
      close()
      window.dispatchEvent(new CustomEvent('pl:ai-settings'))
      showToast('设置已保存')
    } catch (err) {
      errorLine.textContent = err instanceof Error ? err.message : String(err)
    }
  }
  $('#ai-settings-body').replaceChildren(
    h('h2', { id: 'ai-settings-title' }, '模型与论文信息'),
    section(
      'AI 助手',
      h('p', { class: 'as-hint' }, '阅读器里的「讨论」、论文简介和中文标题都用这里选的模型。'),
      field('讨论与简介', chatSel),
      field('标题翻译', lightSel, '翻译标题是小事，可以选一个更便宜更快的模型。')
    ),
    section(
      '模型配置',
      h('div', { class: 'as-sec-head' },
        h('span', { class: 'as-hint' }, '智谱、DeepSeek、Kimi、OpenAI 都可以，填上密钥就能用。'),
        btn('添加', () => renderForm(-1))),
      draft.profiles.length
        ? h('div', { class: 'as-profiles' }, ...draft.profiles.map(profileRow))
        : h('p', { class: 'as-empty' }, '还没有模型配置。点「添加」，选一家厂商，填上 API Key。')
    ),
    section(
      '段落翻译',
      h('p', { class: 'as-hint' }, '阅读器里「译」按钮用的配置，和上面的互不影响。它走 Anthropic 兼容接口，智谱的地址是 https://open.bigmodel.cn/api/anthropic 。'),
      field('接口地址', tUrl),
      field('模型', tModel),
      field('API Key', tKey, view.translate.hasKey ? '密钥已保存，留空表示不改动。' : '')
    ),
    section(
      '期刊数据',
      h('p', { class: 'as-hint' }, '期刊的分区、影响因子、收录情况会自动查：拿论文的 ISSN 去 LetPub 的公开页面看，不用登录，也不用密钥。'),
      h('p', { class: 'as-hint' }, 'JCR 分区（Q1–Q4）、精确的影响因子和 CCF 等级要另外导入数据文件：在 ',
        extLink('ShowJCR', 'https://github.com/hitfyd/ShowJCR'),
        ' 仓库的「中科院分区表及JCR原始数据文件」目录里下载 CSV 文件，再点下面的按钮导入。文件只存在你自己的电脑上。'),
      jcrList,
      h('div', { class: 'as-inline' }, btn('导入数据文件…', importFiles), importLine)
    ),
    section(
      '论文信息查询',
      h('p', { class: 'as-hint' }, '论文的题目、期刊、开放获取、被引次数不需要密钥。EasyScholar 的密钥可选：',
        extLink('申请一个免费的开放接口密钥', 'https://www.easyscholar.cc/console/user/open'),
        '，填在下面会多一项 JCR 分区和 EI、北大核心这些标记。OpenAlex 的密钥也可选，填了这一路补充来源更稳。'),
      field('EasyScholar 密钥', keyField('easyscholar', view.keys.easyscholar)),
      field('OpenAlex 密钥', keyField('openalex', view.keys.openalex))
    ),
    h('div', { class: 'as-foot' }, errorLine, h('span', { class: 'spacer' }), btn('取消', () => close()), btn('保存', () => void save(), 'primary'))
  )
}

/** 一个数据文件在列表里叫什么："中科院分区表 2025"、"CCF 推荐目录 2026（国际）" */
function fileLabel(f: { kind?: string; year?: string; scope?: string }): string {
  const name = { jcr: 'JCR（影响因子与 JCR 分区）', cas: '中科院分区表', xr: '新锐期刊分区表', ccf: 'CCF 推荐目录' }[f.kind ?? ''] ?? f.kind ?? '数据文件'
  return `${name}${f.scope === 'intl' ? '（国际）' : f.scope === 'zh' ? '（中文）' : ''}${f.year ? ` ${f.year}` : ''}`
}

function close(): void {
  $('#ai-settings').hidden = true
}

export async function openAiSettings(): Promise<void> {
  view = await window.paperlite.aiSettings()
  draft = {
    profiles: view.profiles.map((p) => ({ id: p.id, name: p.name, provider: p.provider, baseUrl: p.baseUrl, model: p.model })),
    saved: view.profiles,
    chat: view.chat,
    light: view.light,
    translate: { baseUrl: view.translate.baseUrl, model: view.translate.model },
    keys: {}
  }
  renderMain()
  const box = $('#ai-settings')
  box.hidden = false
  box.querySelector<HTMLElement>('.as-input')?.focus()
}

export function initAiSettings(): void {
  $('#ai-settings-close').addEventListener('click', () => close())
  // 点到遮罩上（对话框外面）关闭
  $('#ai-settings').addEventListener('mousedown', (e) => {
    if (e.target === $('#ai-settings')) close()
  })
  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !$('#ai-settings').hidden) close()
  })
}
