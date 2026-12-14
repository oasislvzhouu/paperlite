/** 主进程与渲染进程共享的类型定义 */

export interface ReadingMeta {
  id: number
  title: string
  file_path: string
  original_name: string
  page_count: number | null
  size_bytes: number
  sha256: string
  added_at: string
  last_opened_at: string | null
  last_page: number
}

export interface ImportResult {
  imported: ReadingMeta[]
  /** 已在书架中（SHA-256 相同）被跳过的文件名 */
  duplicates: string[]
  /** 非 PDF 文件名 */
  invalid: string[]
}

export interface OpenReadingResult {
  id: number
  title: string
  url: string
  lastPage: number
  pageCount: number | null
  /** 文件大小（字节），论文信息弹窗展示用 */
  sizeBytes: number
}

/* ── 扫描件文字识别 ──
   扫描件式 PDF 是"整页一张图 + 隐形 OCR 文字层"（或者干脆没有文字层）。那一层文字
   常是错的：英文被认成 "falllt"、"Inethod"，行框也会偏。主进程用 PaddleOCR 的检测 +
   识别模型在页面图上自己找行、自己认，识别页的排版全部建立在识别结果上。 */

/** 识别出的一条文字行。x/y/w/h 是这行墨迹的框（页面坐标，pt，自页顶起算），
 *  base 是基线，size 是按墨迹高度估的字号 */
export interface OcrPageLine {
  text: string
  /** 各字符概率的均值 */
  conf: number
  x: number
  y: number
  w: number
  h: number
  base: number
  size: number
}

/** 与请求的页码逐页同序；每页的行按（上缘、左缘）排好 */
export interface OcrRecognizeResult {
  pages: OcrPageLine[][]
}

export interface OcrProgress {
  done: number
  total: number
}

/* ── 论文元数据、分类、AI 助手 ── */

/** 一篇论文的元数据：联网查到的（Crossref / OpenAlex）、从 PDF 里取的、以及 AI 生成的
 *  （标题翻译、简介）。查不到或还没查的项为 null */
export interface PaperMeta {
  reading_id: number
  doi: string | null
  /** 论文标题：联网查到的为准，查不到时取 PDF 首页的大字标题 */
  title: string | null
  /** 中文标题：外文论文由 AI 翻译，中文论文就是原标题 */
  title_zh: string | null
  /** 英文标题：中文论文由 AI 翻译，外文论文就是原标题 */
  title_en: string | null
  journal: string | null
  issn: string | null
  publisher: string | null
  year: string | null
  authors: string[]
  is_oa: boolean | null
  oa_url: string | null
  abstract: string | null
  keywords: string[]
  impact_factor: number | null
  /** JCR 分区（Q1–Q4），要有 EasyScholar 密钥才查得到 */
  jcr_quartile: string | null
  /** 中科院分区（1 区–4 区），要有 EasyScholar 密钥才查得到 */
  cas_zone: string | null
  /** 其它收录与评级：EI、CCF、北大核心、Top 期刊…… */
  zone_tags: string[]
  cited_by: number | null
  /** 学科方向（OpenAlex 的主题分类） */
  field: string | null
  /** AI 写的中文简介 */
  summary: string | null
  /** pending 还没查；ok 查到了；not_found 查不到；offline 断网或接口不通；failed 出错 */
  lookup_status: 'pending' | 'ok' | 'not_found' | 'offline' | 'failed'
  lookup_error: string | null
  lookup_at: string | null
  summary_at: string | null
  /** 正在后台生成的部分（不存库，返回给界面时临时带上） */
  busy?: { title: boolean; summary: boolean }
}

/** 书架条目 = 阅读记录 + 元数据 + 所属分类 */
export interface ShelfItem extends ReadingMeta {
  meta: PaperMeta | null
  categoryIds: number[]
}

export interface Category {
  id: number
  name: string
  color: string
  position: number
}

/** AI 助手的模型配置（渲染层看到的形态：没有密钥本体） */
export interface AiProfile {
  id: string
  name: string
  /** 厂商预设：glm / deepseek / kimi / openai / custom */
  provider: string
  baseUrl: string
  model: string
  hasKey: boolean
}

export interface AiSettingsView {
  profiles: AiProfile[]
  /** 讨论与简介用的配置 id */
  chat: string | null
  /** 标题翻译用的配置 id（默认与讨论相同） */
  light: string | null
  /** 段落翻译、公式识别用的配置（Anthropic 兼容格式） */
  translate: { baseUrl: string; model: string; hasKey: boolean }
  /** 可选的查询密钥：EasyScholar（期刊分区）、OpenAlex */
  keys: { easyscholar: boolean; openalex: boolean }
}

/** 保存设置时提交上来的一套配置。apiKey 不传表示不改动原来的密钥，传空串表示清掉 */
export interface AiProfileInput {
  id?: string
  name?: string
  provider?: string
  baseUrl?: string
  model?: string
  apiKey?: string
}

export interface AiSettingsInput {
  profiles: AiProfileInput[]
  chat?: string | null
  light?: string | null
  translate?: { baseUrl?: string; model?: string; apiKey?: string }
  keys?: { easyscholar?: string; openalex?: string }
}

export interface ChatSummary {
  id: number
  title: string
  created_at: string
  updated_at: string
}

export interface ChatMessage {
  id: number
  role: 'user' | 'assistant'
  content: string
  created_at: string
}

/** 流式输出的一段文字；done=true 是最后一段；error 非空表示中断 */
export interface ChatDelta {
  chatId: number
  delta: string
  done: boolean
  error?: string
}

export interface ChatSendResult {
  user: ChatMessage
  assistant: ChatMessage | null
  /** 读者点了停止：assistant 是停止前已经输出的部分（可能为空） */
  stopped?: boolean
  error?: string
}
