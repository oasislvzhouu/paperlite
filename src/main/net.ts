/** 联网的公共部分：每次请求带硬超时，直连不通再走系统代理，并把"连不上"和"接口回绝"分开 */
import { net } from 'electron'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type AnyRec = Record<string, any>

export const UA = {
  'user-agent': 'PaperLite/0.2 (https://github.com/oasislvzhouu/paperlite)',
  accept: 'application/json'
}

/** 接口回了，但状态码不对（404、限流之类）；与"连不上"区分开 */
export class HttpFail extends Error {
  constructor(
    readonly status: number,
    message: string
  ) {
    super(message)
  }
}

/** 连不上（断网、超时、代理挂了）：下次可以再试 */
export class Offline extends Error {}

/** 出错且不是接口明确回绝（404 之类）的，都算连不上 */
export const isOffline = (err: unknown): boolean => !(err instanceof HttpFail)

export const brief = (err: unknown): string => {
  const e = err as { name?: string; message?: string; cause?: { code?: string } } | undefined
  return e?.cause?.code ?? e?.name ?? String(err)
}

/** 没拿到响应的种种（超时、被取消）统一算连不上；接口明确回绝的（HttpFail）和别的程序错误原样保留 */
const offline = (e: unknown): Error => {
  if (e instanceof Offline || e instanceof HttpFail) return e
  if (e instanceof Error && (e.name === 'TimeoutError' || e.name === 'AbortError')) return new Offline('超时')
  return e instanceof Error ? e : new Offline(String(e))
}

/** 给一次请求加硬超时：到点就按失败算，不管底下那次请求还有没有回音（系统代理挂起时 AbortSignal 不一定管用） */
export const withTimer = <T>(p: Promise<T>, ms: number, label: string): Promise<T> =>
  new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Offline(`${label}超时`)), ms)
    p.then(
      (v) => {
        clearTimeout(timer)
        resolve(v)
      },
      (e) => {
        clearTimeout(timer)
        reject(offline(e))
      }
    )
  })

/** 走一条路取一次：直连，或者 Chromium 的网络栈（跟着系统代理设置走） */
const via = (url: string, proxy: boolean, ms: number, headers: Record<string, string>): Promise<Response> => {
  const init = { headers, signal: AbortSignal.timeout(ms) } as RequestInit
  return withTimer(proxy ? net.fetch(url, init) : fetch(url, init), ms + 2000, proxy ? '系统代理' : '直连')
}

/** 先直连；偶发的连接被重置就立刻再试一次；还不通再走系统代理（开着 Clash 的人，国外接口有时只有代理能通）。
 *  大模型请求不走这里：那些是国内接口，直连就通，不该跟着系统代理绕一圈 */
export async function fetchAny(url: string, timeoutMs = 10_000, headers: Record<string, string> = UA): Promise<Response> {
  const host = new URL(url).host
  const attempt = async (proxy: boolean): Promise<Response | Error> => {
    try {
      return await via(url, proxy, timeoutMs, headers)
    } catch (err) {
      if (err instanceof HttpFail) throw err
      return offline(err)
    }
  }
  const first = await attempt(false)
  if (first instanceof Response) return first
  // 超时就不再直连第二次了（白白多等一轮）；只有被重置、被拒这类立刻失败的才马上重试
  let second: Response | Error = first
  if (!(first instanceof Offline)) second = await attempt(false)
  if (second instanceof Response) return second
  console.warn(`[paperlite-net] 直连 ${host} 不通（${brief(first)}${second === first ? '' : `，${brief(second)}`}），改走系统代理`)
  const third = await attempt(true)
  if (third instanceof Response) return third
  throw new Offline(`连不上 ${host}（直连：${brief(first)}；系统代理：${brief(third)}）`)
}

/** 读响应体也带硬超时：头回来了、正文卡住不动的情况也有 */
export const bodyText = (res: Response, ms = 20_000): Promise<string> => withTimer(res.text(), ms, '读取响应')

/** 取 JSON；404 当作"没查到"抛 HttpFail，别的状态码另外记一笔。
 *  429 是对方嫌来得太勤：等一会儿再试（最多 tries 次，一次比一次等得久），还不行才算失败 */
export async function getJson(url: string, timeoutMs = 10_000, tries = 3): Promise<AnyRec> {
  for (let i = 1; ; i++) {
    const res = await fetchAny(url, timeoutMs)
    if (res.ok) return (await res.json()) as AnyRec
    const host = new URL(url).host
    if (res.status === 429 && i < tries) {
      // 对方说了多久之后再来就听它的；没说就 3 秒、6 秒往上加
      const retryAfter = Number(res.headers.get('retry-after'))
      const wait = Math.min(Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : 3000 * i, 15_000)
      console.warn(`[paperlite-net] ${host} 限流了（HTTP 429），${Math.round(wait / 1000)} 秒后重试`)
      await new Promise((r) => setTimeout(r, wait))
      continue
    }
    // 404 是正常的"没查到"，别的状态码（限流、超预算）值得记一笔
    if (res.status !== 404) console.warn(`[paperlite-net] ${host} 回了 HTTP ${res.status}：${(await res.text().catch(() => '')).slice(0, 160)}`)
    throw new HttpFail(res.status, `HTTP ${res.status}`)
  }
}
