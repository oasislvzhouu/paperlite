import { BrowserWindow, app, clipboard, dialog, ipcMain } from 'electron'
import { createHash } from 'node:crypto'
import { writeFile } from 'node:fs/promises'
import { registerAiSettingsIpc } from './ai-settings'
import { registerChatIpc } from './chat'
import { bibliography } from './cite'
import { getDb, thumbPath } from './db'
import { importPdfFiles, registerLibraryIpc } from './library'
import { registerJournalIpc } from './journal-import'
import { aiBusy, registerMetaIpc } from './meta'
import { ocrDetectPages, ocrRecognize, ocrStatus } from './ocr'
import { listShelf, loadItemsByIds } from './shelf'
import { registerUsageIpc } from './usage'
import { explainImage, llmStatus, parsePageFormulas, recognizeFormula, translateParagraphs } from './llm'
import { registerFetchIpc } from './fetcher'
import { registerZoteroIpc } from './zotero'
import { addReadSeconds, readingStats } from './stats'
import { fulltextStatus, reindexAll, searchFulltext } from './fulltext'
import { registerAnnotIpc } from './annot'
import { listDuplicates, mergeReadings } from './duplicates'
import { registerRefsIpc } from './refs'
import type { CiteStyle, DupGroup, FtResult, ImportResult, MergeResult, MovedHighlight, OpenReadingResult, OcrProgress, OcrRecognizeResult, ReadingMeta, ReadingRange, ReadingStats, ShelfItem } from '../shared/types'

