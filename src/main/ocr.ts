/**
 * 扫描件文字识别（主进程侧）：模型文件的查找与下载、OCR worker 的调度、识别结果缓存。
 *
 * 模型是 PaddleOCR 的 PP-OCR（ONNX，Apache-2.0）：检测 ch_PP-OCRv5_det_mobile 4.8MB，
 * 识别 PP-OCRv6_rec_small 21MB——中、英、日等 50 种文字在同一个识别模型里，中英混排
 * 不用切语言（中文期刊扫描件上实测 v6 small 比 v5 mobile 准，速度相当）。
 * 模型与字典优先取应用目录下的 resources/ocr，没有就下载到用户数据目录（校验 SHA-256）。
 * 取不到模型时 OCR 整体不启用，阅读器退回 PDF 自带的文字层。
 */
import { app, net } from 'electron'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { Worker, type Transferable } from 'node:worker_threads'
import type { OcrPageLine, OcrProgress, OcrRecognizeResult } from '../shared/types'
import { getDb, resolveReadingById } from './db'
import { OCR_MODEL_TAG } from './ocr-core'

interface ModelFile {
  name: string
  sha256: string
  // 下载源：ModelScope 在国内直连可用，排第一；备选 HuggingFace
  urls: string[]
}

const SCOPE = 'https://www.modelscope.cn/models/RapidAI/RapidOCR/resolve/master'
const HF = 'https://huggingface.co/SWHL/RapidOCR/resolve/main'
const FILES: ModelFile[] = [
  {
    name: 'ch_PP-OCRv5_det_mobile.onnx',
    sha256: '4d97c44a20d30a81aad087d6a396b08f786c4635742afc391f6621f5c6ae78ae',
    urls: [`${SCOPE}/onnx/PP-OCRv5/det/ch_PP-OCRv5_det_mobile.onnx`, `${HF}/onnx/PP-OCRv5/det/ch_PP-OCRv5_det_mobile.onnx`],
  },
  {
    name: 'PP-OCRv6_rec_small.onnx',
    sha256: '6f327246b50388f3c176ae304bd95767ea6dc0c9ae92153ef8cbe210b3c14884',
    urls: [`${SCOPE}/onnx/PP-OCRv6/rec/PP-OCRv6_rec_small.onnx`, `${HF}/onnx/PP-OCRv6/rec/PP-OCRv6_rec_small.onnx`],
  },
  {
    name: 'ppocrv6_dict.txt',
    sha256: 'b5f2bfe2bdd9448429e3e82b51c789775d9b42f2403d082b00662eb77e401c5d',
    urls: [
      `${SCOPE}/paddle/PP-OCRv6/rec/PP-OCRv6_rec_small/ppocrv6_dict.txt`,
      'https://raw.githubusercontent.com/PaddlePaddle/PaddleOCR/main/ppocr/utils/dict/ppocrv6_dict.txt',
    ],
  },
]

/** 一份 PDF 最多识别多少页：每页约一两秒，再多的页先不管（大部头扫描书） */
const OCR_MAX_PAGES = 80

const sha256File = (file: string): string => createHash('sha256').update(readFileSync(file)).digest('hex')

const candidates = (name: string): string[] => [
  join(app.getAppPath(), 'resources', 'ocr', name),
  join(app.getPath('userData'), 'ocr-models', name),
]

async function download(urls: string[], dest: string): Promise<void> {
  mkdirSync(dirname(dest), { recursive: true })
  let lastErr: unknown = null
  for (const url of urls) {
    try {
      console.log(`[paperlite-ocr] 下载 ${url}`)
      const res = await net.fetch(url)
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const buf = Buffer.from(await res.arrayBuffer())
      writeFileSync(`${dest}.part`, buf)
      renameSync(`${dest}.part`, dest)
      return
    } catch (err) {
      lastErr = err
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr))
}

