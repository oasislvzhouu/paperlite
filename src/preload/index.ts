import { contextBridge, ipcRenderer, webUtils } from 'electron'
import type {
  AiProfileInput,
  AiSettingsInput,
  AiSettingsView,
  AnnotBlockMeta,
  AnnotExportResult,
  Category,
  ChatDelta,
  ChatMessage,
  ChatSendResult,
  ChatSummary,
  CitingResult,
  CiteStyle,
  DupGroup,
  FetchEvent,
  FetchItem,
  FtResult,
  FetchSettings,
  FetchStatus,
  HistoryEntry,
  ImportResult,
  JcrImportResult,
  JcrStatus,
  MergeResult,
  MetaEdit,
  MovedHighlight,
  OcrProgress,
  OcrRecognizeResult,
  OpenReadingResult,
  PaperMeta,
  ReadingRange,
  ReadingStats,
  ShelfItem,
  TagCount,
  UsagePrices,
  UsageRange,
  UsageStats,
  ZoteroImportResult,
  ZoteroProgress,
  ZoteroScan
} from '../shared/types'

/**
 * 渲染进程唯一的 IPC 出口。
 * 设计原则（吸取逆向 Scholaread 的教训）：
 * - 每个 IPC 通道职责单一、名字带命名空间，不搞万能分发口
 * - 渲染层拿不到文件系统路径之外的任何东西；PDF/缩略图一律走 paperlite:// 协议
 */
