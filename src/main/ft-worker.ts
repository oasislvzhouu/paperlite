/**
 * 全文索引 worker（node:worker_threads）：用 MuPDF 把一份 PDF 每一页的纯文字提出来。
 * MuPDF 的 WASM 取字是同步占线程的，放在 worker 里跑，主进程的事件循环不受影响。
 *
 * 消息协议（主进程 → worker）：{ id, type: 'extract', path }
 * worker → 主进程：{ id, ok, result: { pages: string[] } | error }
 */
import { readFileSync } from 'node:fs'
import { parentPort } from 'node:worker_threads'
import { loadMupdfModule, openPdf } from './ocr-pdf'

interface InMsg {
  id: number
  type: 'extract'
  path: string
}

const port = parentPort
if (!port) throw new Error('ft-worker 必须在 worker_threads 里运行')

async function extract(path: string): Promise<string[]> {
  const m = await loadMupdfModule()
  const bytes = new Uint8Array(readFileSync(path))
  const doc = await openPdf(m, bytes)
  try {
    const n = doc.countPages()
    const out: string[] = []
    for (let i = 0; i < n; i++) {
      let text = ''
      try {
        const page = doc.loadPage(i)
        text = String(page.toStructuredText('preserve-whitespace').asText())
        page.destroy?.()
      } catch {
        text = ''
      }
      out.push(text)
    }
    return out
  } finally {
    try {
      doc.destroy()
    } catch {
      /* 有的版本没有 destroy */
    }
  }
}

let chain: Promise<unknown> = Promise.resolve()
port.on('message', (msg: InMsg) => {
  chain = chain.then(async () => {
    try {
      if (msg.type !== 'extract') throw new Error('未知的请求')
      port.postMessage({ id: msg.id, ok: true, result: { pages: await extract(msg.path) } })
    } catch (err) {
      port.postMessage({ id: msg.id, ok: false, error: String((err as Error)?.stack ?? err) })
    }
  })
})
