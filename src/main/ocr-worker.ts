/**
 * OCR worker（node:worker_threads）：加载模型、打开 PDF、判断哪些页要识别、整页识别。
 * 模型推理是同步占线程的，放在 worker 里跑，主进程的事件循环不受影响。
 *
 * 消息协议（主进程 → worker）：
 *   { id, type: 'open', sha, bytes, detPath, recPath, dictPath }  打开一份 PDF（同一份不重复打开）
 *   { id, type: 'detect' }                                        要识别的页码（从 1 起）
 *   { id, type: 'recognize', pages }                              pages 是页码数组，逐页识别
 * worker → 主进程：{ id, ok, result | error }，识别过程中另有 { type: 'progress', done, total }
 */
import { availableParallelism } from 'node:os'
import { readFileSync } from 'node:fs'
import { parentPort } from 'node:worker_threads'
import * as ort from 'onnxruntime-node'
import type { OcrPageLine, OcrRecognizeResult } from '../shared/types'
import { loadRecDict, ocrPage } from './ocr-core'
import { decideOcrPages, inspectPage, loadMupdfModule, openPdf, renderPage } from './ocr-pdf'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyRec = Record<string, any>

interface InMsg {
  id: number
  type: 'open' | 'detect' | 'recognize'
  sha?: string
  bytes?: ArrayBuffer
  detPath?: string
  recPath?: string
  dictPath?: string
  pages?: number[]
}

const port = parentPort
if (!port) throw new Error('ocr-worker 必须在 worker_threads 里运行')

let m: AnyRec | null = null
let doc: AnyRec | null = null
let docSha = ''
/** 各页渲染成位图时的分辨率（每 pt 像素数），下标是 0 起的页码 */
let pageScales: number[] = []
let ocrFlags: boolean[] = []
let det: ort.InferenceSession | null = null
let rec: ort.InferenceSession | null = null
let chars: string[] = []

async function ensureModels(detPath: string, recPath: string, dictPath: string): Promise<void> {
  if (det && rec) return
  const t0 = Date.now()
  const opts: ort.InferenceSession.SessionOptions = {
    executionProviders: ['cpu'],
    graphOptimizationLevel: 'all',
    // 实测 8 线程最快（这个模型很小，线程再多反而慢）；机器核少就按核数
    intraOpNumThreads: Number(process.env['PAPERLITE_OCR_THREADS'] ?? Math.max(1, Math.min(8, availableParallelism?.() ?? 8))),
  }
  chars = loadRecDict(readFileSync(dictPath, 'utf8'))
  det = await ort.InferenceSession.create(detPath, opts)
  rec = await ort.InferenceSession.create(recPath, opts)
  console.log(`[paperlite-ocr] 模型已加载（字典 ${chars.length} 个字符，${Date.now() - t0}ms）`)
}

async function ensureDoc(sha: string, bytes: ArrayBuffer): Promise<void> {
  if (doc && docSha === sha) return
  doc?.destroy?.()
  doc = null
  if (!m) m = await loadMupdfModule()
  doc = await openPdf(m, new Uint8Array(bytes))
  docSha = sha
  pageScales = []
  ocrFlags = []
  const n = doc.countPages()
  const infos = []
  const t0 = Date.now()
  for (let i = 0; i < n; i++) infos.push(inspectPage(m, doc, i))
  ocrFlags = decideOcrPages(infos)
  pageScales = infos.map((i) => i.scale)
  console.log(
    `[paperlite-ocr] 已打开 PDF（${n} 页，扫描页 ${infos.filter((i) => i.scanned).length}，要识别 ${ocrFlags.filter(Boolean).length}，${Date.now() - t0}ms）`
  )
}

const detect = async (): Promise<number[]> => {
  if (!doc) throw new Error('PDF 尚未打开')
  const out: number[] = []
  ocrFlags.forEach((need, i) => {
    if (need) out.push(i + 1)
  })
  return out
}

const recognize = async (pages: number[]): Promise<OcrRecognizeResult> => {
  if (!doc || !m || !det || !rec) throw new Error('模型或 PDF 尚未就绪')
  const result: OcrRecognizeResult = { pages: [] }
  const n = doc.countPages()
  for (let k = 0; k < pages.length; k++) {
    const zero = pages[k] - 1
    let lines: OcrPageLine[] = []
    if (zero >= 0 && zero < n) {
      const scale = pageScales[zero] || 300 / 72
      const img = renderPage(m, doc, zero, scale)
      try {
        lines = await ocrPage(ort, det, rec, chars, img, scale, {
          onStat: process.env['PAPERLITE_OCR_DEBUG']
            ? (s) => console.log(`[paperlite-ocr] p${zero + 1} ${s.lines} 行 检测 ${s.detMs}ms 识别 ${s.recMs}ms`)
            : undefined,
        })
      } finally {
        img.destroy()
      }
    }
    result.pages.push(lines)
    port.postMessage({ type: 'progress', done: k + 1, total: pages.length })
  }
  return result
}

// 请求按到达顺序串行处理（同一个 PDF 上并发的渲染和推理只会互相拖慢）
let chain: Promise<unknown> = Promise.resolve()
port.on('message', (msg: InMsg) => {
  chain = chain.then(async () => {
    try {
      if (msg.type === 'open') {
        if (!msg.sha || !msg.bytes || !msg.detPath || !msg.recPath || !msg.dictPath) throw new Error('open 消息缺参数')
        await ensureModels(msg.detPath, msg.recPath, msg.dictPath)
        await ensureDoc(msg.sha, msg.bytes)
        port.postMessage({ id: msg.id, ok: true, result: null })
      } else if (msg.type === 'detect') {
        port.postMessage({ id: msg.id, ok: true, result: { pages: await detect() } })
      } else {
        port.postMessage({ id: msg.id, ok: true, result: await recognize(msg.pages ?? []) })
      }
    } catch (err) {
      port.postMessage({ id: msg.id, ok: false, error: String((err as Error)?.stack ?? err) })
    }
  })
})
