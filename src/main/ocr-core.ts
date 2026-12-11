/**
 * PP-OCR 的预处理、检测后处理与识别解码（纯函数，不依赖 Electron）。
 * 主进程的 OCR worker 与离线脚本共用。
 *
 * 模型是 PaddleOCR 的 PP-OCR（ONNX，Apache-2.0）：
 *   - 检测 ch_PP-OCRv5_det_mobile（4.8MB）：整页图 → 每行文字的框
 *   - 识别 PP-OCRv6_rec_small（21MB）：一行图 → 文字。中、英、日等 50 种文字在同一个
 *     模型里，中英混排不用切语言
 * 扫描件 PDF 自带的隐形 OCR 文字层不光内容会错，行框也会偏（有的错开一两个字、有的
 * 整行往上挪半行），所以检测和识别都自己来，那一层文字不用。
 */
import type { OcrPageLine } from '../shared/types'

/** 识别模型输入的高度（PP-OCRv4/v5/v6 的 mobile、small 都是 48） */
export const REC_HEIGHT = 48
/** 识别输入宽度上限：太长的行按比例缩进来，宁可挤一点也不要超时 */
export const REC_MAX_WIDTH = 2400
/** 检测模型的输入长边上限：300dpi 的 A4 是 3509px，缩到 1280 时 9pt 的字约 14px 高 */
export const DET_LIMIT = 1280
/** 换模型或换后处理时改掉它，主进程据此让旧的识别缓存失效 */
export const OCR_MODEL_TAG = 'ppocrv5-det+ppocrv6-small-rec-v1'

/** 一页的 RGB 像素：MuPDF Pixmap 的最小抽象 */
export interface RgbImage {
  data: ArrayLike<number>
  width: number
  height: number
  stride: number
  channels: number
}

export interface OrtTensorLike {
  data: ArrayLike<unknown>
  dims: readonly number[]
}

export interface OrtSessionLike {
  inputNames: readonly string[]
  outputNames: readonly string[]
  // 只用到这几个成员；ONNX Runtime 自己的类型带一大串联合类型，这里不去迁就它
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  run(feeds: any, options?: any): Promise<any>
}

export interface OrtModuleLike {
  Tensor: new (type: string, data: Float32Array, dims: number[]) => unknown
}

/** 页面坐标（pt，自页顶起算）的一个矩形 */
export interface OcrLineBox {
  x: number
  y: number
  w: number
  h: number
}

export interface OcrLineResult {
  text: string
  conf: number
}

export type { OcrPageLine }

/** 字典：每行一个字符。下标 0 是 CTC 空白，字符 i 的类别号是 i；末尾补一个空格 */
export function loadRecDict(text: string): string[] {
  const lines = text.split(/\r?\n/).map((l) => (l.endsWith('\r') ? l.slice(0, -1) : l))
  const out = ['']
  for (let i = 0; i < lines.length; i++) {
    // 末尾的空行是文件结尾的换行，不是字符
    if (lines[i] === '' && i === lines.length - 1) continue
    out.push(lines[i])
  }
  out.push(' ')
  return out
}

/**
 * 缩放到 oh 高、ow 宽（双线性；先做整数倍的盒式缩小，免得下采样丢细节）。
 * 输出 [3, oh, ow]，已按 (v/255 − 0.5)/0.5 归一化——PP-OCR 检测、识别模型的输入口径。
 * 源图是交错存的 RGB（每像素 channels 个分量、每行 stride 个字节）
 */