/** 找一份校验和正确的文件：现有目录里没有就下载。失败返回 null */
async function ensureFile(f: ModelFile): Promise<string | null> {
  for (const file of candidates(f.name)) {
    try {
      if (existsSync(file) && sha256File(file) === f.sha256) return file
    } catch {
      /* 换下一个位置 */
    }
  }
  const dest = candidates(f.name)[1]
  try {
    await download(f.urls, dest)
    if (sha256File(dest) === f.sha256) return dest
  } catch (err) {
    console.warn(`[paperlite-ocr] ${f.name} 下载失败：`, err)
  }
  return null
}

interface ModelPaths {
  detPath: string
  recPath: string
  dictPath: string
}

let filesPromise: Promise<ModelPaths | null> | null = null
const ensureFiles = (): Promise<ModelPaths | null> => {
  if (!filesPromise)
    filesPromise = (async () => {
      const [detPath, recPath, dictPath] = await Promise.all(FILES.map(ensureFile))
      return detPath && recPath && dictPath ? { detPath, recPath, dictPath } : null
    })().catch((err) => {
      console.warn('[paperlite-ocr] 模型文件准备失败：', err)
      return null
    })
  return filesPromise
}

/** 模型是否已就绪（不触发下载）：设置界面显示用 */
export function ocrStatus(): { ready: boolean } {
  const ok = (f: ModelFile): boolean =>
    candidates(f.name).some((file) => {
      try {
        return existsSync(file) && sha256File(file) === f.sha256
      } catch {
        return false
      }
    })
  return { ready: FILES.every(ok) }
}

/* ── worker 调度 ── */

interface Pending {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  resolve: (v: any) => void
  reject: (e: Error) => void
}

let worker: Worker | null = null
let openSha = ''
const pending = new Map<number, Pending>()
let seq = 0
let progressSink: ((p: OcrProgress) => void) | null = null

function spawnWorker(): Worker {
  const w = new Worker(join(__dirname, 'ocr-worker.js'))
  w.on('message', (msg: { id?: number; ok?: boolean; result?: unknown; error?: string; type?: string; done?: number; total?: number }) => {
    if (msg?.type === 'progress') {
      progressSink?.({ done: Number(msg.done ?? 0), total: Number(msg.total ?? 0) })
      return
    }
    const p = typeof msg.id === 'number' ? pending.get(msg.id) : undefined
    if (!p) return
    pending.delete(msg.id as number)
    if (msg.ok) p.resolve(msg.result)
    else p.reject(new Error(msg.error ?? 'OCR 失败'))
  })
  w.on('exit', (code) => {
    if (worker !== w) return
    worker = null
    openSha = ''
    for (const p of pending.values()) p.reject(new Error(`OCR worker 已退出（${code}）`))
    pending.clear()
  })
  w.on('error', (err) => console.warn('[paperlite-ocr] worker 异常：', err))
  return w
}

function call<T>(type: 'open' | 'detect' | 'recognize', payload: Record<string, unknown>, transfer?: readonly Transferable[]): Promise<T> {
  const w = worker ?? (worker = spawnWorker())
  return new Promise<T>((resolve, reject) => {
    const id = ++seq
    pending.set(id, { resolve, reject })
    try {
      w.postMessage({ id, type, ...payload }, transfer ?? [])
    } catch (err) {
      pending.delete(id)
      reject(err instanceof Error ? err : new Error(String(err)))
    }
  })
}

/** 让 worker 打开这份 PDF（同一份不重复打开）；返回 null 表示模型不可用或打不开 */
async function openInWorker(readingId: number): Promise<string | null> {
  const row = resolveReadingById(readingId)
  if (!row) return null
  const files = await ensureFiles()
  if (!files) return null
  if (worker && openSha === row.sha256) return row.sha256
  const buf = readFileSync(row.file_path)
  // postMessage 会转移这份缓冲区的所有权，拷一份出来，别动 Node 读文件用的那一块
  const bytes = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength)
  await call('open', { sha: row.sha256, bytes, ...files }, [bytes])
  openSha = row.sha256
  return row.sha256
}