export function registerIpc(): void {
  // 分类、元数据、AI 讨论、模型设置、期刊指标、论文下载、回收站、从 Zotero 导入的接口分散在各自的模块里
  registerLibraryIpc()
  registerMetaIpc()
  registerChatIpc()
  registerAiSettingsIpc()
  registerJournalIpc()
  registerUsageIpc()
  registerFetchIpc()
  registerZoteroIpc()
  registerAnnotIpc()
  registerRefsIpc()

  ipcMain.handle('library:list', (): ShelfItem[] => {
    const rows = listShelf().map((r) => (r.meta ? { ...r, meta: { ...r.meta, busy: aiBusy(r.id) } } : r))
    console.log(`[paperlite-main] library:list → ${rows.length} 条`)
    return rows
  })

  ipcMain.handle('library:import', async (evt): Promise<ImportResult> => {
    const win = BrowserWindow.fromWebContents(evt.sender)
    if (!win) return { imported: [], duplicates: [], invalid: [], restored: [] }
    const picked = await dialog.showOpenDialog(win, {
      title: '导入 PDF 文献',
      filters: [{ name: 'PDF', extensions: ['pdf'] }],
      properties: ['openFile', 'multiSelections']
    })
    if (picked.canceled || picked.filePaths.length === 0) {
      return { imported: [], duplicates: [], invalid: [], restored: [] }
    }
    return importPdfFiles(picked.filePaths)
  })

  ipcMain.handle('reader:open', (_e, id: number): OpenReadingResult | null => {
    const row = getDb().prepare('SELECT * FROM readings WHERE id = ?').get(id) as
      | ReadingMeta
      | undefined
    // 回收站里的论文不打开（要先放回书架）
    if (!row || row.deleted_at) return null
    getDb().prepare('UPDATE readings SET last_opened_at = ? WHERE id = ?').run(
      new Date().toISOString(),
      id
    )
    return {
      id: row.id,
      title: row.title,
      url: `paperlite://pdf/${row.id}`,
      lastPage: row.last_page,
      pageCount: row.page_count,
      sizeBytes: row.size_bytes
    }
  })

  ipcMain.handle(
    'reader:saveProgress',
    (_e, id: number, page: number, pageCount: number | null): boolean => {
      getDb()
        .prepare('UPDATE readings SET last_page = ?, page_count = COALESCE(?, page_count) WHERE id = ?')
        .run(page, pageCount, id)
      return true
    }
  )

  // 扫描件文字识别：先问哪些页要识别，再整页识别（结果在主进程缓存）
  ipcMain.handle('ocr:detect', (_e, id: number): Promise<number[]> => ocrDetectPages(id))
  ipcMain.handle(
    'ocr:recognize',
    (_e, id: number, pages: number[]): Promise<OcrRecognizeResult> => {
      const win = BrowserWindow.fromWebContents(_e.sender)
      return ocrRecognize(id, pages, (p: OcrProgress) => {
        if (!win || win.isDestroyed()) return
        win.webContents.send('ocr:progress', p)
      })
    }
  )
  ipcMain.handle('ocr:status', (): { ready: boolean } => ocrStatus())

  ipcMain.handle('library:saveThumb', async (_e, id: number, dataUrl: string): Promise<boolean> => {
    const m = /^data:image\/png;base64,(.+)$/.exec(dataUrl)
    if (!m) return false
    await writeFile(thumbPath(id), Buffer.from(m[1], 'base64'))
    console.log(`[paperlite-main] saveThumb id=${id} ok`)
    return true
  })

  /** 进行中的交互翻译个数（切换文献时前后两次可能短暂并存） */
  let interactiveTranslations = 0
  ipcMain.handle('translator:busy', () => interactiveTranslations > 0)
  ipcMain.handle('llm:status', () => llmStatus())

  ipcMain.handle(
    'translate:paragraphs',
    async (
      evt,
      texts: string[],
      lang: string = 'zh-CN',
      doneOffset = 0
    ): Promise<string[]> => {
    if (!Array.isArray(texts) || texts.length === 0) return []
    console.log(`${new Date().toTimeString().slice(0, 8)} [paperlite-main] 翻译请求：${texts.length} 段`)
    interactiveTranslations++
    try {
      return await translateParagraphs(
        texts,
        lang,
        (done, total, aborted) => {
          try {
            evt.sender.send('translation:progress', { done, total, kind: 'interactive', aborted })
          } catch {
            /* 窗口可能已关闭 */
          }
        },
        Number(doneOffset) || 0
      )
    } finally {
      interactiveTranslations--
    }
  })

  ipcMain.handle(
    'pageparse:get',
    (_e, readingId: number, page: number): string | null => {
      const row = getDb()
        .prepare('SELECT blocks_json FROM page_parses WHERE reading_id = ? AND page = ?')
        .get(readingId, page) as { blocks_json: string } | undefined
      return row ? row.blocks_json : null
    }
  )

  ipcMain.handle(
    'pageparse:put',
    (_e, readingId: number, page: number, blocksJson: string): boolean => {
      getDb()
        .prepare(
          'INSERT OR REPLACE INTO page_parses (reading_id, page, blocks_json, created_at) VALUES (?, ?, ?, ?)'
        )
        .run(readingId, page, blocksJson, new Date().toISOString())
      return true
    }
  )

  ipcMain.handle(
    'pageparse:parse',
    async (_e, dataUrl: string): Promise<string> => {
      const list = await parsePageFormulas(dataUrl)
      return JSON.stringify(list)
    }
  )

  ipcMain.handle(
    'vision:explain',
    (_e, dataUrl: string, kind: 'formula' | 'figure'): Promise<string> =>
      explainImage(dataUrl, kind === 'figure' ? 'figure' : 'formula')
  )

  ipcMain.handle('formula:recognize', async (_e, dataUrl: string): Promise<string> => {
    return recognizeFormula(dataUrl)
  })

/* ── 引文 ── */

  // 几篇论文的参考文献表，按传进来的顺序排
  const citeText = (ids: number[], style: CiteStyle): string => {
    const items = loadItemsByIds([...new Set(ids)])
    const order = new Map(ids.map((id, i) => [id, i]))
    items.sort((a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0))
    return bibliography(
      items.map((r) => ({
        title: r.meta?.title ?? r.title,
        authors: r.meta?.authors ?? [],
        journal: r.meta?.journal ?? null,
        year: r.meta?.year ?? null,
        pub_date: r.meta?.pub_date ?? null,
        volume: r.meta?.volume ?? null,
        issue: r.meta?.issue ?? null,
        pages: r.meta?.pages ?? null,
        publisher: r.meta?.publisher ?? null,
        url: r.meta?.url ?? null,
        doi: r.meta?.doi ?? null,
        pub_type: r.meta?.pub_type ?? null
      })),
      style
    )
  }
  ipcMain.handle('cite:text', (_e, ids: number[], style: CiteStyle): string => citeText(ids, style))
  ipcMain.handle('cite:copy', async (_e, ids: number[], style: CiteStyle): Promise<string> => {
    const text = citeText(ids, style)
    if (text) await clipboard.writeText(text)
    return text
  })

  /* ── 阅读统计 ── */
  // 阅读器结算阅读时长时调用（秒）。同一天同一篇累加
  ipcMain.handle('readlog:add', (_e, readingId: number, seconds: number): boolean => {
    if (Number.isFinite(readingId) && readingId > 0) addReadSeconds(readingId, seconds)
    return true
  })
  ipcMain.handle('stats:reading', (_e, range: ReadingRange): ReadingStats => readingStats(range))

  /* ── 全文检索 ── */
  ipcMain.handle('ft:search', (_e, query: string): FtResult => searchFulltext(String(query ?? '')))
  ipcMain.handle('ft:status', (): FtResult => fulltextStatus())
  ipcMain.handle('ft:reindex', (): boolean => {
    reindexAll()
    return true
  })

  /* ── 查重与合并 ── */
  ipcMain.handle('dups:find', (): DupGroup[] => listDuplicates())
  ipcMain.handle('dups:merge', (_e, keepId: number, otherIds: number[], moved: MovedHighlight[]): MergeResult =>
    mergeReadings(keepId, Array.isArray(otherIds) ? otherIds : [], Array.isArray(moved) ? moved : [])
  )

  /* ── 划线高亮/笔记 ── */

  ipcMain.handle(
    'highlights:list',
    (_e, readingId: number): unknown[] =>
      getDb()
        .prepare('SELECT * FROM highlights WHERE reading_id = ? ORDER BY block_index, start_offset')
        .all(readingId)
  )

  ipcMain.handle(
    'highlights:add',
    (
      _e,
      readingId: number,
      bi: number,
      start: number,
      end: number,
      text: string,
      color: string,
      note: string
    ): number => {
      const res = getDb()
        .prepare(
          `INSERT INTO highlights
           (reading_id, block_index, start_offset, end_offset, text, color, note, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(readingId, bi, start, end, text, color, note, new Date().toISOString())
      return Number(res.lastInsertRowid)
    }
  )

  ipcMain.handle(
    'highlights:update',
    (_e, id: number, color: string | null, note: string | null): boolean => {
      if (color !== null) {
        getDb().prepare('UPDATE highlights SET color = ? WHERE id = ?').run(color, id)
      }
      if (note !== null) {
        getDb().prepare('UPDATE highlights SET note = ? WHERE id = ?').run(note, id)
      }
      return true
    }
  )

  ipcMain.handle('highlights:remove', (_e, id: number): boolean => {
    getDb().prepare('DELETE FROM highlights WHERE id = ?').run(id)
    return true
  })

  const shaOf = (t: string): string => createHash('sha256').update(t).digest('hex')

  // 译文缓存按「目标语言 + 原文」作键：zh-CN 沿用旧的纯文本键以保留既有缓存
  const tkey = (t: string, lang: string): string => (lang === 'zh-CN' ? t : `[${lang}]${t}`)

  ipcMain.handle('translations:get', (_e, texts: string[], lang = 'zh-CN'): Record<string, string> => {
    const out: Record<string, string> = {}
    const stmt = getDb().prepare('SELECT trans FROM translations WHERE src_sha = ?')
    for (const t of texts) {
      const row = stmt.get(shaOf(tkey(t, lang))) as { trans: string } | undefined
      if (row) out[t] = row.trans
    }
    return out
  })

  ipcMain.handle(
    'translations:put',
    (_e, items: Array<{ text: string; trans: string }>, lang = 'zh-CN'): boolean => {
      const db = getDb()
      const stmt = db.prepare(
        'INSERT OR REPLACE INTO translations (src_sha, trans, created_at) VALUES (?, ?, ?)'
      )
      db.transaction(() => {
        for (const it of items) {
          if (it.text && it.trans)
            stmt.run(shaOf(tkey(it.text, lang)), it.trans, new Date().toISOString())
        }
      })()
      return true
    }
  )

  /** 预翻译任务串行执行：多篇同时跑会并发几十个请求，挤占正在阅读的交互翻译。
   *  带上 readingId 时，这一篇的段落全部译完入库后记一笔（readings.warmed_at），
   *  启动时的全局预翻译下次就不用再把它重排一遍查缓存了 */
  let prefetchChain: Promise<void> = Promise.resolve()

  const markWarmed = (readingId: number | undefined): void => {
    if (readingId) getDb().prepare('UPDATE readings SET warmed_at = ? WHERE id = ?').run(new Date().toISOString(), readingId)
  }

  // 导入后预翻译：跳过已缓存的，其余后台跑（不阻塞调用方），每批译完即入库
  ipcMain.handle(
    'translations:prefetch',
    async (
      evt,
      texts: string[],
      readingId?: number
    ): Promise<{ cached: number; queued: number }> => {
      const stmt = getDb().prepare('SELECT 1 FROM translations WHERE src_sha = ?')
      const todo: string[] = []
      let cached = 0
      for (const t of texts) {
        if (stmt.get(shaOf(t))) cached++
        else todo.push(t)
      }
      // 全都在缓存里：不用排任务，直接记下
      if (todo.length === 0) markWarmed(readingId)
      if (todo.length > 0) {
        console.log(`${new Date().toTimeString().slice(0, 8)} [paperlite-main] 预翻译：${todo.length} 段（命中缓存 ${cached}）`)
        const sender = evt.sender
        const run = prefetchChain.then(async () => {
          // 每批译完立即入库：期间用户打开这篇论文时，补翻只请求还没译到的段
          const put = getDb().prepare(
            'INSERT OR REPLACE INTO translations (src_sha, trans, created_at) VALUES (?, ?, ?)'
          )
          let stored = 0
          try {
            await translateParagraphs(
              todo,
              'zh-CN',
              (done, total, aborted) => {
                try {
                  sender.send('translation:progress', { done, total, kind: 'prefetch', aborted })
                } catch {
                  /* 窗口可能已关闭 */
                }
              },
              0,
              {
                // 交互翻译优先：阅读中打开的那篇先译完，预翻译再继续
                beforeBatch: async () => {
                  while (interactiveTranslations > 0) await new Promise((r) => setTimeout(r, 1000))
                },
                // 排队期间可能已被交互翻译补上：整批都有缓存就不再请求
                skip: (batch) => batch.every((t) => stmt.get(shaOf(t))),
                onBatch: (start, part) => {
                  stored += getDb().transaction(() => {
                    let n = 0
                    part.forEach((trans, k) => {
                      if (!trans) return
                      put.run(shaOf(todo[start + k]), trans, new Date().toISOString())
                      n++
                    })
                    return n
                  })()
                }
              }
            )
            console.log(`${new Date().toTimeString().slice(0, 8)} [paperlite-main] 预翻译完成并入库：${stored} 段`)
            // 一段不缺才记；被熔断、有空结果的下次启动接着补
            if (stored === todo.length) markWarmed(readingId)
          } catch (err) {
            console.log(`[paperlite-main] 预翻译失败（已入库 ${stored} 段）:`, err)
          }
        })
        // 某一篇失败不阻塞后面排队的任务
        prefetchChain = run.catch(() => {})
      }
      return { cached, queued: todo.length }
    }
  )
}