export function resizeRgb(
  src: ArrayLike<number>,
  w: number,
  h: number,
  ow: number,
  oh: number,
  stride = w * 3,
  channels = 3
): Float32Array {
  let cw = w
  let ch = h
  let cs = stride
  let cc = channels
  let cur: ArrayLike<number> = src
  while (cw >= ow * 2 && ch >= oh * 2) {
    const nw = Math.floor(cw / 2)
    const nh = Math.floor(ch / 2)
    const next = new Uint8Array(nw * nh * 3)
    for (let y = 0; y < nh; y++) {
      const r0 = y * 2 * cs
      const r1 = r0 + cs
      for (let x = 0; x < nw; x++) {
        const a = x * 2 * cc
        for (let c = 0; c < 3; c++) {
          next[(y * nw + x) * 3 + c] =
            (cur[r0 + a + c] + cur[r0 + a + cc + c] + cur[r1 + a + c] + cur[r1 + a + cc + c] + 2) >> 2
        }
      }
    }
    cur = next
    cw = nw
    ch = nh
    cs = nw * 3
    cc = 3
  }
  const out = new Float32Array(3 * ow * oh)
  const sx = cw / ow
  const sy = ch / oh
  for (let y = 0; y < oh; y++) {
    const fy = Math.min(ch - 1.001, (y + 0.5) * sy - 0.5)
    const y0 = Math.max(0, Math.floor(fy))
    const y1 = Math.min(ch - 1, y0 + 1)
    const wy = fy - y0
    const row0 = y0 * cs
    const row1 = y1 * cs
    for (let x = 0; x < ow; x++) {
      const fx = Math.min(cw - 1.001, (x + 0.5) * sx - 0.5)
      const x0 = Math.max(0, Math.floor(fx))
      const x1 = Math.min(cw - 1, x0 + 1)
      const wx = fx - x0
      const a = x0 * cc
      const b = x1 * cc
      const d = y * ow + x
      for (let c = 0; c < 3; c++) {
        const v =
          cur[row0 + a + c] * (1 - wx) * (1 - wy) +
          cur[row0 + b + c] * wx * (1 - wy) +
          cur[row1 + a + c] * (1 - wx) * wy +
          cur[row1 + b + c] * wx * wy
        out[(c * oh + y) * ow + x] = (v / 255 - 0.5) / 0.5
      }
    }
  }
  return out
}

/**
 * CTC 解码：逐时间步取最大概率的类别，去掉空白和连续重复。
 * 置信度 = 实际留下的那些字符的概率均值。
 * RapidOCR 转出来的这个 ONNX 模型输出已经是 softmax 之后的概率（不是 logits）；
 * 稳妥起见每一步先看一眼：取值都在 0~1 且加起来是 1 就直接当概率，否则再做一次 softmax
 */
export function decodeCtc(logits: ArrayLike<number>, offset: number, T: number, C: number, chars: string[]): OcrLineResult {
  let text = ''
  let probSum = 0
  let probN = 0
  let last = 0
  const probs = new Float64Array(C)
  for (let t = 0; t < T; t++) {
    const base = offset + t * C
    let max = -Infinity
    let rawSum = 0
    for (let c = 0; c < C; c++) {
      if (logits[base + c] > max) max = logits[base + c]
      rawSum += logits[base + c]
    }
    if (max <= 1 && Math.abs(rawSum - 1) < 1e-2) {
      let best = 0
      for (let c = 1; c < C; c++) if (logits[base + c] > logits[base + best]) best = c
      if (best !== 0 && best !== last) {
        text += chars[best] ?? ''
        probSum += logits[base + best]
        probN++
      }
      last = best
      continue
    }
    let sum = 0
    for (let c = 0; c < C; c++) {
      const e = Math.exp(logits[base + c] - max)
      probs[c] = e
      sum += e
    }
    let best = 0
    for (let c = 1; c < C; c++) if (probs[c] > probs[best]) best = c
    if (best !== 0 && best !== last) {
      text += chars[best] ?? ''
      probSum += probs[best] / sum
      probN++
    }
    last = best
  }
  return { text, conf: probN ? probSum / probN : 0 }
}

/** 像素是不是"字"（黑字白底：三通道加起来不到 330） */
function isInk(img: RgbImage, x: number, y: number): boolean {
  const i = y * img.stride + x * img.channels
  const d = img.data
  return d[i] + d[i + (img.channels > 1 ? 1 : 0)] + d[i + (img.channels > 2 ? 2 : 0)] < 330
}

