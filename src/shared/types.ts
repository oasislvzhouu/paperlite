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
  /** 不为空表示在回收站里（移出书架的时间，ISO 格式） */
  deleted_at?: string | null
  /** 这一篇的段落译文全部补齐过的时间；启动时的全局预翻译跳过这样的论文 */
  warmed_at?: string | null
}

export interface ImportResult {
  imported: ReadingMeta[]
  /** 已在书架中（SHA-256 相同）被跳过的文件名 */
  duplicates: string[]
  /** 非 PDF 文件名 */
  invalid: string[]
  /** 文件在回收站里：重新导入等于把它恢复回书架 */
  restored: ReadingMeta[]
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

/* ── 期刊指标 ── */

/** 一张分区表里的一行：大类分区、小类分区、是不是 Top 期刊 / 综述期刊 */
export interface JournalZone {
  /** 表名："新锐期刊分区表" / "期刊分区表（中科院分区表）" */
  table: string
  /** 版本："2026年3月发布"、"2025年3月升级版"，导入的文件是年份 */
  edition: string
  major: string | null
  /** 大类分区："1区" … "4区" */
  majorZone: string | null
  top: boolean | null
  review: boolean | null
  minors: JournalMinor[]
}

export interface JournalMinor {
  name: string
  zone: string | null
}

/** JCR：影响因子和它在每个学科里的分区、排名 */
export interface JcrEntry {
  year: string
  impactFactor: number | null
  categories: Array<{ category: string; quartile: string | null; rank: string | null }>
}

/** 一本期刊的指标，由几路数据合成：LetPub 的公开页面、用户导入的数据文件（JCR、分区表、CCF）、
 *  可选的 EasyScholar 接口。随元数据一起返回给界面，不单独存 */
export interface JournalInfo {
  /** none 还不知道期刊的 ISSN；pending 知道了但还没查；其余三种是上次查 LetPub 的结果 */
  state: 'none' | 'pending' | 'ok' | 'not_found' | 'error'
  name: string | null
  letpubId: number | null
  /** 中科院分区表（最新的一版） */
  cas: JournalZone | null
  /** 新锐期刊分区表（2026 年起发布） */
  xr: JournalZone | null
  jcr: JcrEntry | null
  /** 影响因子：有导入的 JCR 数据时是精确值，否则是 LetPub 列表页上的一位小数（approx） */
  impactFactor: number | null
  impactFactorApprox: boolean
  /** 五年影响因子 */
  if5: number | null
  hIndex: number | null
  citeScore: number | null
  sjr: number | null
  snip: number | null
  scopus: Array<{ subject: string; quartile: string; rank: string }>
  /** 自引率（百分数） */
  selfCite: number | null
  /** 年文章数 */
  perYear: number | null
  /** Gold OA 文章占比（百分数） */
  goldOa: number | null
  /** Yes / No / 混合OA */
  oa: string | null
  /** 收录类型：SCIE / SSCI / ESCI / AHCI … */
  indexed: string | null
  /** CCF 推荐等级，如 "A类"、"T1" */
  ccf: string | null
  /** 期刊分区表预警名单里的说明；"不在预警名单中" 表示没有 */
  warning: string | null
  /** LetPub 上的研究方向 */
  field: string | null
  publisher: string | null
  country: string | null
  /** 用到了哪些数据来源："LetPub"、"JCR 2025"、"中科院分区 2025"、"新锐分区 2026"、"CCF 2026" */
  source: string[]
  /** 上次查 LetPub 的时间 */
  fetchedAt: string | null
  error: string | null
}

/** 导入的数据文件概况（设置界面显示用） */
export interface JcrFileStatus {
  kind: 'jcr' | 'cas' | 'xr' | 'ccf'
  year: string
  rows: number
  /** CCF 目录是国际的还是中文的；其它文件为空串 */
  scope: '' | 'intl' | 'zh'
}

export interface JcrStatus {
  files: JcrFileStatus[]
  /** 最近一次从 LetPub 查到数据的时间 */
  letpubAt: string | null
}

export interface JcrImportResult {
  /** 每个文件的结果；没识别出的格式在 error 里说明 */
  files: Array<{ name: string; kind?: JcrFileStatus['kind']; year?: string; rows?: number; error?: string }>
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
  /** 期刊的全部 ISSN（印刷版、电子版），查期刊指标用 */
  issns: string[]
  publisher: string | null
  year: string | null
  /** 完整的出版日期（2023-12-14；只知道年月时是 2025-03），引文里用 */
  pub_date: string | null
  /** 卷、期、页码或文章号。原样存成字符串（期可能是 "S1"） */
  volume: string | null
  issue: string | null
  pages: string | null
  url: string | null
  /** 文献类型，决定引文里的标识（[J]、[C]、[D]……） */
  pub_type: PubType | null
  authors: string[]
  is_oa: boolean | null
  oa_url: string | null
  abstract: string | null
  keywords: string[]
  impact_factor: number | null
  /** JCR 分区（Q1–Q4）：配了 EasyScholar 密钥才有；导入数据文件的在 journal.jcr 里 */
  jcr_quartile: string | null
  /** 中科院分区（1 区–4 区）：配了 EasyScholar 密钥才有；其它来源在 journal.cas 里 */
  cas_zone: string | null
  /** 其它收录与评级：EI、CCF、北大核心、Top 期刊…… */
  zone_tags: string[]
  cited_by: number | null
  /** 学科方向（OpenAlex 的主题分类） */
  field: string | null
  /** AI 写的中文简介 */
  summary: string | null
  /** 用户自己的备注（几条合在一起，空行分隔） */
  remarks: string | null
  /** 用户手动改过的字段名。「重新获取论文信息」时不动它们 */
  edited: string[]
  /** pending 还没查；ok 查到了；not_found 查不到；offline 断网或接口不通；failed 出错 */
  lookup_status: 'pending' | 'ok' | 'not_found' | 'offline' | 'failed'
  lookup_error: string | null
  lookup_at: string | null
  summary_at: string | null
  /** 正在后台生成的部分（不存库，返回给界面时临时带上） */
  busy?: { title: boolean; summary: boolean }
  /** 期刊的分区、影响因子等指标（不存库，读的时候按 ISSN 现合成） */
  journalInfo?: JournalInfo | null
}

/** 文献类型 */
export type PubType =
  | 'journal' // 期刊论文 [J]
  | 'conference' // 会议论文 [C]
  | 'preprint' // 预印本
  | 'thesis' // 学位论文 [D]
  | 'book' // 专著 [M]
  | 'chapter' // 专著里的析出文献 [M]//
  | 'report' // 报告 [R]
  | 'software' // 软件 [CP]
  | 'webpage' // 网页等电子资源 [EB/OL]
  | 'other' // 其它 [Z]

/** 书架条目 = 阅读记录 + 元数据 + 所属分类 + 标签 + 笔记数 */
export interface ShelfItem extends ReadingMeta {
  meta: PaperMeta | null
  categoryIds: number[]
  /** 标签：手动打的在前，来源自动带的在后 */
  tags: string[]
  /** 高亮（带笔记的和不带的）的条数 */
  notes: number
}

/** 标签及其用到它的论文数。kind 0 是手动打的，1 是来源自动带的 */
export interface TagCount {
  tag: string
  kind: number
  count: number
}

/* ── 元数据编辑 ── */

/** 可以手动改的字段。字符串字段传 null 表示清空；authors、keywords 是字符串数组 */
export type MetaField =
  | 'title'
  | 'title_zh'
  | 'title_en'
  | 'journal'
  | 'publisher'
  | 'year'
  | 'pub_date'
  | 'volume'
  | 'issue'
  | 'pages'
  | 'url'
  | 'doi'
  | 'pub_type'
  | 'authors'
  | 'keywords'
  | 'abstract'
  | 'remarks'

export type MetaEdit = Partial<Record<MetaField, string | string[] | PubType | null>> & {
  /** 不再锁定这些字段：以后联网重查时可以覆盖它们 */
  unlock?: MetaField[]
}

/* ── 全文检索 ── */

export interface FtHit {
  readingId: number
  page: number
  /** 命中的一小段原文 */
  snippet: string
  /** 查询词在 snippet 里的 [start, end) 位置（不区分大小写匹配到的） */
  marks: Array<[number, number]>
}

export interface FtResult {
  hits: FtHit[]
  total: number
  /** 已经建好全文索引的论文数 */
  indexed: number
  /** 书架上总共有多少篇 */
  totalPapers: number
  /** 后台还在建索引 */
  building: boolean
  /** 后台建索引的进度（正在建时） */
  progress: { done: number; total: number } | null
}

/* ── 阅读统计 ── */

export type ReadingRange = '7d' | '30d' | 'all'

export interface ReadingDay {
  /** 本地日期 YYYY-MM-DD */
  day: string
  seconds: number
}

export interface ReadingTopPaper {
  readingId: number
  title: string
  seconds: number
}

export interface ReadingStats {
  range: ReadingRange
  totalSeconds: number
  /** 这段时间里读过（有记录）的天数 */
  activeDays: number
  /** 读过多少篇 */
  papers: number
  /** 每天一行，范围里没读的日子是 0；范围太长（全部）时只给最近 60 天 */
  byDay: ReadingDay[]
  /** 按阅读时长降序的前 20 篇 */
  byPaper: ReadingTopPaper[]
  /** 全部时间的累计（用来显示"累计读了多久"） */
  allTimeSeconds: number
  /** byDay 是不是被截断了（"全部"只画最近 60 天） */
  truncated: boolean
}

/** 导出带批注的 PDF 时，阅读器传来的"块序号 → 页码"信息 */
export interface AnnotBlockMeta {
  /** 页码（1 起） */
  page: number
  /** 跨页段落（高亮可能落在下一页） */
  cross: 'col' | 'page' | null
}

export interface AnnotExportResult {
  ok: boolean
  /** 用户在保存对话框里点了取消 */
  canceled?: boolean
  /** 写成批注的高亮数 / 没能在原文里对上的高亮数 */
  written: number
  skipped: number
  /** 另存到哪了 */
  path?: string
  error?: string
}

/* ── 查重与合并 ── */

export interface DupGroupItem {
  id: number
  title: string
  titleAlt: string | null
  authors: string[]
  journal: string | null
  year: string | null
  doi: string | null
  pages: string | null
  size_bytes: number
  page_count: number | null
  /** 高亮和笔记数 */
  notes: number
  last_page: number
  opened: boolean
  /** 建议保留这篇 */
  suggested: boolean
}

export interface DupGroup {
  /** 为什么算重复：DOI 相同 / 规范化后的标题相同 / 标题很像且第一作者相同、年份相近 */
  reason: 'doi' | 'title' | 'similar'
  /** 建议保留的那篇 id */
  suggest: number
  items: DupGroupItem[]
}

/** 合并时一条高亮在保留的那篇上的新位置（阅读器按文字重新对位后给出） */
export interface MovedHighlight {
  hlId: number
  block_index: number
  start: number
  end: number
}

export interface MergeResult {
  ok: boolean
  error?: string
  movedHighlights: number
  /** 没能在保留那篇里对上的高亮数（它们留在回收站里的原篇上） */
  lostHighlights: number
  movedChats: number
  /** 合并完移进回收站的原篇 id */
  trashed: number[]
}

/* ── 参考文献面板 ── */

/** 文后参考文献里的一条（从排版后的参考文献区解析出来） */
export interface RefEntry {
  /** 条目编号（[1] → 1）；没有编号为 null */
  number: number | null
  text: string
  doi: string | null
  /** 从原文里猜出来的题名（带引号的最先，其次 [J] 这类标识前面的那段）；猜不出为 null */
  title: string | null
  /** 书架上对应的论文 id；不在书架为 null */
  readingId: number | null
}

/** "引用它的论文"里的一条（OpenAlex） */
export interface CitingEntry {
  title: string
  doi: string | null
  year: string | null
  journal: string | null
  authors: string
  /** 已在书架上对应的论文 id；没有为 null */
  readingId: number | null
}

export interface CitingResult {
  ok: boolean
  /** 这篇没有 DOI，查不了 */
  noDoi?: boolean
  error?: string
  /** OpenAlex 上的被引总数 */
  total: number
  entries: CitingEntry[]
}

/* ── 引文 ── */

export type CiteStyle = 'gbt7714' | 'bibtex'

/* ── 从 Zotero 导入 ── */

/** 扫了一遍本机的 Zotero 库之后看到的东西 */
export interface ZoteroScan {
  ok: boolean
  error?: string
  dataDir: string
  /** 用户库里的条目数（不含附件、笔记、订阅源里的条目） */
  itemCount: number
  /** 其中有 PDF 的 */
  withPdf: number
  /** PDF 文件个数（同一个文件的重复记录算一个） */
  pdfCount: number
  collectionNames: string[]
  tagCount: number
  /** Zotero 里 PDF 上的批注数、用户自己写的笔记数（这两样不搬，告诉用户一声） */
  annotationCount: number
  noteCount: number
  items: ZoteroEntry[]
}

export interface ZoteroEntry {
  /** Zotero 里这个条目的 key */
  key: string
  itemType: string
  title: string
  year: string | null
  journal: string | null
  pdfs: number
  /** new 还没导入；on_shelf 书架上已有同一个文件（导入时只补充信息）；trashed 同一个文件在回收站里（导入时会恢复）；
   *  imported 以前导入过；no_pdf 没有 PDF */
  state: 'new' | 'on_shelf' | 'trashed' | 'imported' | 'no_pdf'
  /** 对应的书架条目 */
  readingIds: number[]
  collections: string[]
  tags: number
}

export interface ZoteroProgress {
  done: number
  total: number
  title: string
}

export interface ZoteroImportResult {
  imported: ReadingMeta[]
  /** PDF 本来就在书架上、这次只补了元数据 / 分类 / 标签的条目 id */
  merged: number[]
  /** 没能导入的：文件名和原因 */
  failed: string[]
  /** 选了但没有 PDF 的条目标题 */
  noPdf: string[]
  alreadyImported: number
  /** 新建的分类数、写进去的标签数（次）、恢复的阅读进度数 */
  categories: number
  tags: number
  progress: number
  /** 从 Zotero（Chartero 插件）搬来的历史阅读时长：多少秒、多少天 */
  historySeconds: number
  historyDays: number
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

/* ── 论文下载与导入 ── */

/** 这篇论文归哪个库（对应「论文下载」系统的适配器）；其它出版社只能靠开放获取副本 */
export type FetchDb = 'springer' | 'ieee' | 'sciencedirect' | 'other'

/** 用户输入的一行（DOI / 标题 / 链接）识别出来的论文 */
export interface FetchItem {
  id: string
  /** 用户输入的那一行 */
  line: string
  kind: 'doi' | 'url' | 'title'
  doi: string | null
  /** ScienceDirect 的 PII、IEEE 的文章号 */
  ident: string | null
  db: FetchDb
  title: string | null
  journal: string | null
  year: string | null
  /** OpenAlex 标成开放获取 */
  oa: boolean
  /** OpenAlex 报告有 arXiv 副本：先走公网，不必登录 VPN */
  tryOaFirst: boolean
  /** ready 可以下载；on_shelf 书架上已有；local 下载系统的目录里已有、直接导入；unresolved 认不出是哪篇 */
  state: 'ready' | 'on_shelf' | 'local' | 'unresolved'
  localPath: string | null
  error: string | null
}

export interface FetchSettings {
  /** 「论文下载」系统的目录（里面有 downloader.py、config.json） */
  systemDir: string
  /** 用来跑它的 Python；空串表示自动找 */
  python: string
}

export interface FetchStatus {
  ok: boolean
  problems: string[]
  systemDir: string
  python: string
  /** 「论文下载」系统的另一个任务正在跑（同一时间只能有一个 VPN 会话） */
  busy: boolean
  busyBy: string[]
  /** 本窗口正跑着下载 */
  running: boolean
  /** 自动任务的时段（每天 04:00–07:30 的日报、周一 09:00 起的每周下载），这时登录会把它们挤掉线 */
  scheduleWarning: string | null
}

export interface FetchEvent {
  type: 'phase' | 'log' | 'item' | 'done' | 'fatal' | 'exit'
  phase?: 'start' | 'oa' | 'vpn'
  level?: string
  msg?: string
  /** type=item 时 */
  id?: string
  status?: 'ok' | 'no_pdf' | 'rate_limited' | 'unsupported' | 'error' | 'skipped'
  title?: string
  source?: string
  path?: string | null
  /** 下载成功并导入书架后的条目 id；书架上本来就有（内容重复）时为 null 且 duplicate=true */
  readingId?: number | null
  duplicate?: boolean
  ok?: number
  total?: number
  stopped?: boolean
}

/** 「论文下载」系统 history.json 里的一条：以前（周任务、日报或别的途径）下载过的论文 */
export interface HistoryEntry {
  key: string
  title: string
  date: string
  path: string
  db: string
  doi: string | null
  inLibrary: boolean
}

/* ── 大模型用量统计 ── */

/** 这次调用是干什么的 */
export type UsagePurpose = 'translate' | 'title' | 'summary' | 'chat' | 'formula' | 'explain' | 'page' | 'test'

export type UsageRange = 'today' | '7d' | '30d' | 'all'

export interface UsageTotals {
  /** 调用次数（失败的也算） */
  calls: number
  failed: number
  /** 其中接口没有返回用量的次数 */
  unknown: number
  /** 没命中缓存的输入 tokens */
  input: number
  output: number
  /** 命中缓存的输入 tokens */
  cacheRead: number
  /** 写入缓存的输入 tokens */
  cacheWrite: number
  /** 按用户填的单价估算的费用（元）；没填单价时为 null */
  cost: number | null
}

export interface UsageGroup extends UsageTotals {
  key: string
  /** 用途的中文名，或者模型名 */
  label: string
  /** 模型这一路属于哪套配置（厂商） */
  sub?: string
}

export interface UsageDay {
  day: string
  calls: number
  input: number
  output: number
  cost: number | null
}

/** 单价：元 / 百万 tokens。cached 没填时缓存命中按 input 的价格算 */
export interface UsagePrices {
  [model: string]: { input?: number; cached?: number; output?: number }
}

export interface UsageStats {
  range: UsageRange
  /** 这段时间实际有记录的天数 */
  days: number
  totals: UsageTotals
  byPurpose: UsageGroup[]
  byModel: UsageGroup[]
  byDay: UsageDay[]
  prices: UsagePrices
  /** 这段时间里调用过、但还没填全单价的模型 */
  unpriced: string[]
  /** 单价编辑区列出的模型：调用过的 + 当前配置的 */
  priceModels: string[]
}
