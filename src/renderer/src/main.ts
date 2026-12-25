import './worker-mgr'
import './style.css'
import './windows.css'
import { initAiSettings } from './ai-settings-view'
import { initMetaEdit } from './meta-edit'
import { extractReaderParagraphs, initReaderEvents } from './reader'
import { initReadPrefs } from './settings'
import { initShelf, refreshShelf } from './shelf-view'
import { initFetch } from './fetch-view'
import { initUsage } from './usage-view'
import { initZotero } from './zotero-view'
import { initReadingStats } from './stats-view'
import { initFulltext } from './fulltext-view'
import { initDuplicates } from './dups-view'

// worker 生命周期统一由 worker-mgr.ts 管理

/** 应用启动后全局预翻译：依次扫描书架上的文章，补全缺失译文（限速错峰）。
 *  译文已经全部补齐过的（warmed_at 有值）跳过——书架大了以后，把它们每篇重排一遍查缓存是白费功夫 */
async function warmupAllTranslations(): Promise<void> {
  try {
    // 等 5 秒让首屏/缩略图先跑；每篇之间歇 2 秒，避免抢占交互
    await new Promise((r) => setTimeout(r, 5000))
    const list = await window.paperlite.listReadings()
    const todo = list.filter((meta) => !meta.warmed_at)
    if (todo.length < list.length) console.log(`[paperlite] 全局预翻译：${list.length - todo.length} 篇的译文已齐，跳过`)
    for (const meta of todo) {
      // 用户正在手动翻译时让路（至多等 3 分钟）
      let waited = 0
      while (await window.paperlite.translatorBusy() && waited < 180000) {
        await new Promise((r) => setTimeout(r, 5000))
        waited += 5000
      }
      await queuePrefetch(meta.id, 2000)
    }
    console.log('[paperlite] 全局预翻译扫描完成，共', todo.length, '篇')
  } catch (err) {
    console.warn('[paperlite] 全局预翻译失败（忽略）', err)
  }
}

/** 导入后/启动后后台预翻译：按阅读器同一条管线提取段落 → 主进程排队翻译并写入缓存库。
 *  段落原文必须与阅读器显示的逐字一致（缓存键），所以不能另走 pdf.js 文本层。 */
async function prefetchTranslations(id: number): Promise<void> {
  try {
    const t0 = performance.now()
    const texts = await extractReaderParagraphs(id)
    console.log(`[paperlite] 预翻译提取 id=${id}：${texts.length} 段，${Math.round(performance.now() - t0)}ms`)
    if (texts.length > 0) {
      await window.paperlite.translationsPrefetch(texts, id)
    }
  } catch (err) {
    console.warn('[paperlite] 预翻译排队失败（忽略）', err)
  }
}

/** 段落提取要把整篇 PDF 在渲染线程上同步排版一遍（一篇几百毫秒）：排成一条队，一篇一篇来，
 *  篇与篇之间让出主线程一会儿，免得一次导入十来篇时界面连着卡住 */
let prefetchQueue: Promise<void> = Promise.resolve()
function queuePrefetch(id: number, gapMs = 150): Promise<void> {
  const run = prefetchQueue.then(async () => {
    await prefetchTranslations(id)
    if (gapMs > 0) await new Promise((r) => setTimeout(r, gapMs))
  })
  prefetchQueue = run
  return run
}

function init(): void {
  // 启动即后台补全所有文章翻译
  void warmupAllTranslations()
  // 全局翻译进度浮标（导入预翻译 + 手动翻译）
  const chip = () => document.querySelector('#trans-status') as HTMLElement
  const chipText = () => document.querySelector('#trans-status-text') as HTMLElement
  let chipTimer: number | undefined
  const fadeChip = (delay: number): void => {
    clearTimeout(chipTimer)
    chipTimer = window.setTimeout(() => {
      const c = chip()
      c.classList.add('done')
      window.setTimeout(() => (c.hidden = true), 450)
    }, delay)
  }
  window.paperlite.onTranslationProgress(({ done, total, kind, aborted }) => {
    if (total <= 0) return
    const label = kind === 'prefetch' ? '后台预翻译' : 'AI 翻译'
    const c = chip()
    c.classList.remove('done')
    c.hidden = false
    if (aborted) {
      // 接口持续报错被熔断：进度到不了 total，不收尾浮标会一直停在半截
      chipText().textContent = `${label}中断：翻译接口持续报错，稍后重试`
      fadeChip(5000)
    } else if (done >= total) {
      chipText().textContent = `${label}完成 ✓ ${total} 段`
      fadeChip(1800)
    } else {
      chipText().textContent = `${label} ${done}/${total} 段`
    }
  })
  // 书架导入成功后（选文件或拖进来）后台预翻译
  window.addEventListener('pl:imported', (e) => {
    for (const id of (e as CustomEvent<number[]>).detail) void queuePrefetch(id)
  })
  initAiSettings()
  initMetaEdit()
  initUsage()
  initReadingStats()
  initFulltext()
  initDuplicates()
  initFetch()
  initZotero()
  initShelf()
  initReaderEvents(() => void refreshShelf())
  initReadPrefs()
}

init()