/** 一行像素里有没有足够的字（≥ need 个），用来忽略扫描噪点 */
function rowHasInk(img: RgbImage, y: number, xa: number, xb: number, need: number): boolean {
  if (y < 0 || y >= img.height) return false
  let n = 0
  for (let x = xa; x < xb; x++) if (isInk(img, x, y) && ++n >= need) return true
  return false
}

function colHasInk(img: RgbImage, x: number, ya: number, yb: number, need: number): boolean {
  if (x < 0 || x >= img.width) return false
  let n = 0
  for (let y = ya; y < yb; y++) if (isInk(img, x, y) && ++n >= need) return true
  return false
}

/**
 * 把一个大致的行框贴到画面上真正的字上：先收成框内实际有墨迹的范围，再看四条边上
 * 是否压着字（字还在往外伸），是的话伸到字断掉为止——字与字之间的空隙（最多 0.15 个
 * 字高）要跨过去，词与词、行与行、栏与栏之间的空白才停，同一行带上别的行框挡在前面
 * 时不越过去。框里没有墨迹时返回 null
 */
export function snapLineBox(img: RgbImage, scale: number, box: OcrLineBox, boxes: OcrLineBox[] = []): OcrLineBox | null {
  const bx0 = Math.max(0, Math.round(box.x * scale))
  const bx1 = Math.min(img.width, Math.round((box.x + box.w) * scale))
  const by0 = Math.max(0, Math.round(box.y * scale))
  const by1 = Math.min(img.height, Math.round((box.y + box.h) * scale))
  if (bx1 - bx0 < 3 || by1 - by0 < 2) return null
  // 左右的界：同一行带上别的框挡在前面时不越过去
  let leftLimit = 0
  let rightLimit = img.width - 1
  for (const o of boxes) {
    if (o === box) continue
    const ox0 = Math.round(o.x * scale)
    const ox1 = Math.round((o.x + o.w) * scale)
    const oy0 = Math.round(o.y * scale)
    const oy1 = Math.round((o.y + o.h) * scale)
    // 同一行带：竖向重叠不低于较矮者的一半
    if (Math.min(oy1, by1) - Math.max(oy0, by0) < 0.5 * Math.max(1, Math.min(oy1 - oy0, by1 - by0))) continue
    if (ox1 <= bx0) leftLimit = Math.max(leftLimit, ox1)
    else if (ox0 >= bx1) rightLimit = Math.min(rightLimit, ox0)
    else {
      // 两个框横向重叠（检测把一行拆成了叠着的两段，比如标题的编号和题名）：以重叠段的中点为界，
      // 否则编号的框会把题名的头几个字吞进来
      const mid = Math.round((Math.max(bx0, ox0) + Math.min(bx1, ox1)) / 2)
      if (ox0 > bx0) rightLimit = Math.min(rightLimit, mid)
      else if (ox1 < bx1) leftLimit = Math.max(leftLimit, mid)
    }
  }
  const tx0 = Math.max(bx0, leftLimit)
  const tx1 = Math.min(bx1, rightLimit + 1)
  if (tx1 - tx0 < 3) return null
  // 收：行方向、列方向各留一点给墨迹不足一行/一列的边（字的圆头、细笔画）
  const rowNeed = Math.max(1, Math.round((tx1 - tx0) * 0.015))
  const colNeed = Math.max(1, Math.round((by1 - by0) * 0.06))
  let top = -1
  let bot = -1
  for (let y = by0; y < by1; y++)
    if (rowHasInk(img, y, tx0, tx1, rowNeed)) {
      if (top < 0) top = y
      bot = y
    }
  if (top < 0) return null
  let left = -1
  let right = -1
  for (let x = tx0; x < tx1; x++)
    if (colHasInk(img, x, top, bot + 1, colNeed)) {
      if (left < 0) left = x
      right = x
    }
  if (left < 0) return null
  const hpx = Math.max(3, bot - top + 1)
  // 伸：框的边上还压着字才伸
  const winXa = Math.max(0, left - 3 * hpx)
  const winXb = Math.min(img.width, right + 3 * hpx)
  if (top > 0 && rowHasInk(img, top - 1, winXa, winXb, 3)) {
    for (let y = top - 1; y >= Math.max(0, top - 1.2 * hpx); y--) {
      if (!rowHasInk(img, y, winXa, winXb, 3)) break
      top = y
    }
  }
  if (bot + 1 < img.height && rowHasInk(img, bot + 1, winXa, winXb, 3)) {
    for (let y = bot + 1; y <= Math.min(img.height - 1, bot + 1.2 * hpx); y++) {
      if (!rowHasInk(img, y, winXa, winXb, 3)) break
      bot = y
    }
  }
  const gapMax = Math.max(3, Math.round(0.15 * (bot - top + 1)))
  if (left > leftLimit && colHasInk(img, left - 1, top, bot + 1, 2)) {
    let gap = 0
    for (let x = left - 1; x >= Math.max(leftLimit, left - 4 * hpx); x--) {
      if (colHasInk(img, x, top, bot + 1, 2)) {
        left = x
        gap = 0
      } else if (++gap > gapMax) break
    }
  }
  if (right < rightLimit && colHasInk(img, right + 1, top, bot + 1, 2)) {
    let gap = 0
    for (let x = right + 1; x <= Math.min(rightLimit, right + 4 * hpx); x++) {
      if (colHasInk(img, x, top, bot + 1, 2)) {
        right = x
        gap = 0
      } else if (++gap > gapMax) break
    }
  }
  if (right <= left || bot < top) return null
  return { x: left / scale, y: top / scale, w: (right - left + 1) / scale, h: (bot - top + 1) / scale }
}

