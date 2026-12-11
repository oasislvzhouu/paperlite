import { contextBridge, ipcRenderer } from 'electron'
import type {
  ImportResult,
  OcrProgress,
  OcrRecognizeResult,
  OpenReadingResult,
  ReadingMeta
} from '../shared/types'

/**
 * 渲染进程唯一的 IPC 出口。
 * 设计原则（吸取逆向 Scholaread 的教训）：
 * - 每个 IPC 通道职责单一、名字带命名空间，不搞万能分发口
 * - 渲染层拿不到文件系统路径之外的任何东西；PDF/缩略图一律走 paperlite:// 协议
 */
const api = {
  listReadings: (): Promise<ReadingMeta[]> => ipcRenderer.invoke('library:list'),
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
  translationsPrefetch: (texts: string[]): Promise<{ cached: number; queued: number }> =>
    ipcRenderer.invoke('translations:prefetch', texts),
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
  thumbUrl: (id: number): string => `paperlite://thumb/${id}`
}

contextBridge.exposeInMainWorld('paperlite', api)

export type PaperliteApi = typeof api
