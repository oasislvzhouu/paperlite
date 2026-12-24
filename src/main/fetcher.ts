/**
 * 论文下载与导入：用户给 DOI / 标题 / 链接 → 查出是哪篇 → 调「论文下载」系统下 PDF（走学校 VPN）→ 导入书架。
 *
 * 下载这件事本身不在这里做：VPN 登录、各出版社的适配器、OA 兜底、下载历史的去重，都在用户机器上那套
 * 「论文下载」Python 系统里（downloader.py）。这里只经 resources/paper-download/pl_bridge.py 调它，
 * 密码从头到尾只在那套系统自己的 config.json 里。
 *
 * 两条规矩来自那套系统的经验：
 *  - 同一个 VPN 账号只能有一个会话，而且每天 04:00–07:30、周一 09:00 起有自动任务在用。别的任务在跑时不下，
 *    自动任务的时段里先提醒。
 *  - 批量下载只登录一次，逐篇下，篇与篇之间的间隔由那套系统自己控制（4–9 秒）。
 */
import { BrowserWindow, app, ipcMain } from 'electron'
import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { stat } from 'node:fs/promises'
import { join } from 'node:path'
import type { FetchDb, FetchEvent, FetchItem, FetchSettings, FetchStatus, HistoryEntry, ImportResult } from '../shared/types'
import { getDb } from './db'
import { importPdfFiles } from './library'
import { getJson, HttpFail } from './net'
import { titleSim } from './meta'
import { cleanDoi, dbOf, parseLine, sameTitle, scheduleWarning } from './fetch-parse'
import { loadSettings, saveSettings } from './settings'

/* eslint-disable @typescript-eslint/no-explicit-any */
type AnyRec = Record<string, any>

const bridgePath = (): string => join(app.getAppPath(), 'resources', 'paper-download', 'pl_bridge.py')

/** 没填 Python 时自动找：先看常见安装位置，再退到 PATH 上的 python */
function resolvePython(configured: string): string {
  const py = configured.trim()
  if (py) return py
  const usual = ['C:\\Python313\\python.exe', 'C:\\Python312\\python.exe', 'C:\\Python311\\python.exe']
  for (const p of usual) if (existsSync(p)) return p
  return 'python'
}

/* ── 用户的输入 → 论文（parseLine、dbOf、sameTitle、scheduleWarning 在 fetch-parse.ts 里） ── */

/** 取一样东西，连不上不算错（返回 null），调用方按"没查到"处理 */
async function tryGet(url: string): Promise<AnyRec | null> {
  try {
    return await getJson(url, 10_000)
  } catch (err) {
    if (err instanceof HttpFail) return null
    console.warn(`[paperlite-fetch] 连不上 ${new URL(url).host}：`, String(err).slice(0, 100))
    return null
  }
}

const firstStr = (v: unknown): string | null => {
  if (Array.isArray(v)) {
    const s = v.find((x) => typeof x === 'string' && x.trim())
    return typeof s === 'string' ? s.trim() : null
  }
  return typeof v === 'string' && v.trim() ? v.trim() : null
}

/** DOI → 题目、期刊、年份（Crossref）和开放获取情况（OpenAlex） */
async function metaOfDoi(doi: string): Promise<Pick<FetchItem, 'title' | 'journal' | 'year' | 'oa' | 'tryOaFirst'>> {
  const out = { title: null as string | null, journal: null as string | null, year: null as string | null, oa: false, tryOaFirst: false }
  const cr = await tryGet(`https://api.crossref.org/works/${encodeURIComponent(doi)}`)
  const m = cr?.message
  if (m) {
    out.title = firstStr(m.title) ?? firstStr(m.subtitle)
    out.journal = firstStr(m['container-title'])
    out.year = m.published?.['date-parts']?.[0]?.[0] ? String(m.published['date-parts'][0][0]) : m.issued?.['date-parts']?.[0]?.[0] ? String(m.issued['date-parts'][0][0]) : null
  }
  const oa = await tryGet(`https://api.openalex.org/works/doi:${doi}`)
  if (oa) {
    out.oa = oa.open_access?.is_oa === true
    out.tryOaFirst = [...(oa.locations ?? []), oa.best_oa_location ?? {}].some((l: AnyRec) => /arxiv\.org/i.test(String(l?.pdf_url ?? '')))
    out.title ??= typeof oa.display_name === 'string' ? oa.display_name.trim() : null
    out.journal ??= oa.primary_location?.source?.display_name ?? null
    out.year ??= typeof oa.publication_year === 'number' ? String(oa.publication_year) : null
  }
  return out
}