/**
 * 检测一页里的文字行（DBNet：整页缩到长边 DET_LIMIT 以内 → 概率图 → 取 > 0.3 的连通块
 * → 每块外扩一些还原被收缩的字框）。只按横排文字的轴对齐外框算：竖排、斜排的行
 * 外框又高又窄，识别不了，直接不要。返回页面坐标（pt）
 */
export async function detectTextBoxes(
  ort: OrtModuleLike,
  det: OrtSessionLike,
  img: RgbImage,
  scale: number
): Promise<Array<OcrLineBox & { score: number }>> {
  // 检测模型里的下采样要求边长是 32 的倍数（PaddleOCR 的预处理也是这么取整的）
  const f = Math.min(1, DET_LIMIT / Math.max(img.width, img.height))
  const w2 = Math.max(32, Math.round((img.width * f) / 32) * 32)
  const h2 = Math.max(32, Math.round((img.height * f) / 32) * 32)
  const feed = resizeRgb(img.data, img.width, img.height, w2, h2, img.stride, img.channels)
  const res = await det.run({ [det.inputNames[0]]: new ort.Tensor('float32', feed, [1, 3, h2, w2]) })
  const ten = res[det.outputNames[0]] as OrtTensorLike
  const dims = ten.dims
  const H = dims[dims.length - 2]
  const W = dims[dims.length - 1]
  const prob = ten.data
  const kx = img.width / W / scale
  const ky = img.height / H / scale
  const visited = new Uint8Array(H * W)
  const stack: number[] = []
  const out: Array<OcrLineBox & { score: number }> = []
  for (let i = 0; i < H * W; i++) {
    if (visited[i] || (prob[i] as number) <= 0.3) continue
    visited[i] = 1
    stack.length = 0
    stack.push(i)
    let n = 0
    let sum = 0
    let minX = W
    let maxX = 0
    let minY = H
    let maxY = 0
    while (stack.length > 0) {
      const cur = stack.pop() as number
      const cy = (cur / W) | 0
      const cx = cur - cy * W
      n++
      sum += prob[cur] as number
      if (cx < minX) minX = cx
      if (cx > maxX) maxX = cx
      if (cy < minY) minY = cy
      if (cy > maxY) maxY = cy
      for (let dy = -1; dy <= 1; dy++) {
        const ny = cy + dy
        if (ny < 0 || ny >= H) continue
        for (let dx = -1; dx <= 1; dx++) {
          const nx = cx + dx
          if (nx < 0 || nx >= W) continue
          const j = ny * W + nx
          if (!visited[j] && (prob[j] as number) > 0.3) {
            visited[j] = 1
            stack.push(j)
          }
        }
      }
    }
    const wc = maxX - minX + 1
    const hc = maxY - minY + 1
    // 竖着长的（竖排/斜排文字）不要；小到只有一个格子的也不要。
    // 单个数字、单个字母只有一两个格子宽（章节号 "2"），不能按宽度卡
    if (hc < 2 || wc < 1 || hc * ky > wc * kx * 0.9) continue
    // 训练时把字框收缩过（shrink 0.4），这里按字高外扩回来：上下各 0.3、左右各 0.6 个字高
    const padY = hc * 0.3
    const padX = hc * 0.6
    out.push({
      x: (minX - padX) * kx,
      y: (minY - padY) * ky,
      w: (wc + 2 * padX) * kx,
      h: (hc + 2 * padY) * ky,
      score: sum / n
    })
  }
  return out
}