const api = {
  listReadings: (): Promise<ShelfItem[]> => ipcRenderer.invoke('library:list'),
  importPdfs: (): Promise<ImportResult> => ipcRenderer.invoke('library:import'),
  deleteReading: (id: number): Promise<boolean> => ipcRenderer.invoke('library:delete', id),
  openReading: (id: number): Promise<OpenReadingResult | null> =>
    ipcRenderer.invoke('reader:open', id),
  saveProgress: (id: number, page: number, pageCount: number | null): Promise<boolean> =>
    ipcRenderer.invoke('reader:saveProgress', id, page, pageCount),
  saveThumb: (id: number, dataUrl: string): Promise<boolean> =>
    ipcRenderer.invoke('library:saveThumb', id, dataUrl),
  llmStatus: (): Promise<{ baseUrl: string; model: string; hasKey: boolean }> =>
    ipcRenderer.invoke('llm:status'),
  explainImage: (dataUrl: string, kind: 'formula' | 'figure'): Promise<string> =>
    ipcRenderer.invoke('vision:explain', dataUrl, kind),
  /** doneOffset = 已有缓存的段数：进度按全篇段落计数（含已有译文的段） */
  translateParagraphs: (texts: string[], lang?: string, doneOffset = 0): Promise<string[]> =>
    ipcRenderer.invoke('translate:paragraphs', texts, lang ?? 'zh-CN', doneOffset),
  translationsGet: (texts: string[], lang?: string): Promise<Record<string, string>> =>
    ipcRenderer.invoke('translations:get', texts, lang ?? 'zh-CN'),
  translationsPut: (items: Array<{ text: string; trans: string }>, lang?: string): Promise<boolean> =>
    ipcRenderer.invoke('translations:put', items, lang ?? 'zh-CN'),
  /** readingId 给了的话，这篇的译文全部补齐后主进程会记一笔，启动时的全局预翻译以后跳过它 */
  translationsPrefetch: (texts: string[], readingId?: number): Promise<{ cached: number; queued: number }> =>
    ipcRenderer.invoke('translations:prefetch', texts, readingId),
  /** 主进程翻译器空闲信号（全局预翻译排队时用于让路） */
  translatorBusy: (): Promise<boolean> => ipcRenderer.invoke('translator:busy'),
  /** 扫描件文字识别：哪些页要整页识别（页码从 1 起） */
  ocrDetectPages: (readingId: number): Promise<number[]> => ipcRenderer.invoke('ocr:detect', readingId),
  /** 整页识别这些页；返回与 pages 同序的文字行 */
  ocrRecognize: (readingId: number, pages: number[]): Promise<OcrRecognizeResult> =>
    ipcRenderer.invoke('ocr:recognize', readingId, pages),
  ocrStatus: (): Promise<{ ready: boolean }> => ipcRenderer.invoke('ocr:status'),
  /** 识别进度（已完成的页数）。返回取消订阅函数 */
  onOcrProgress: (cb: (p: OcrProgress) => void): (() => void) => {
    const listener = (_e: unknown, p: OcrProgress): void => cb(p)
    ipcRenderer.on('ocr:progress', listener as never)
    return () => ipcRenderer.removeListener('ocr:progress', listener)
  },
  pageParseGet: (readingId: number, page: number): Promise<string | null> =>
    ipcRenderer.invoke('pageparse:get', readingId, page),
  pageParsePut: (readingId: number, page: number, blocksJson: string): Promise<boolean> =>
    ipcRenderer.invoke('pageparse:put', readingId, page, blocksJson),
  pageParseParse: (dataUrl: string): Promise<string> =>
    ipcRenderer.invoke('pageparse:parse', dataUrl),
  recognizeFormula: (dataUrl: string): Promise<string> =>
    ipcRenderer.invoke('formula:recognize', dataUrl),
  listHighlights: (readingId: number): Promise<Array<{
    id: number; block_index: number; start_offset: number; end_offset: number
    text: string; color: string; note: string
  }>> => ipcRenderer.invoke('highlights:list', readingId),
  addHighlight: (readingId: number, bi: number, start: number, end: number, text: string, color: string, note: string): Promise<number> =>
    ipcRenderer.invoke('highlights:add', readingId, bi, start, end, text, color, note),
  updateHighlight: (id: number, color: string | null, note: string | null): Promise<boolean> =>
    ipcRenderer.invoke('highlights:update', id, color, note),
  removeHighlight: (id: number): Promise<boolean> =>
    ipcRenderer.invoke('highlights:remove', id),
  /** 订阅翻译进度（导入预翻译 + 手动翻译），返回取消订阅函数。
   *  aborted=true 表示接口持续报错、提前结束 */
  onTranslationProgress: (
    cb: (p: { done: number; total: number; kind: string; aborted?: boolean }) => void
  ): (() => void) => {
    const listener = (_e: unknown, p: { done: number; total: number; kind: string; aborted?: boolean }): void =>
      cb(p)
    ipcRenderer.on('translation:progress', listener as never)
    return () => ipcRenderer.removeListener('translation:progress', listener as never)
  },
  pdfUrl: (id: number): string => `paperlite://pdf/${id}`,
  thumbUrl: (id: number): string => `paperlite://thumb/${id}`,

  /* ── 导入与分类 ── */
  /** 拖进窗口的文件 → 本地路径（Electron 32 起渲染层拿到的 File 不再带 path） */
  pathForFile: (file: File): string => webUtils.getPathForFile(file),
  importPdfPaths: (paths: string[]): Promise<ImportResult> => ipcRenderer.invoke('library:importPaths', paths),
  listCategories: (): Promise<Category[]> => ipcRenderer.invoke('category:list'),
  addCategory: (name: string): Promise<{ category: Category | null; error?: string }> =>
    ipcRenderer.invoke('category:add', name),
  updateCategory: (
    id: number,
    patch: { name?: string; color?: string }
  ): Promise<{ category: Category | null; error?: string }> =>
    ipcRenderer.invoke('category:update', id, patch),
  deleteCategory: (id: number): Promise<boolean> => ipcRenderer.invoke('category:delete', id),
  setReadingCategories: (readingId: number, ids: number[]): Promise<number[]> =>
    ipcRenderer.invoke('category:setForReading', readingId, ids),
  /** 书架上的论文有增减（比如在另一个窗口里导入了），返回取消订阅函数 */
  onLibraryChanged: (cb: () => void): (() => void) => {
    const listener = (): void => cb()
    ipcRenderer.on('library:changed', listener as never)
    return () => ipcRenderer.removeListener('library:changed', listener as never)
  },

  /* ── 回收站 ── */
  listTrash: (): Promise<ShelfItem[]> => ipcRenderer.invoke('library:listTrash'),
  /** 从回收站放回书架 */
  restoreReading: (id: number): Promise<boolean> => ipcRenderer.invoke('library:restore', id),
  /** 彻底删掉回收站里的一篇（文件挪进数据目录的 trash，不直接删） */
  purgeReading: (id: number): Promise<boolean> => ipcRenderer.invoke('library:purge', id),
  /** 清空回收站，返回删掉的篇数 */
  emptyTrash: (): Promise<number> => ipcRenderer.invoke('library:emptyTrash'),
  /** 把几篇移出书架（进回收站），返回成功的篇数 */
  deleteReadings: (ids: number[]): Promise<number> => ipcRenderer.invoke('library:deleteMany', ids),
  /** 给几篇论文加进分类（多选时用） */
  addCategoryToReadings: (readingIds: number[], ids: number[]): Promise<boolean> =>
    ipcRenderer.invoke('category:addToReadings', readingIds, ids),

  /* ── 标签 ── */
  listTags: (): Promise<TagCount[]> => ipcRenderer.invoke('tag:list'),
  addTag: (readingId: number, tag: string): Promise<number> => ipcRenderer.invoke('tag:add', readingId, tag),
  removeTag: (readingId: number, tag: string): Promise<number> => ipcRenderer.invoke('tag:remove', readingId, tag),
  addTagToReadings: (readingIds: number[], tag: string): Promise<number> => ipcRenderer.invoke('tag:addToReadings', readingIds, tag),
  renameTag: (oldName: string, newName: string): Promise<{ ok: boolean; count?: number; error?: string }> =>
    ipcRenderer.invoke('tag:rename', oldName, newName),
  deleteTag: (name: string): Promise<number> => ipcRenderer.invoke('tag:delete', name),

  /* ── 手动编辑论文信息 ── */
  /** 保存手动改的字段。改过的字段以后联网重查时不会被覆盖 */
  saveMetaEdit: (readingId: number, edits: MetaEdit): Promise<PaperMeta | null> => ipcRenderer.invoke('meta:saveEdit', readingId, edits),

  /* ── 引文 ── */
  /** 几篇论文的参考文献表（按传入的顺序）。citeCopy 顺便写进剪贴板，返回生成的文字 */
  citeText: (ids: number[], style: CiteStyle): Promise<string> => ipcRenderer.invoke('cite:text', ids, style),
  citeCopy: (ids: number[], style: CiteStyle): Promise<string> => ipcRenderer.invoke('cite:copy', ids, style),

  /* ── 阅读统计 ── */
  /** 记一笔阅读时长（秒）；阅读器结算时长时调用 */
  logReadTime: (readingId: number, seconds: number): Promise<boolean> => ipcRenderer.invoke('readlog:add', readingId, seconds),
  readingStats: (range: ReadingRange): Promise<ReadingStats> => ipcRenderer.invoke('stats:reading', range),

  /* ── 全文检索 ── */
  ftSearch: (query: string): Promise<FtResult> => ipcRenderer.invoke('ft:search', query),
  ftStatus: (): Promise<FtResult> => ipcRenderer.invoke('ft:status'),
  ftReindex: (): Promise<boolean> => ipcRenderer.invoke('ft:reindex'),

  /* ── 导出带高亮的 PDF ── */
  /** blocksMeta：每块（按阅读器的块序号）的页码和跨页标记。targetPath 一般不给（弹保存对话框），给了就直接存到那 */
  exportAnnotatedPdf: (readingId: number, blocksMeta: AnnotBlockMeta[], targetPath?: string): Promise<AnnotExportResult> =>
    ipcRenderer.invoke('annot:export', readingId, blocksMeta, targetPath),

  /* ── 查重与合并 ── */
  findDuplicates: (): Promise<DupGroup[]> => ipcRenderer.invoke('dups:find'),
  mergeReadings: (keepId: number, otherIds: number[], moved: MovedHighlight[]): Promise<MergeResult> =>
    ipcRenderer.invoke('dups:merge', keepId, otherIds, moved),

  /* ── 参考文献面板 ── */
  /** 把参考文献条目和书架对上，返回各自对应的书架论文 id（不在书架为 null） */
  matchRefs: (entries: Array<{ doi?: string | null; title?: string | null }>): Promise<Array<number | null>> =>
    ipcRenderer.invoke('refs:match', entries),
  /** 查引用这篇的论文（OpenAlex） */
  citingRefs: (readingId: number): Promise<CitingResult> => ipcRenderer.invoke('refs:citing', readingId),

  /* ── 从 Zotero 导入 ── */
  /** Zotero 的数据目录在哪（没装 Zotero 或者找不到时为 null） */
  zoteroDataDir: (): Promise<string | null> => ipcRenderer.invoke('zotero:dataDir'),
  /** 扫一遍 Zotero 的库，每篇标出书架上有没有 */
  zoteroScan: (dataDir?: string): Promise<ZoteroScan> => ipcRenderer.invoke('zotero:scan', dataDir),
  zoteroImport: (dataDir: string, keys: string[], opts: { collections: boolean; tags: boolean; progress: boolean }): Promise<ZoteroImportResult> =>
    ipcRenderer.invoke('zotero:import', dataDir, keys, opts),
  onZoteroProgress: (cb: (p: ZoteroProgress) => void): (() => void) => {
    const listener = (_e: unknown, p: ZoteroProgress): void => cb(p)
    ipcRenderer.on('zotero:progress', listener as never)
    return () => ipcRenderer.removeListener('zotero:progress', listener as never)
  },
  /** 分类有增删改（比如在别的入口改的），返回取消订阅函数 */
  onCategoriesChanged: (cb: () => void): (() => void) => {
    const listener = (): void => cb()
    ipcRenderer.on('category:changed', listener as never)
    return () => ipcRenderer.removeListener('category:changed', listener as never)
  },

  /* ── 论文信息 ── */
  /** 重新联网查一遍这篇论文的信息（查完才返回；标题翻译和简介在后台继续） */
  refreshMeta: (readingId: number): Promise<PaperMeta | null> => ipcRenderer.invoke('meta:refresh', readingId),
  regenerateSummary: (readingId: number): Promise<boolean> => ipcRenderer.invoke('summary:regenerate', readingId),
  /** 某篇论文的信息更新了（查到了、简介生成好了），返回取消订阅函数 */
  onMetaUpdated: (cb: (readingId: number) => void): (() => void) => {
    const listener = (_e: unknown, readingId: number): void => cb(readingId)
    ipcRenderer.on('meta:updated', listener as never)
    return () => ipcRenderer.removeListener('meta:updated', listener as never)
  },
  /** 重新查这本期刊（LetPub 上没查到、或者出错之后） */
  refreshJournal: (readingId: number): Promise<PaperMeta | null> => ipcRenderer.invoke('journal:refresh', readingId),
  /** 导入了哪些期刊数据文件 */
  jcrStatus: (): Promise<JcrStatus> => ipcRenderer.invoke('jcr:status'),
  /** 导入期刊数据文件（JCR、分区表、CCF 目录的 CSV）。不给路径就弹文件选择框 */
  jcrImport: (paths?: string[]): Promise<JcrImportResult> => ipcRenderer.invoke('jcr:import', paths),

  /* ── 大模型用量统计 ── */
  /** 某段时间里的调用次数、tokens、按用途 / 模型 / 每天的明细 */
  usageStats: (range: UsageRange): Promise<UsageStats> => ipcRenderer.invoke('usage:stats', range),
  usageClear: (): Promise<boolean> => ipcRenderer.invoke('usage:clear'),
  /** 保存各模型的单价（元 / 百万 tokens），整份替换 */
  usageSavePrices: (prices: UsagePrices): Promise<UsagePrices> => ipcRenderer.invoke('usage:prices:save', prices),

  /* ── 论文下载与导入 ── */
  /** 「论文下载」系统找得到吗、它的别的任务在不在跑、现在是不是自动任务的时段 */
  fetchStatus: (): Promise<FetchStatus> => ipcRenderer.invoke('fetch:status'),
  fetchSaveSettings: (input: Partial<FetchSettings>): Promise<FetchSettings> => ipcRenderer.invoke('fetch:saveSettings', input),
  /** 把用户粘贴的几行（DOI / 标题 / 链接）认成一篇篇论文，顺带查书架上有没有、以前下没下过 */
  fetchResolve: (lines: string[]): Promise<FetchItem[]> => ipcRenderer.invoke('fetch:resolve', lines),
  /** 下载系统最近下过的论文，以及各自是不是已经在书架上 */
  fetchHistory: (days?: number): Promise<HistoryEntry[]> => ipcRenderer.invoke('fetch:history', days),
  /** 开始下载并导入（一次一个任务）。进度经 onFetchEvent 推过来 */
  fetchStart: (items: FetchItem[]): Promise<boolean> => ipcRenderer.invoke('fetch:start', items),
  fetchCancel: (): Promise<boolean> => ipcRenderer.invoke('fetch:cancel'),
  fetchImportPaths: (paths: string[]): Promise<ImportResult> => ipcRenderer.invoke('fetch:importPaths', paths),
  onFetchEvent: (cb: (e: FetchEvent) => void): (() => void) => {
    const listener = (_e: unknown, e: FetchEvent): void => cb(e)
    ipcRenderer.on('fetch:event', listener as never)
    return () => ipcRenderer.removeListener('fetch:event', listener as never)
  },

  /* ── 与 AI 讨论论文 ── */
  listChats: (readingId: number): Promise<ChatSummary[]> => ipcRenderer.invoke('chat:list', readingId),
  createChat: (readingId: number): Promise<ChatSummary> => ipcRenderer.invoke('chat:create', readingId),
  deleteChat: (chatId: number): Promise<boolean> => ipcRenderer.invoke('chat:delete', chatId),
  listChatMessages: (chatId: number): Promise<ChatMessage[]> => ipcRenderer.invoke('chat:messages', chatId),
  /** 发一句提问。回复经 onChatDelta 一段段推过来，这里的返回值是最后存档的结果。
   *  mode 为 retry 时 text 留空：让模型重新回答这个对话里的最后一个问题 */
  sendChat: (chatId: number, text: string, context: string, mode?: 'send' | 'retry'): Promise<ChatSendResult> =>
    ipcRenderer.invoke('chat:send', chatId, text, context, mode ?? 'send'),
  abortChat: (chatId: number): Promise<boolean> => ipcRenderer.invoke('chat:abort', chatId),
  onChatDelta: (cb: (d: ChatDelta) => void): (() => void) => {
    const listener = (_e: unknown, d: ChatDelta): void => cb(d)
    ipcRenderer.on('chat:delta', listener as never)
    return () => ipcRenderer.removeListener('chat:delta', listener as never)
  },

  /* ── 模型设置（密钥只在主进程） ── */
  aiSettings: (): Promise<AiSettingsView> => ipcRenderer.invoke('ai:settings'),
  aiSave: (input: AiSettingsInput): Promise<AiSettingsView> => ipcRenderer.invoke('ai:save', input),
  /** 取某个配置可用的模型名（apiKey 留空则用已保存的密钥） */
  aiModels: (input: AiProfileInput): Promise<string[]> => ipcRenderer.invoke('ai:models', input),
  aiTest: (input: AiProfileInput): Promise<{ ok: boolean; message: string; ms: number }> =>
    ipcRenderer.invoke('ai:test', input),
  /** 在系统浏览器里打开链接（界面里的外链用） */
  openExternal: (url: string): Promise<boolean> => ipcRenderer.invoke('shell:openExternal', url)
}

contextBridge.exposeInMainWorld('paperlite', api)

export type PaperliteApi = typeof api