/** 按标题找 DOI：OpenAlex 搜一遍，取最像的那个，不够像就不要 */
async function findByTitle(title: string): Promise<{ doi: string | null } & Pick<FetchItem, 'title' | 'journal' | 'year' | 'oa' | 'tryOaFirst'>> {
  const out = { doi: null as string | null, title: null as string | null, journal: null as string | null, year: null as string | null, oa: false, tryOaFirst: false }
  const q = encodeURIComponent(title.split(/\s+/).slice(0, 24).join(' '))
  const r = await tryGet(`https://api.openalex.org/works?search=${q}&per-page=5`)
  let best: AnyRec | null = null
  let bestSim = 0
  for (const w of (Array.isArray(r?.results) ? r.results : []) as AnyRec[]) {
    const sim = titleSim(w.display_name || w.title, title)
    if (sim > bestSim) {
      bestSim = sim
      best = w
    }
  }
  if (!best || bestSim < 0.75) return out
  // DOI 的大小写照原样留着（IEEE 的刊名缩写是大写），不在这里统一转小写
  out.doi = typeof best.doi === 'string' ? best.doi.replace(/^https?:\/\/doi\.org\//i, '') : null
  out.title = (best.display_name || best.title || '').trim() || null
  out.journal = best.primary_location?.source?.display_name ?? null
  out.year = typeof best.publication_year === 'number' ? String(best.publication_year) : null
  out.oa = best.open_access?.is_oa === true
  out.tryOaFirst = [...(best.locations ?? []), best.best_oa_location ?? {}].some((l: AnyRec) => /arxiv\.org/i.test(String(l?.pdf_url ?? '')))
  return out
}

/* ── 以前下过的：那套系统的 history.json ── */

interface HistRec {
  title?: string
  journal?: string
  date?: string
  path?: string
  doi?: string
}

function readHistory(systemDir: string): Record<string, HistRec> {
  try {
    const v = JSON.parse(readFileSync(join(systemDir, 'history.json'), 'utf8')) as unknown
    return v && typeof v === 'object' ? (v as Record<string, HistRec>) : {}
  } catch {
    return {}
  }
}

const sha256File = (file: string): Promise<string> =>
  new Promise((resolve, reject) => {
    const h = createHash('sha256')
    createReadStream(file)
      .on('data', (c) => h.update(c))
      .on('end', () => resolve(h.digest('hex')))
      .on('error', reject)
  })

/** 这个 DOI（或文章号、标题）以前下过没有。下过且文件还在，就不用再下了。
 *  那套系统的历史多半按"库名:文章号"记（IEEE 就是），不一定带 DOI，所以 DOI 对不上时再比标题 */
function findLocal(hist: Record<string, HistRec>, systemDir: string, doi: string | null, ident: string | null, title: string | null): string | null {
  if (!doi && !ident && !title) return null
  const d = doi?.toLowerCase()
  const i = ident?.toLowerCase()
  for (const [key, rec] of Object.entries(hist)) {
    if (!rec?.path) continue
    const tail = key.slice(key.indexOf(':') + 1).toLowerCase()
    const byKey = (d && tail === d) || (i && tail === i)
    const byDoi = !!(d && typeof rec.doi === 'string' && rec.doi.toLowerCase() === d)
    const byTitle = sameTitle(rec.title, title)
    if (!byKey && !byDoi && !byTitle) continue
    const p = join(systemDir, rec.path.replace(/[\\/]+/g, '/'))
    if (existsSync(p)) return p
  }
  return null
}

/** 最近下过的论文，以及各自是不是已经在书架上（按文件内容比对，不看标题） */
async function listHistory(days = 60): Promise<HistoryEntry[]> {
  const systemDir = loadSettings().fetch.systemDir
  const cutoff = new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 10)
  const db = getDb()
  const bySha = db.prepare('SELECT 1 FROM readings WHERE sha256 = ?')
  const bySize = db.prepare('SELECT 1 FROM readings WHERE size_bytes = ?')
  const entries = Object.entries(readHistory(systemDir))
    .filter(([, r]) => r?.path && typeof r.date === 'string' && r.date >= cutoff)
    .sort((a, b) => (b[1].date ?? '').localeCompare(a[1].date ?? ''))
  const out: HistoryEntry[] = []
  for (const [key, r] of entries) {
    const path = join(systemDir, (r.path as string).replace(/[\\/]+/g, '/'))
    let inLibrary = false
    try {
      const st = await stat(path)
      // 先比文件大小：书架上没有同样大小的文件就不用读整篇算哈希了
      if (st.isFile() && bySize.get(st.size)) inLibrary = !!bySha.get(await sha256File(path))
    } catch {
      continue // 文件已经不在了
    }
    out.push({ key, title: r.title || key, date: r.date ?? '', path, db: key.split(':')[0] ?? '', doi: r.doi ?? null, inLibrary })
  }
  return out
}