/** 从整页像素里裁出一行（含留白）并缩放成识别模型的输入；裁不出东西返回 null */
function cropLine(img: RgbImage, scale: number, box: OcrLineBox): { data: Float32Array; w: number } | null {
  const padX = Math.max(0.8, box.h * 0.12)
  const padY = box.h * 0.35
  const x0 = Math.max(0, Math.floor((box.x - padX) * scale))
  const x1 = Math.min(img.width, Math.ceil((box.x + box.w + padX) * scale))
  const y0 = Math.max(0, Math.floor((box.y - padY) * scale))
  const y1 = Math.min(img.height, Math.ceil((box.y + box.h + padY) * scale))
  const w = x1 - x0
  const h = y1 - y0
  if (w < 6 || h < 6) return null
  // 裁出行单独拷成紧凑的 RGB（行与行之间可能有对齐填充，直接按偏移读）
  const rgb = new Uint8Array(w * h * 3)
  const nc = img.channels
  for (let y = 0; y < h; y++) {
    const row = (y0 + y) * img.stride
    for (let x = 0; x < w; x++) {
      const s = row + (x0 + x) * nc
      const d = (y * w + x) * 3
      rgb[d] = img.data[s]
      rgb[d + 1] = nc > 1 ? img.data[s + 1] : img.data[s]
      rgb[d + 2] = nc > 2 ? img.data[s + 2] : img.data[s]
    }
  }
  const ow = Math.max(16, Math.min(REC_MAX_WIDTH, Math.round((w * REC_HEIGHT) / h)))
  return { data: resizeRgb(rgb, w, h, ow, REC_HEIGHT), w: ow }
}