const detectCache = new Map<string, number[]>()

/** 判页结果在本地库里的键（存在 ocr_pages 表里，lines 列放页码数组） */
const detectKey = (sha: string): string => `${sha}:${OCR_MODEL_TAG}:detect`

/**
 * 这份 PDF 里哪些页要整页识别（页码从 1 起）。判过的结果存进本地库：启动时的后台预翻译
 * 会对库里每篇走一遍提取管线，不存的话每次启动都要把所有 PDF 逐页看一遍
 */
export async function ocrDetectPages(readingId: number): Promise<number[]> {
  const row = resolveReadingById(readingId)
  if (!row) return []
  const hit = detectCache.get(row.sha256)
  if (hit) return hit
  try {
    const saved = getDb().prepare('SELECT lines FROM ocr_pages WHERE key = ?').get(detectKey(row.sha256)) as
      | { lines: string }
      | undefined
    if (saved) {
      const pages = JSON.parse(saved.lines) as number[]
      detectCache.set(row.sha256, pages)
      return pages
    }
  } catch {
    /* 库还没建好之类：现判 */
  }
  const sha = await openInWorker(readingId).catch((err) => {
    console.warn('[paperlite-ocr] 打开 PDF 失败：', err)
    return null
  })
  if (!sha) return []
  const fresh = detectCache.get(sha)
  if (fresh) return fresh
  const res = (await call<{ pages: number[] }>('detect', {})) as { pages: number[] }
  if (res.pages.length > OCR_MAX_PAGES) {
    console.log(`[paperlite-ocr] 要识别 ${res.pages.length} 页，超过上限，只做前 ${OCR_MAX_PAGES} 页`)
    res.pages = res.pages.slice(0, OCR_MAX_PAGES)
  }
  detectCache.set(sha, res.pages)
  try {
    getDb()
      .prepare('INSERT OR REPLACE INTO ocr_pages (key, lines, created_at) VALUES (?, ?, ?)')
      .run(detectKey(sha), JSON.stringify(res.pages), new Date().toISOString())
  } catch {
    /* 存不下只影响下次启动的速度 */
  }
  return res.pages
}

const cacheKey = (sha: string, page: number): string => `${sha}:${OCR_MODEL_TAG}:${page}`

/**
 * 整页识别。结果按"PDF 的 SHA-256 + 模型版本 + 页码"存进本地库，重开同一篇、
 * 或后台预翻译再走一遍提取管线时直接命中
 */
export async function ocrRecognize(
  readingId: number,
  pages: number[],
  onProgress?: (p: OcrProgress) => void
): Promise<OcrRecognizeResult> {
  const empty = (): OcrRecognizeResult => ({ pages: pages.map(() => [] as OcrPageLine[]) })
  const row = resolveReadingById(readingId)
  if (!row || !pages.length) return empty()
  if (!(await openInWorker(readingId))) return empty()
  progressSink = (p) => onProgress?.(p)
  try {
    const db = getDb()
    const lookup = db.prepare('SELECT lines FROM ocr_pages WHERE key = ?')
    const store = db.prepare('INSERT OR REPLACE INTO ocr_pages (key, lines, created_at) VALUES (?, ?, ?)')
    const cached = new Map<number, OcrPageLine[]>()
    const todo: number[] = []
    for (const page of pages) {
      const hit = lookup.get(cacheKey(row.sha256, page)) as { lines: string } | undefined
      if (hit) cached.set(page, JSON.parse(hit.lines) as OcrPageLine[])
      else todo.push(page)
    }
    if (todo.length > 0) {
      const res = await call<OcrRecognizeResult>('recognize', { pages: todo })
      const now = new Date().toISOString()
      res.pages.forEach((lines, i) => {
        cached.set(todo[i], lines)
        store.run(cacheKey(row.sha256, todo[i]), JSON.stringify(lines), now)
      })
    }
    return { pages: pages.map((page) => cached.get(page) ?? []) }
  } finally {
    progressSink = null
  }
}