/* ── 同一时间只能有一个下载会话 ── */

const runPs = (script: string, env: NodeJS.ProcessEnv = {}): Promise<string> =>
  new Promise((resolve, reject) => {
    // 输出里有中文路径，让 PowerShell 用 UTF-8 写
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', `[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; ${script}`],
      { windowsHide: true, timeout: 30_000, encoding: 'utf8', env: { ...process.env, ...env } },
      (err, stdout) => (err ? reject(err) : resolve(stdout))
    )
  })

/** 那套系统的别的任务（周下载、日报）在不在跑；它开的浏览器还在不在 */
async function findBusy(): Promise<string[]> {
  const script =
    "$py = @(Get-CimInstance Win32_Process | Where-Object { $_.Name -like 'python*' -and $_.CommandLine -and ($_.CommandLine -like '*downloader.py*' -or $_.CommandLine -like '*daily_digest.py*' -or $_.CommandLine -like '*pl_bridge.py*') });" +
    "$edge = @(Get-CimInstance Win32_Process -Filter \"Name='msedge.exe'\" | Where-Object { $_.CommandLine -like '*browser_profile*' });" +
    '@{ python = @($py | ForEach-Object { $_.Name + " (PID " + $_.ProcessId + ")" }); edge = $edge.Count } | ConvertTo-Json -Compress'
  try {
    const r = JSON.parse((await runPs(script)).trim() || '{}') as { python?: string[]; edge?: number }
    const out = (r.python ?? []).map((s) => `下载系统的另一个任务：${s}`)
    if ((r.edge ?? 0) > 0) out.push(`下载系统的浏览器还开着（${r.edge} 个进程）`)
    return out
  } catch (err) {
    console.warn('[paperlite-fetch] 查不到下载系统是否在跑：', String(err).slice(0, 120))
    return []
  }
}

async function status(): Promise<FetchStatus> {
  const s = loadSettings().fetch
  const python = resolvePython(s.python)
  const problems: string[] = []
  if (!existsSync(join(s.systemDir, 'downloader.py'))) problems.push(`「论文下载」系统里找不到 downloader.py（${s.systemDir}）`)
  else if (!existsSync(join(s.systemDir, 'config.json'))) problems.push('「论文下载」系统里找不到 config.json')
  if (!existsSync(bridgePath())) problems.push('应用里缺少桥接脚本 resources/paper-download/pl_bridge.py')
  if (python !== 'python' && !existsSync(python)) problems.push(`找不到 Python：${python}`)
  let playwrightOk = false
  if (problems.length === 0) {
    playwrightOk = await new Promise<boolean>((resolve) =>
      execFile(python, ['-c', 'import playwright'], { windowsHide: true, timeout: 20_000 }, (err) => resolve(!err))
    )
    if (!playwrightOk) problems.push('这个 Python 里没有 playwright（在那套系统的说明里装：pip install playwright）')
  }
  let busyBy: string[] = []
  if (job) busyBy = ['本窗口的下载任务还在跑']
  else if (problems.length === 0) busyBy = await findBusy()
  return {
    ok: problems.length === 0,
    problems,
    systemDir: s.systemDir,
    python,
    busy: busyBy.length > 0,
    busyBy,
    running: !!job,
    scheduleWarning: scheduleWarning()
  }
}

/* ── 跑一批 ── */

interface Job {
  child: ChildProcess
  stopFile: string
  dir: string
  /** 等不及了，被强行结束的 */
  forcedKill: boolean
}
let job: Job | null = null

const send = (e: FetchEvent): void => {
  for (const w of BrowserWindow.getAllWindows()) if (!w.isDestroyed()) w.webContents.send('fetch:event', e)
}

/** 桥接脚本被强行结束后，它开的浏览器会留下来占着配置目录（下一回就启动不了）。只清那套系统自己的浏览器 */
async function killOrphanEdge(): Promise<void> {
  const dir = loadSettings().fetch.systemDir
  try {
    await runPs(
      "Get-CimInstance Win32_Process -Filter \"Name='msedge.exe'\" | Where-Object { $_.CommandLine -and $_.CommandLine.Contains((Join-Path $env:PL_DL_DIR 'browser_profile')) } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }",
      { PL_DL_DIR: dir }
    )
  } catch (err) {
    console.warn('[paperlite-fetch] 清理下载系统的浏览器失败：', String(err).slice(0, 120))
  }
}