/** 按给定的行框逐行识别，返回值与 boxes 同序（裁不出、什么都没认出的行是 null） */
export async function recognizeLines(
  ort: OrtModuleLike,
  session: OrtSessionLike,
  chars: string[],
  img: RgbImage,
  scale: number,
  boxes: OcrLineBox[],
  opts: { widthStep?: number } = {}
): Promise<Array<OcrLineResult | null>> {
  const out: Array<OcrLineResult | null> = new Array(boxes.length).fill(null)
  const step = Math.max(1, opts.widthStep ?? 32)
  const inputName = session.inputNames[0]
  const outputName = session.outputNames[0]
  const crops: Array<{ idx: number; data: Float32Array; w: number }> = []
  for (let i = 0; i < boxes.length; i++) {
    const c = cropLine(img, scale, boxes[i])
    if (c) crops.push({ idx: i, ...c })
  }
  // 先全部裁好，再按宽度从小到大送进模型
  crops.sort((a, b) => a.w - b.w)
  for (const c of crops) {
    const W = Math.min(REC_MAX_WIDTH, Math.ceil(c.w / step) * step)
    const feed = new Float32Array(3 * REC_HEIGHT * W)
    for (let ch = 0; ch < 3; ch++) {
      // 逐行拷贝：右边补 0（归一化后的中性灰）
      const dst = ch * REC_HEIGHT * W
      for (let y = 0; y < REC_HEIGHT; y++)
        feed.set(c.data.subarray(ch * c.w * REC_HEIGHT + y * c.w, ch * c.w * REC_HEIGHT + (y + 1) * c.w), dst + y * W)
    }
    const res = await session.run({ [inputName]: new ort.Tensor('float32', feed, [1, 3, REC_HEIGHT, W]) })
    const ten = res[outputName] as OrtTensorLike
    const dims = ten.dims
    const C = dims[dims.length - 1]
    const T = dims[dims.length - 2]
    const r = decodeCtc(ten.data as ArrayLike<number>, 0, T, C, chars)
    if (r.text.trim()) out[c.idx] = { text: r.text.trim(), conf: r.conf }
  }
  return out
}

/**
 * 一条行的基线与字号（页面坐标，pt）。
 * - 基线：墨迹最多的那一行往下、覆盖还不低于峰值 35% 的最后一行——降部（g、p、q 的尾巴）的覆盖很低，不算；
 * - 字高：取"覆盖不低于峰值 8%"的头尾两行。行里夹着的上下标、求和号、大括号只在顶上/底下占
 *   很窄一条，覆盖不到 8%，不会把正文行撑成大字号（否则带行内公式的正文会被当成标题）；
 * - 只有 x 高度的拉丁行、纯数字行墨迹偏矮，不足整页正文行高的 72% 时按正文行高补
 */
function lineGeometry(img: RgbImage, scale: number, box: OcrLineBox, bodyHpx: number): { base: number; size: number; dense: number } {
  const y0 = Math.max(0, Math.round(box.y * scale))
  const y1 = Math.min(img.height, Math.round((box.y + box.h) * scale))
  const x0 = Math.max(0, Math.round(box.x * scale))
  const x1 = Math.min(img.width, Math.round((box.x + box.w) * scale))
  let peakRow = y0
  let peak = 1
  const cnt: number[] = []
  for (let y = y0; y < y1; y++) {
    let n = 0
    for (let x = x0; x < x1; x++) if (isInk(img, x, y)) n++
    cnt.push(n)
    if (n > peak) {
      peak = n
      peakRow = y
    }
  }
  let baseRow = peakRow
  for (let y = peakRow + 1; y < y1; y++) {
    if (cnt[y - y0] >= peak * 0.35) baseRow = y
    else break
  }
  const solid = Math.max(2, peak * 0.08)
  let topRow = baseRow
  for (let y = baseRow; y >= y0; y--) {
    if (cnt[y - y0] >= solid) topRow = y
    else break
  }
  let botRow = baseRow
  for (let y = baseRow + 1; y < y1; y++) {
    if (cnt[y - y0] >= solid) botRow = y
    else break
  }
  const hp = Math.max(botRow - topRow + 1, 0.72 * bodyHpx)
  // 密带：从墨迹最多的一行往上、覆盖还不低于峰值 25% 的那一段（汉字的整个字身、拉丁字母的 x 高度）
  let denseTop = peakRow
  for (let y = peakRow; y >= y0; y--) {
    if (cnt[y - y0] >= peak * 0.25) denseTop = y
    else break
  }
  return { base: (baseRow + 1) / scale, size: hp / scale / 0.95, dense: baseRow - denseTop + 1 }
}

