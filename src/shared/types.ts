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