function start(items: FetchItem[]): void {
  if (job) throw new Error('已经有一个下载任务在跑了')
  const s = loadSettings().fetch
  if (!existsSync(join(s.systemDir, 'downloader.py'))) throw new Error(`「论文下载」系统里找不到 downloader.py（${s.systemDir}）`)
  const dir = join(app.getPath('temp'), 'paperlite-fetch')
  mkdirSync(dir, { recursive: true })
  const jobFile = join(dir, `job-${Date.now()}.json`)
  const stopFile = join(dir, `stop-${Date.now()}.flag`)
  writeFileSync(
    jobFile,
    JSON.stringify({
      dest_subdir: 'PaperLite',
      items: items.map((it) => ({ id: it.id, doi: it.doi ?? '', ident: it.ident ?? '', title: it.title ?? '', db: it.db, try_oa_first: it.tryOaFirst }))
    }),
    'utf8'
  )
  const env: NodeJS.ProcessEnv = { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' }
  delete env.ELECTRON_RUN_AS_NODE
  const child = spawn(resolvePython(s.python), [bridgePath(), '--system-dir', s.systemDir, '--job', jobFile, '--stop-file', stopFile], {
    cwd: s.systemDir,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    env
  })
  const me: Job = { child, stopFile, dir, forcedKill: false }
  job = me

  // 每个任务自己记收尾：被强行中止时 job 已经被清掉了，不能靠"job 还是它"来判断
  let finished = false
  const finish = async (code: number | null, forced: boolean): Promise<void> => {
    if (finished) return
    finished = true
    if (job?.child === child) job = null
    if (forced || me.forcedKill) await killOrphanEdge()
    try {
      rmSync(jobFile, { force: true })
      rmSync(stopFile, { force: true })
    } catch {
      /* 临时文件而已 */
    }
    if (!sawDone) send({ type: 'exit', msg: me.forcedKill ? '下载任务已中止' : `下载程序退出了（代码 ${code ?? '?'}）${stderr.trim() ? `：${stderr.trim().split('\n').pop() ?? ''}` : ''}` })
  }

  let buffer = ''
  let sawDone = false
  let stderr = ''
  const seen = new Set<string>()
  const consume = async (line: string): Promise<void> => {
    if (!line.startsWith('{')) return // 脚本里别的输出，不管
    let e: FetchEvent
    try {
      e = JSON.parse(line) as FetchEvent
    } catch {
      return
    }
    if (e.type === 'done' || e.type === 'fatal') sawDone = true
    if (e.type !== 'item' || !e.id || e.status !== 'ok' || !e.path || seen.has(e.id)) {
      send(e)
      return
    }
    // 下到了：导进书架（按内容去重），把结果告诉界面。导入报错不算下载失败，单独说明
    seen.add(e.id)
    try {
      const r = await importPdfFiles([e.path])
      if (r.imported[0]) e.readingId = r.imported[0].id
      else if (r.duplicates.length > 0) e.readingId = null
      else {
        e.status = 'error'
        e.msg = `下载到了但没能导入：${r.invalid.join('、') || '读取失败'}`
      }
    } catch (err) {
      e.status = 'error'
      e.msg = `下载到了但导入出错：${String(err).slice(0, 120)}`
    }
    send(e)
  }
  // 事件按顺序处理（导入要一篇一篇来）：收到的行排成队，依次交给 consume
  let queue: Promise<void> = Promise.resolve()
  child.stdout!.setEncoding('utf8')
  child.stdout!.on('data', (chunk: string) => {
    buffer += chunk
    for (let nl = buffer.indexOf('\n'); nl >= 0; nl = buffer.indexOf('\n')) {
      const line = buffer.slice(0, nl).trim()
      buffer = buffer.slice(nl + 1)
      queue = queue.then(() => consume(line))
    }
  })
  child.stderr!.setEncoding('utf8')
  child.stderr!.on('data', (d: string) => {
    stderr = (stderr + d).slice(-2000)
  })
  child.on('error', (err) => {
    sawDone = true
    send({ type: 'exit', msg: `启动下载程序失败：${err.message}` })
    void finish(1, false)
  })
  child.on('close', (code) => {
    // 等队列里的事件（含导入）都处理完再收尾，界面上"完成"才排在最后
    queue = queue.then(() => finish(code, false))
  })
}

/** 停下当前任务：先请它做完手上这篇自己退，20 秒还没退再强杀 */
function cancel(): boolean {
  if (!job) return false
  try {
    writeFileSync(job.stopFile, '')
  } catch {
    /* 写不了就等下面直接强杀 */
  }
  const j = job
  setTimeout(() => {
    if (job !== j) return
    j.forcedKill = true
    j.child.kill()
  }, 20_000)
  return true
}

export function registerFetchIpc(): void {
  ipcMain.handle('fetch:status', (): Promise<FetchStatus> => status())
  ipcMain.handle('fetch:saveSettings', (_e, input: Partial<FetchSettings>): FetchSettings => {
    const s = loadSettings()
    s.fetch = {
      systemDir: typeof input.systemDir === 'string' && input.systemDir.trim() ? input.systemDir.trim() : s.fetch.systemDir,
      python: typeof input.python === 'string' ? input.python.trim() : s.fetch.python
    }
    saveSettings(s)
    return s.fetch
  })

  ipcMain.handle('fetch:resolve', async (_e, lines: string[]): Promise<FetchItem[]> => {
    const { fetch } = loadSettings()
    const hist = readHistory(fetch.systemDir)
    const onShelf = getDb().prepare('SELECT reading_id FROM paper_meta WHERE lower(doi) = lower(?)')
    const out: FetchItem[] = []
    const seen = new Set<string>()
    for (const raw of (Array.isArray(lines) ? lines : []).map((l) => String(l ?? '').trim()).filter(Boolean)) {
      const p = parseLine(raw)
      const it: FetchItem = {
        id: String(out.length + 1),
        line: raw,
        kind: p.kind,
        doi: p.doi,
        ident: p.ident,
        db: p.db,
        title: null,
        journal: null,
        year: null,
        oa: false,
        tryOaFirst: false,
        state: 'ready',
        localPath: null,
        error: p.error
      }
      if (!it.error) {
        if (it.doi) {
          Object.assign(it, await metaOfDoi(it.doi))
          it.db = dbOf(it.doi)
        } else if (it.ident) {
          // 只有 PII：问 Crossref 这个 PII 对应的 DOI，好知道题目、也好判断书架上有没有
          const r = await tryGet(`https://api.crossref.org/works?filter=alternative-id:${encodeURIComponent(it.ident)}&rows=1`)
          const item = r?.message?.items?.[0] as AnyRec | undefined
          const doi = cleanDoi(item?.DOI)
          if (doi) {
            it.doi = doi
            Object.assign(it, await metaOfDoi(doi))
            it.db = it.db === 'sciencedirect' ? 'sciencedirect' : dbOf(doi)
          }
        } else if (it.kind === 'title') {
          Object.assign(it, await findByTitle(raw))
          if (!it.doi) it.error = '按这个标题没找到对应的论文（请用论文的原文标题，或直接给 DOI）'
          if (it.doi) it.db = dbOf(it.doi)
        }
        if (it.doi) it.tryOaFirst ||= /^10\.48550\//i.test(it.doi)
        // 同一批里重复出现的只留第一条
        const key = it.doi?.toLowerCase() ?? it.ident?.toLowerCase()
        if (key && seen.has(key)) it.error = '和上面的一篇重复'
        else if (key) seen.add(key)
      }
      if (it.error) it.state = 'unresolved'
      else if (it.doi && onShelf.get(it.doi)) it.state = 'on_shelf'
      else {
        const local = findLocal(hist, fetch.systemDir, it.doi, it.ident, it.title)
        if (local) {
          it.state = 'local'
          it.localPath = local
        }
      }
      out.push(it)
    }
    return out
  })

  ipcMain.handle('fetch:history', (_e, days?: number): Promise<HistoryEntry[]> => listHistory(typeof days === 'number' && days > 0 ? Math.min(days, 3650) : 60))

  ipcMain.handle('fetch:start', async (_e, items: FetchItem[]): Promise<boolean> => {
    const list = (Array.isArray(items) ? items : []).filter((it) => it && it.state === 'ready' && (it.doi || it.ident))
    if (list.length === 0) throw new Error('没有可下载的论文')
    if (job) throw new Error('已经有一个下载任务在跑了')
    const st = await status()
    if (!st.ok) throw new Error(st.problems.join('；'))
    if (st.busy) throw new Error(`${st.busyBy.join('；')}。同一时间只能有一个下载会话，等它跑完再来`)
    start(list)
    return true
  })

  ipcMain.handle('fetch:cancel', (): boolean => cancel())

  ipcMain.handle('fetch:importPaths', (_e, paths: string[]): Promise<ImportResult> =>
    importPdfFiles((Array.isArray(paths) ? paths : []).filter((p) => typeof p === 'string' && /\.pdf$/i.test(p)))
  )
}