export interface OcrPageStat {
  detMs: number
  recMs: number
  lines: number
}

/**
 * 整页文字识别：检测文字行 → 把每个框贴到画面的墨迹上 → 逐行识别 → 估基线和字号。
 * 返回的文字行按（上缘、左缘）排序；置信度低于 minConf 的行丢掉
 */
export async function ocrPage(
  ort: OrtModuleLike,
  det: OrtSessionLike,
  rec: OrtSessionLike,
  chars: string[],
  img: RgbImage,
  scale: number,
  opts: { minConf?: number; onStat?: (s: OcrPageStat) => void } = {}
): Promise<OcrPageLine[]> {
  const minConf = opts.minConf ?? 0.3
  const t0 = Date.now()
  const raw = await detectTextBoxes(ort, det, img, scale)
  // 先各自收成墨迹范围（互不越界用原始检测框），再把每条行单独贴到字上
  const tight: Array<OcrLineBox | null> = raw.map((b) => snapLineBox(img, scale, b, raw))
  const boxes = tight.filter((b): b is OcrLineBox => !!b)
  const detMs = Date.now() - t0
  const t1 = Date.now()
  const results = await recognizeLines(ort, rec, chars, img, scale, boxes)
  const recMs = Date.now() - t1
  const kept: Array<{ box: OcrLineBox; text: string; conf: number }> = []
  boxes.forEach((box, i) => {
    const r = results[i]
    if (r && r.conf >= minConf) kept.push({ box, text: r.text, conf: r.conf })
  })
  // 整页正文行高：取较长行的墨迹高度的中位数（扫描件的字号逐行都在抖）
  const heights = kept
    .filter((k) => [...k.text].length >= 6)
    .map((k) => k.box.h * scale)
    .sort((a, b) => a - b)
  const bodyHpx = heights.length ? heights[Math.floor(heights.length / 2)] : 0
  const geo = kept.map(({ box, text }) => {
    const g = lineGeometry(img, scale, box, bodyHpx)
    return { ...g, cjk: /[\u3400-\u9fff]/.test(text), n: [...text].length }
  })
  // 整页正文行高：取较长行的墨迹高度的中位数（扫描件的字号逐行都在抖）
  // 正文字号：按字符数加权取众数（0.25pt 归一）
  const hist = new Map<number, number>()
  for (const g of geo) {
    if (g.n < 4) continue
    const k = Math.round(g.size / 0.25)
    hist.set(k, (hist.get(k) ?? 0) + g.n)
  }
  let body = 0
  let bodyW = -1
  for (const [k, w] of hist)
    if (w > bodyW) {
      bodyW = w
      body = k * 0.25
    }
  // 正文里含汉字的行，密带高度（见 lineGeometry）的中位数：汉字的整个字身，跟字号成正比
  const denseList = geo
    .filter((g) => g.cjk && g.n >= 4 && body > 0 && Math.abs(g.size / body - 1) <= 0.12)
    .map((g) => g.dense)
    .sort((a, b) => a - b)
  const dBody = denseList.length ? denseList[denseList.length >> 1] : 0
  const lines: OcrPageLine[] = kept.map(({ box, text, conf }, i) => {
    const g = geo[i]
    // 含汉字的行如果字号估大了，看密带：上下标、大括号把行撑高了，密带还是正文那么高
    //（作者行、带行内公式的正文），按密带折回去；真正的标题密带跟着字号一起大，不受影响。
    // 纯拉丁行的密带只是 x 高度，跟汉字行不是一回事，不这样折
    let size = g.size
    if (g.cjk && dBody > 0) size = Math.min(size, (g.dense / dBody) * body * 1.08)
    return { text, conf, x: box.x, y: box.y, w: box.w, h: box.h, base: g.base, size }
  })
  lines.sort((a, b) => a.y - b.y || a.x - b.x)
  opts.onStat?.({ detMs, recMs, lines: lines.length })
  return lines
}
