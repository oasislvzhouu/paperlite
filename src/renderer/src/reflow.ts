/**
 * Reflow 引擎 v3：文本 → 行 → 列 → 段落/标题/公式 + 图片提取 + 上下标标记。
 *
 * 管线：pdf.js 文本项 → 行重建（基线聚类 + 列边界切分 + sub/sup 标记）
 *   → 图片提取（算子流 CTM 追踪 + 整页渲染裁剪，仅浏览器环境）
 *   → 双栏检测 → 阅读排序 → 段落合并 → 标题识别 → 页眉页脚过滤
 *
 * 本文件保持纯函数、不触碰 DOM（图片提取按 typeof document 守卫），可在 Node 中单测。
 */
import type { PDFDocumentProxy } from 'pdfjs-dist'
import type { OcrPageLine, OcrRecognizeResult } from '../../shared/types'

export interface ReflowBlock {
  kind: 'heading' | 'paragraph' | 'formula' | 'image' | 'table'
  /** LLM 整页解析产出的公式 LaTeX（渲染层直接 KaTeX） */
  latex?: string | 'table'
  /** heading 级别：1 = 最大字号 */
  level?: number
  /** 来源 PDF 页码（1 起） */
  page: number
  /** 纯文本（测试/翻译用） */
  text: string
  /** 带 sub/sup 标记的安全 HTML（渲染用），仅文本块有 */
  html?: string
  /** 图片块：裁剪出的 dataURL */
  images?: string[]
  /** 公式块：页面上的源区域（pt，y 自页顶向下），用于裁图 */
  rect?: { x0: number; x1: number; y0: number; y1: number }
  /** 公式块：编号锚定的整栏区域（仅供 LLM 识别路径，不作裁图依据） */
  eqZone?: { x0: number; x1: number; y0: number; y1: number }
  /** 几何聚类产出的公式块：矩形已最终化，禁止后续块级合并再动它 */
  geo?: boolean
  /** 原子块（表格/算法）内可选中文字：坐标相对 rect 左上角（pt） */
  textLines?: Array<{ x: number; y: number; fs: number; text: string }>
  /** 跨栏/跨页段落标注（对标 Scholaread 的 -cross 类） */
  cross?: 'col' | 'page'
  /** 以上标条目编号起头的段落（见 Line.itemStart）：不参与跨页脚/跨页的续接合并 */
  itemStart?: boolean
  /** 几何公式簇里的英文散文词数（按逐字符几何剔除上下标连读、变量名，见 proseWordsOf）：
   *  demoteProseFormulas 据此降级；未定义的块退回按文本正则数词 */
  proseWords?: number
  /** 原文字体类别（块内多数行的字体族） */
  fontKind?: 'serif' | 'sans' | 'mono'
  /** 块首行左边界（pt）：区分左对齐标题与居中报头 */
  left?: number
  /** 块内多数行是否粗体 */
  bold?: boolean
  /** 块首行距页顶位置（pt），供图片异步插入时对位 */
  top?: number
  /** 块末行底部（pt）：用于图注上方的矢量图区域推断 */
  bottom?: number
  /** 块末行右边界（pt） */
  right?: number
  /** 首行字号（脚注检测用） */
  firstFontSize?: number
  /** 标题相对正文字号的比例（来自 PDF 原始字号，渲染时用作 em 尺寸） */
  fontScale?: number
  /** 版面对齐（多行标题按各行 x0 是否一致判定） */
  align?: 'left' | 'center'
  /** 标题续行合并后的最后一行 top（内部使用） */
  lastTop?: number
  /** 元数据角色：首页结构化 + 全文图注 + 算法框原子块 + 参考文献条目 */
  role?:
    | 'title'
    | 'authors'
    | 'affiliation'
    | 'abstract'
    | 'keywords'
    | 'meta'
    | 'caption'
    | 'list-item'
    | 'para-cont'
    | 'algorithm'
    | 'ref-entry'
  /** 表题排在表体裁图下方（原文版式如此） */
  captionBelow?: boolean
  /** 整页横排的表格：裁图顺时针（90）/ 逆时针（-90）转 90° 后再显示 */
  rotate?: 90 | -90
}

interface RawTextItem {
  str: string
  transform: number[]
  width: number
  height: number
  fontName?: string
}

/** getTextContent 返回的字体表：fontName → { fontFamily } */
type FontStyles = Record<string, { fontFamily?: string }>

/** 嵌入式数学字体（Computer Modern / MathType / AMS / 符号字库）的典型命名 */
const MATH_FONT_RE =
  /CM(MI|MR|SY|EX|TI|B|ITT|CAL|RMI|MIB|SSI)|MSA[MY]?|MSB[MX]?|Lasy|Symbol|MathType|MT(MI|SY|EX|EXTRA|EXB|MIIT|MITE)|Eurom|Euclid|RSFS|StMary|TXMI|PXMI|wasy|Line[10]|CMBX|LMTT.*Math/i

function isMathFontFamily(family: string | undefined): boolean {
  if (!family) return false
  return MATH_FONT_RE.test(family)
}

/** 符号字体（pi 字体）：老 Springer PDF 把括号/等号/加减号放在一个专用字体的 Latin-1
 *  位置上（AdvP4C4E74：ð Þ ¼ þ ½ 分别是 ( ) = + −），文本层读出来是
 *  "m1€x1 ¼ Fg cos bB ð45Þ"——按 Unicode 判，里面一个数学字符都没有，编号公式整页漏成
 *  正文段。判定按字体：某个字体的非空白字符里 Latin-1 符号位占多数、字母数字占少数
 *  （见 markSymbolFontChars），才把它出的字符当数学字符，并按下表换回原符号。
 *  正文的 Times/Calibri 里偶尔出现的 ¼ ½、冰岛文的 ð þ 占比很低，不会命中 */
const PI_CHAR_MAP: Record<string, string> = {
  '\u00f0': '(',
  '\u00de': ')',
  '\u00bc': '=',
  '\u00fe': '+',
  '\u00bd': '\u2212'
}
/** 字体名去掉子集前缀（"MCWUVL+AdvP4C4E74" → "AdvP4C4E74"） */
const fontBaseName = (name: string): string => name.replace(/^[A-Z]{6}\+/, '')
/** 行的"数学文本"：符号字体里的字符换回运算符/括号后的文本；没有这种字符时就是原文 */
function mathTextOf(l: Line): string {
  const ch = l.chars
  if (!ch) return l.text
  let any = false
  for (let i = 0; i < ch.length; i++)
    if (ch[i].sym) {
      any = true
      break
    }
  if (!any) return l.text
  return ch.map((c) => (c.sym && PI_CHAR_MAP[c.c]) || c.c).join('')
}

/** 逐字符几何（MuPDF walk）。asJSON/asHTML 把一条视觉行按"字体 + 基线"切成多条行：
 *  行内上下标、高括号各自成行，其行顶比所属正文行低/高 3–9pt——既进不了同一视觉行组
 *  （被当成公式碎片裁成图，句子从中间断开），以小字号起头的行行顶也会偏 4pt。
 *  字符级的基线与字号是视觉行合并、行内上下标标记的可靠依据 */
interface CharInfo {
  /** 字符（取自 JSON 行文本：walk 对增补平面字符会截断成 BMP 码元） */
  c: string
  /** 字形原点 x（pt） */
  x: number
  /** 基线（距页顶，pt） */
  base: number
  size: number
  /** 字形步进宽度（pt）：判断片段之间有没有空格 */
  adv: number
  /** 字框高（升部到降部，pt）与字体名：识别横向拉伸的字号（见 calibrateFontStretch） */
  qh: number
  font: string
  bold: boolean
  italic: boolean
  /** 来自符号字体（见 PI_CHAR_MAP）：算数学字符，文本按映射还原 */
  sym?: boolean
}

/** 数学字符区段：运算符、箭头、数学字母数字符号、希腊字母（工程文献中希腊字母≈数学）
 *  注意必须带 u 标志：U+1D400 超越 BMP，无 u 标志时 \u 只取 4 位会把区间拆烂 */
const MATH_CHAR_RE = /[\u2200-\u22FF\u2190-\u21FF\u2A00-\u2AFF\u{1D400}-\u{1D7FF}\u0370-\u03FF]/u

/** 内容启发式：非空白字符中数学字符占比 ≥ 0.25 判为数学片段（字体名不可用时的兜底） */
function looksLikeMathText(text: string): boolean {
  const chars = text.replace(/\s/g, '')
  if (chars.length < 2) return false
  let math = 0
  for (const ch of chars) if (MATH_CHAR_RE.test(ch)) math++
  return math / chars.length >= 0.25
}

/** Unicode 数学字母数字符号（U+1D400 起：𝐀 𝑎 𝜶 𝟎 …）和几个同族的斜体字母（ℎ ℯ ℊ ℴ、ℓ）
 *  换回普通字母。unicode-math 排版的 PDF 正文里的变量全是这组码位：选不中、搜不到，
 *  没装数学字体的机器上显示成方框；Scholaread 的文本里一个都没有（全是普通字母），
 *  不换的话整段只因这些字母对不上而被判成边界错位。
 *  只在管线末尾对成块的 text/html 做，前面的公式/标题判定不受影响；
 *  斜体/粗体在 html 里用 <i>/<b> 保留 */
const MATH_ALPHA_RE = /[\u{1D400}-\u{1D7FF}\u2113\u210E\u212F\u210A\u2134]/u
const MATH_ALPHA_MAP = new Map<string, { out: string; it: boolean; bo: boolean }>()
{
  const inR = (cp: number, a: number, b: number): boolean => cp >= a && cp <= b
  for (let cp = 0x1d400; cp <= 0x1d7ff; cp++) {
    const ch = String.fromCodePoint(cp)
    const out = ch.normalize('NFKC')
    if (out === ch || out.length !== 1) continue // 未分配码位
    const it =
      inR(cp, 0x1d434, 0x1d49b) || // 斜体、粗斜体
      inR(cp, 0x1d608, 0x1d66f) || // 无衬线斜体、无衬线粗斜体
      inR(cp, 0x1d6a4, 0x1d6a5) || // 无点的 ı ȷ
      inR(cp, 0x1d6dc, 0x1d71b) // 希腊文斜体
    const bo =
      cp <= 0x1d433 ||
      inR(cp, 0x1d468, 0x1d49b) ||
      inR(cp, 0x1d4d0, 0x1d503) ||
      inR(cp, 0x1d56c, 0x1d59f) ||
      inR(cp, 0x1d5d4, 0x1d607) ||
      inR(cp, 0x1d63c, 0x1d66f) ||
      inR(cp, 0x1d6a8, 0x1d6db) ||
      inR(cp, 0x1d71c, 0x1d755) ||
      inR(cp, 0x1d760, 0x1d798) ||
      inR(cp, 0x1d7ce, 0x1d7d7) ||
      inR(cp, 0x1d7ec, 0x1d7f5)
    MATH_ALPHA_MAP.set(ch, { out, it, bo })
  }
  MATH_ALPHA_MAP.set('\u2113', { out: 'l', it: false, bo: false }) // ℓ
  for (const [cp, out] of [
    [0x210e, 'h'],
    [0x212f, 'e'],
    [0x210a, 'g'],
    [0x2134, 'o']
  ] as Array<[number, string]>)
    MATH_ALPHA_MAP.set(String.fromCodePoint(cp), { out, it: true, bo: false })
}
const MATH_ALPHA_RE_G = new RegExp(MATH_ALPHA_RE.source, 'gu')
const foldMathText = (s: string): string => s.replace(MATH_ALPHA_RE_G, (ch) => MATH_ALPHA_MAP.get(ch)?.out ?? ch)
/** 一段不含标签的文字：命中的数字实体（MuPDF asHTML 把这些字符输出成 &#x1d465;）先还原成字符，
 *  再把连续同样式的数学字母包进 <i>/<b> */
function foldMathSeg(seg: string): string {
  const s = seg.replace(/&#x([0-9a-f]+);|&#(\d+);/gi, (m, hx: string | undefined, dc: string | undefined) => {
    const cp = parseInt(hx ?? dc ?? '', hx ? 16 : 10)
    const ch = Number.isFinite(cp) ? String.fromCodePoint(cp) : ''
    return ch && MATH_ALPHA_MAP.has(ch) ? ch : m
  })
  if (!MATH_ALPHA_RE.test(s)) return seg
  let out = ''
  let run = ''
  let cur: { it: boolean; bo: boolean } | null = null
  const flushRun = (): void => {
    if (!run || !cur) return
    out += cur.bo && cur.it ? `<b><i>${run}</i></b>` : cur.bo ? `<b>${run}</b>` : cur.it ? `<i>${run}</i>` : run
    run = ''
  }
  for (const ch of s) {
    const m = MATH_ALPHA_MAP.get(ch)
    if (!m || (!m.it && !m.bo)) {
      flushRun()
      out += m ? m.out : ch
      cur = null
      continue
    }
    if (cur && (cur.it !== m.it || cur.bo !== m.bo)) flushRun()
    cur = m
    run += m.out
  }
  flushRun()
  return out
}
/** 行内 HTML 里的数学字母规范化：只改标签之间的文字 */
const foldMathHtml = (html: string): string =>
  html
    .split(/(<[^>]+>)/)
    .map((seg) => (seg.startsWith('<') ? seg : foldMathSeg(seg)))
    .join('')
/** 网址恰好在协议冒号后折行（"…at: https:" + "//www.mdpi.com/…"）：成块拼接出的空格去掉 */
const URL_BREAK_RE = /\b(https?):\s+\/\//g
const repairUrlBreak = (s: string): string => (/https?:\s+\/\//.test(s) ? s.replace(URL_BREAK_RE, '$1://') : s)

interface Frag {
  x: number
  /** 基线 y（PDF 坐标，自下而上） */
  y: number
  w: number
  fontSize: number
  text: string
  isMath: boolean
}

export interface Line {
  page: number
  /** 距页顶的距离（pt） */
  yTop: number
  /** MuPDF JSON 行 bbox 的顶边（只包实际字形）。富文本行顶按行首字体的升部算，
   *  行首是数学字体（升部度量不同）时会偏离栏内基线网格，用它做第二意见 */
  boxTop?: number
  /** 阅读序用的基线带号（orderLines 赋值）：同一视觉行的片段带号相同，按 x 排序 */
  band?: number
  x0: number
  x1: number
  fontSize: number
  text: string
  /** 富文本内联 HTML（保留原文的粗体/斜体/上下标，来自 MuPDF asHTML） */
  rich?: string
  /** 原文字体类别（serif/sans/mono），用于按原文类型匹配随包字体 */
  fontKind?: 'serif' | 'sans' | 'mono'
  /** 原文该行是否粗体（标题判定辅助） */
  bold?: boolean
  /** 行首是粗体小标题、其后还有非粗正文（"Datasets. We use …"）：
   *  强制另起一段——这类段落常常没有首行缩进 */
  leadBold?: boolean
  /** 首页模板强制块类型（Elsevier 报头/作者/关键词/摘要带），跳过启发式 */
  forceKind?: 'heading' | 'paragraph' | 'meta'
  /** 数学字体字符的宽度占比 */
  mathRatio: number
  /** 数学 Unicode 字符数占非空白字符比 */
  charMathRatio: number
  /** ≤2 字符的碎片占比（排版公式常被导出为逐符号碎片） */
  shortFragRatio: number
  fragCount: number
  /** 词数（pdf.js 的 fragCount 是文本项数、MuPDF 行是整行——
   *  判断"是否长句"必须用词数，不能用 fragCount） */
  wordCount: number
  /** 行尾是否带公式编号，如 "(12)" */
  eqNumbered: boolean
  /** 渲染用安全 HTML（含 sub/sup） */
  html: string
  /** 本行主要字号字符的基线（距页顶，pt）。只有取到逐字符数据的行才有 */
  base?: number
  /** 逐字符几何；视觉行合并时据此重建文本与行内上下标 */
  chars?: CharInfo[]
  /** 原始 JSON 文本以空白开头/结尾（文本本身已 trim）：视觉行合并时据此决定片段间是否有空格 */
  spBefore?: boolean
  spAfter?: boolean
  /** 图片行：裁剪 dataURL */
  image?: string
  /** 图片行在页面上的矩形（top-down pt），供阅读器判断与矢量兜底裁图是否同一张图 */
  imgRect?: { x0: number; y0: number; x1: number; y1: number }
  /** 表格区域：该行为表注，附带整表渲染矩形（top-down pt） */
  tableZone?: { x0: number; x1: number; y0: number; y1: number }
  /** 载体行是区域里的第一行文字而不是题名（无标题的代码清单）：块文字留空 */
  capHidden?: boolean
  /** 视觉行各片段的起点（并进来的片段行已标 skip）：下一行对齐其中任一片段
   *  （"3.3" 之后从 x=78 起排的标题文字）都不是段首缩进 */
  pieceX0?: number[]
  /** 行首是上标的条目编号（Springer 首页带号单位 "¹Department of …"、页脚脚注 "¹This work …"）：
   *  由它起头的块自成一条，后续的"续接合并"不得把它并回上一段 */
  itemStart?: boolean
  /** 表注排在表体下方（CVPR/ICML/Springer）：渲染时表题放在裁图之后 */
  tableCapBelow?: boolean

  /** 跨页续表（本行是续页部分的载体）：指向上一页带表注的表 */
  tableContOf?: Line
  /** 旋转排版的行（页边的竖排标签，或整页横排的表格）：不与横排行并成同一视觉行 */
  rot?: boolean
  /** 旋转行在页面上的真实矩形（top-down pt）：横排的 x0..x1 / yTop 只落到首字附近 */
  rotBox?: { x0: number; y0: number; x1: number; y1: number }
  /** 旋转行自下而上读 */
  rotUp?: boolean
  /** 整页横排的表格：该行是表注，附带整表矩形；裁图时转正的方向（顺时针 90° / 逆时针 90°） */
  rotTable?: 90 | -90
  /** 本行是某一表注的折行续行/表题附注（值 = 表注首行）：建表块时并入表题 */
  capCont?: Line
  /** tableZone 实为算法框（"Algorithm N" + 伪代码体）→ 块 role=algorithm */
  tableAlgo?: boolean
  /** tableZone 内的文本行（相对 rect 左上角，供可选中文字覆盖层） */
  zoneText?: Array<{ x: number; y: number; fs: number; text: string }>
  /** 参考文献标题行（居中排版偏离栏锚会被排到栏尾）→ 强制起新块 */
  isRefStart?: boolean
  /** 编号锚定的公式行（display 公式的碎片主体/编号行） */
  eqCollect?: boolean
  /** 预处理阶段已并入其他行的残留（编号行等），主循环跳过 */
  skip?: boolean
  /** 编号行的公式区（整栏宽 × 上下正文行之间），KaTeX 裁图用 */
  eqZone?: { x0: number; x1: number; y0: number; y1: number }
  /** 几何聚类的公式簇标记行：簇内其余行已移除，本行携带最终裁图矩形。
   *  linesToBlocks 直接产块，不再走文本缓冲区 */
  formulaCluster?: { x0: number; x1: number; y0: number; y1: number; text: string; proseWords?: number }
}

/** 词数：不含中日韩字符的空白分隔词 + 每个中日韩字符各算一词。中文没有词间空格，
 *  一行中文按空白切只有 1–3 个"词"，各种"≥N 词才是正文 / ≤4 词是碎片"的判别
 *  对中文全部失效（整段中文曾被当成 2 词的碎片并进上一段） */
export function countWords(text: string): number {
  const cjk = cjkCount(text)
  const latin = text
    .split(/\s+/)
    .filter((t) => t && !/[\u3400-\u4dbf\u4e00-\u9fff]/.test(t)).length
  return cjk + latin
}

/** 文本里的汉字数。公式判别只认拉丁散文词：一行中文含 "=" / "→" 时没有任何
 * "英文散文词"，会被判成公式或公式碎片（中文论文的表格行、带行内符号的正文整行被裁成公式） */
export function cjkCount(text: string): number {
  return text.match(/[\u3400-\u4dbf\u4e00-\u9fff]/g)?.length ?? 0
}

/** 公式编号："(12)"；附录公式带字母 "(A.7)" / "(B.12)" / "(C2.3)"——此前只认纯数字，
 *  附录里的编号行被当成正文并入后面的 "where …" 段 */
const EQ_NUM_CORE = String.raw`(?:\d{1,3}|[A-Z]{1,2}\.?\d{1,3}(?:\.\d{1,3})?)`
const EQ_NUM_TAIL_RE = new RegExp(String.raw`\(\s*${EQ_NUM_CORE}\s*\)\s*$`)
const EQ_NUM_ONLY_RE = new RegExp(String.raw`^\(\s*${EQ_NUM_CORE}\s*\)$`)
const EQ_NUM_TAIL_WITH_BODY_RE = new RegExp(String.raw`^(.{0,70}?)\s*\((${EQ_NUM_CORE})\)\s*$`)
/** 文本里公式编号的个数（"… = Fg cos βB (45) m1 ÿ1 = … (46)"）：各自带编号的两条公式是两条，
 *  不并成一张裁图。"f(1)" 这类函数实参不算 */
const eqNumCount = (t: string): number =>
  (t.match(/(?<![\w)\]])\(\s*\d{1,3}\s*\)(?=\s|$)/g) ?? []).length

const PAGE_NUMBER_RE =
  /^\s*(page\s*\d+|\d+\s*(?:of|\/)\s*\d+|–?\s*\d+\s*–?|-\s*\d+\s*-)\s*$/i

/** 版权/授权样板文字（出版社首页边栏/页脚，不属于正文内容） */
const COPYRIGHT_LINE_RE =
  /rights\/index\.html|all rights reserved|authorized licensed use|personal use is permitted|requires IEEE permission|index\.html for more information|^\s*\d{4}-\d{3,5}[XS]?\s?©|©\s*\d{4}\s+(IEEE|Elsevier|Springer|The Author|by Elsevier)|ieee\.org\/publications|downloaded from (ieee )?xplore|版权所有|未经.{0,10}许可.{0,10}(转载|翻印|复制)/i
/** 开放获取声明（Data in Brief 等逐页印在页顶："This is an open access article under the
 *  CC BY license (http://creativecommons.org/licenses/by/4.0/)"）。正文里的数据可用性
 *  声明也会带这种链接，所以只在页顶/页底丢 */
const CC_LICENSE_LINE_RE = /creativecommons\.org\/licenses|open access article under the [A-Z][A-Z -]*license/i

function escapeHtmlStr(s: string): string {
  return s.replace(/[&<>"']/g, (c) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] as string
  )
}

function median(nums: number[]): number {
  if (nums.length === 0) return 0
  const s = [...nums].sort((a, b) => a - b)
  return s[Math.floor(s.length / 2)]
}

/** 同一基线组内拼接。plain 用于 text（测试/翻译），html 额外把上下标包成 <sub>/<sup>、首字下沉包 <span class="dc"> */
function joinFrags(frags: Frag[]): { text: string; html: string } {
  const sorted = [...frags].sort((a, b) => a.x - b.x)
  // 主字号：按字符数加权（抗 drop cap 离群——29.6pt 的 "B" 只占 1 字符）
  const totalChars = sorted.reduce((n, f) => n + Math.max(1, f.text.length), 0)
  const weighted =
    sorted.reduce((n, f) => n + f.fontSize * Math.max(1, f.text.length), 0) / Math.max(1, totalChars)
  const mainSize = weighted > 0 ? weighted : 10
  const isDropCap = (f: Frag): boolean => f.fontSize > mainSize * 2 && f.text.trim().length <= 2
  // 主基线：按宽度加权取 y（正文行 y 占大头，上下标偏移不干扰）
  const yWeight = new Map<number, number>()
  for (const f of sorted) yWeight.set(f.y, (yWeight.get(f.y) ?? 0) + f.w)
  const mainY = [...yWeight.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? sorted[0].y

  let text = ''
  let html = ''
  let prevEnd = Number.NEGATIVE_INFINITY
  let mode: 'sub' | 'sup' | null = null
  const closeTag = (): void => {
    if (mode === 'sub') html += '</sub>'
    if (mode === 'sup') html += '</sup>'
    mode = null
  }
  for (const f of sorted) {
    const needSpace =
      text !== '' &&
      (f.x - prevEnd > Math.max(1, 0.22 * f.fontSize) &&
        (/[A-Za-z0-9,.;:?!)\]]$/.test(text) || /^[A-Za-z0-9(]/.test(f.text)) ||
        (text !== '' && f.x - prevEnd > 2 * f.fontSize))
    const space = needSpace ? ' ' : ''
    text += space + f.text

    if (isDropCap(f)) {
      closeTag()
      html += `${space}<span class="dc">${escapeHtmlStr(f.text)}</span>`
      prevEnd = f.x + f.w
      continue
    }
    const isSmall = f.fontSize < mainSize * 0.8 && f.fontSize > mainSize * 0.3
    const role: 'sub' | 'sup' | null = isSmall
      ? f.y < mainY - mainSize * 0.12
        ? 'sub'
        : f.y > mainY + mainSize * 0.12
          ? 'sup'
          : null
      : null
    if (role !== mode) {
      closeTag()
      if (role === 'sub') html += '<sub>'
      if (role === 'sup') html += '<sup>'
      mode = role
    }
    html += space + escapeHtmlStr(f.text)
    prevEnd = f.x + f.w
  }
  closeTag()
  return { text: text.replace(/\s+/g, ' ').trim(), html: html.trim() }
}

/** 基线聚类：把文本项组装成行（同一基线 ± 容差，容差覆盖上下标偏移），再按列边界/栏间距切分 */
function fragsToLines(frags: Frag[], pageHeight: number, page: number): Line[] {
  const sorted = [...frags].sort((a, b) => b.y - a.y || a.x - b.x)
  const groups: Frag[][] = []
  let cur: Frag[] = []
  let curY = Number.NaN
  let groupMax = 0
  for (const f of sorted) {
    // 容差：下标并入主行需要 0.45×主字号（但整体封顶 6pt，
    // 否则大字号行（如 18pt 标题）的容差会把下一行（作者行）也吸进来）
    const tol = Math.max(2, 0.45 * f.fontSize, Math.min(0.45 * groupMax, 6))
    if (cur.length === 0 || Math.abs(f.y - curY) <= tol) {
      cur.push(f)
      if (cur.length === 1) curY = f.y
      groupMax = Math.max(groupMax, f.fontSize)
    } else {
      groups.push(cur)
      cur = [f]
      curY = f.y
      groupMax = f.fontSize
    }
  }
  if (cur.length) groups.push(cur)

  // 两阶段列锚：① frag 级宽候选（合并组会把右栏 frags 记到左桶，
  // 组级统计会自我强化地丢锚——见第 2 页 starts=[35] 案例）；
  // ② 组级验证：真锚必有多条行的行首落在其 ±6 内（行内公式
  // 碎片的假锚只被 1-2 条行使用，淘汰）
  const starts: number[] = []
  {
      const cand: number[] = []
    const buckets = new Map<number, number>()
    for (const f of frags) {
      const k = Math.floor(f.x / 10)
      buckets.set(k, (buckets.get(k) ?? 0) + 1)
    }
    const fThreshold = Math.max(3, groups.length * 0.12)
    // 评分制：全部桶按密度出候选 → 按 frag 支持数降序贪心选间距 ≥90 的锚。
    // 旧"先到先得+间距"会让假候选（公式碎片桶）占位挡掉真锚（第 2 页 275 挡 315）
    const scored: Array<{ x: number; uses: number }> = []
    for (const k of [...buckets.keys()].sort((a, b) => a - b)) {
      const self = buckets.get(k) ?? 0
      const c = (buckets.get(k - 1) ?? 0) + self + (buckets.get(k + 1) ?? 0)
      if (c >= fThreshold && self >= fThreshold * 0.5) {
        const x = k * 10 + 5
        let uses = 0
        for (const f of frags) {
          if (f.x >= x - 8 && f.x <= x + 8) uses++
        }
        if (uses >= Math.max(8, frags.length * 0.012)) scored.push({ x, uses })
      }
    }
    scored.sort((a, b) => b.uses - a.uses)
    for (const s2 of scored) {
      if (starts.every((x) => Math.abs(s2.x - x) >= 90)) starts.push(s2.x)
    }
    starts.sort((a, b) => a - b)
  }
  const colIndexOf = (x: number): number => {
    let k = 0
    for (let i = 0; i < starts.length; i++) if (x >= starts[i] - 6) k = i
    return k
  }

  const lines: Line[] = []
  for (const g of groups) {
    const gSize = median(g.map((f) => f.fontSize))
    const gSpan = Math.max(...g.map((f) => f.x + f.w)) - Math.min(...g.map((f) => f.x))
    // 跨栏标题行整行保留，不做列切分——否则标题被拦腰切断。
    // 两类特征：大字号宽行；全大写行（IEEE small caps 标题字号与正文相近）
    const gText0 = g.map((f) => f.text).join('')
    const letters0 = gText0.replace(/[^A-Za-z]/g, '')
    const upperRatio =
      letters0.length >= 6
        ? [...letters0].filter((c) => c === c.toUpperCase()).length / letters0.length
        : 0
    const isWideHeading =
      (gSize >= 13 && gSpan > 150) || (upperRatio >= 0.85 && gSpan > 140)
    // 同一基线上，按列边界与栏间距拆分（双栏论文的栏间距 >> 词间距）
    const byX = [...g].sort((a, b) => a.x - b.x)
    const subgroups: Frag[][] = []
    let sub: Frag[] = []
    let prevEnd = Number.NEGATIVE_INFINITY
    let subCol = -1
    for (const f of byX) {
      const gutter = Math.max(12, 2.2 * f.fontSize)
      const col = colIndexOf(f.x)
      if (
        sub.length > 0 &&
        !isWideHeading &&
        (f.x - prevEnd > gutter || (starts.length > 1 && col !== subCol))
      ) {
        subgroups.push(sub)
        sub = []
      }
      sub.push(f)
      if (sub.length === 1) subCol = col
      prevEnd = f.x + f.w
    }
    if (sub.length) subgroups.push(sub)

    for (const sg of subgroups) {
      const joined = joinFrags(sg)
      const text = joined.text
      if (!text) continue
      // 丢弃纯符号碎片行（孤立上下标/连接符，如 ′′−），无任何字母数字且极短
      if (!/[A-Za-z0-9\u4e00-\u9fff]/.test(text) && text.replace(/\s/g, '').length <= 6) continue
      // 行字号按字符数加权（抗 drop cap：29.6pt 的单字符不应抬高整行字号）
      const wChars = sg.reduce((n, f) => n + Math.max(1, f.text.length), 0)
      const fontSize =
        sg.reduce((n, f) => n + f.fontSize * Math.max(1, f.text.length), 0) / Math.max(1, wChars) ||
        median(sg.map((f) => f.fontSize))
      const totalW = sg.reduce((n, f) => n + f.w, 0)
      const mathW = sg.reduce((n, f) => n + (f.isMath ? f.w : 0), 0)
      const chars = text.replace(/\s/g, '')
      let mathChars = 0
      for (const ch of chars) if (MATH_CHAR_RE.test(ch)) mathChars++
      const shortFrags = sg.filter((f) => f.text.trim().length <= 2).length
      lines.push({
        page,
        yTop: pageHeight - Math.max(...sg.map((f) => f.y)),
        x0: Math.min(...sg.map((f) => f.x)),
        x1: Math.max(...sg.map((f) => f.x + f.w)),
        fontSize,
        mathRatio: totalW > 0 ? mathW / totalW : 0,
        charMathRatio: chars.length > 0 ? mathChars / chars.length : 0,
        shortFragRatio: sg.length > 0 ? shortFrags / sg.length : 0,
        fragCount: sg.length,
        wordCount: countWords(text),
        eqNumbered: EQ_NUM_TAIL_RE.test(text),
        text,
        html: joined.html
      })
    }
  }
  return lines
}

/**
 * 列簇分析 + 双栏检测 + 阅读排序。
 * 1) 行按 x0 聚成文本列簇；平均行宽极窄的簇（如 IEEE 首页作者边栏）判为边栏，
 *    从正文流剔除、独立排在该页末尾。
 * 2) 剩余行做双栏判定：跨中线整行占比低且左右两侧都有足量行 → 左栏后右栏。
 */
/** 单栏页里的局部并排区域（Eksp 首页：左 Highlights / 右 Abstract）。
 *  按 x0 聚簇找「左右两簇、y 范围重叠、各 ≥3 行」的区域，区内先左后右；
 *  其余行保持 y 序。用聚簇而非逐行配对，容忍两栏行基线不对齐。 */
function orderLocalColumns(lines: Line[]): Line[] {
  // 基线带内按 x 排（band 由 orderLines 赋值；单独调用时退回按 y）；
  // 已剔除的行排在带内最后
  const topDown = (a: Line, b: Line): number =>
    (a.band ?? a.yTop) - (b.band ?? b.yTop) || Number(!!a.skip) - Number(!!b.skip) || a.x0 - b.x0
  // 悬挂列表的编号行 "(1)" 是行内标记，不是独立栏；参与聚簇会被误判成
  // 左栏并把列表项排到正文前面。参考文献的条目标记同理（"[8]" 单独成行、
  // Science China 的纯数字条目号）：整页文献时标记列与条目正文会被当成并排两栏，
  // 全部标记排在一起、条目文字另成一片
  const isMarker = (l: Line) =>
    /^\(\d{1,2}\)$/.test(l.text.trim()) ||
    /^\d{1,2}[.)]$/.test(l.text.trim()) ||
    /^\[\s*\d{1,3}\s*\]$/.test(l.text.trim()) ||
    /^\d{1,3}$/.test(l.text.trim())
  const detectable = lines.filter((l) => !isMarker(l))
  const byX = [...detectable].sort((a, b) => a.x0 - b.x0)
  const clusters: { lines: Line[]; x0max: number; x1max: number; minY: number; maxY: number }[] = []
  for (const l of byX) {
    const c = clusters[clusters.length - 1]
    if (!c || l.x0 - c.x0max > 12) {
      clusters.push({ lines: [l], x0max: l.x0, x1max: l.x1, minY: l.yTop, maxY: l.yTop })
    } else {
      c.lines.push(l)
      c.x0max = Math.max(c.x0max, l.x0)
      c.x1max = Math.max(c.x1max, l.x1)
      c.minY = Math.min(c.minY, l.yTop)
      c.maxY = Math.max(c.maxY, l.yTop)
    }
  }
  type Region = { cut: number; y0: number; y1: number; left: Line[]; right: Line[] }
  const regions: Region[] = []
  // 只把 ≥3 行的簇当作栏候选（中间常夹着 1 行的页码/公式编号簇）
  const major = clusters.filter((c) => c.lines.length >= 3)
  for (let i = 0; i < major.length - 1; i++) {
    const A = major[i]
    const B = major[i + 1]
    // 左簇可能同时包含通栏标题（x1 很大），用"结束于右簇之前"的行的
    // 最大 x1 来算栏间距（MDPI 左元数据 x1≈152、右正文 x0=166）
    const bX0 = B.lines[0].x0
    const leftEnds = A.lines.filter((l) => l.x1 <= bX0 + 2)
    if (leftEnds.length < 3) continue
    const leftMaxX1 = Math.max(...leftEnds.map((l) => l.x1))
    const gap = bX0 - leftMaxX1
    if (gap < 8 || gap > 120) continue
    const y0 = Math.max(A.minY, B.minY)
    const y1 = Math.min(A.maxY, B.maxY)
    if (y1 - y0 < 40) continue
    const cut = (leftMaxX1 + bX0) / 2
    const inY = (l: Line) => l.yTop >= y0 - 4 && l.yTop <= y1 + 4
    const left = detectable.filter((l) => inY(l) && l.x1 <= cut + 2).sort(topDown)
    const right = detectable.filter((l) => inY(l) && l.x0 >= cut - 2).sort(topDown)
    if (left.length < 3 || right.length < 3) continue
    // 区内不能有横跨切口的行：真并排的两块之间没有通栏行。单栏正文页里，短行（段末行、
    // 公式行、标题）与右缘的公式编号/行内公式碎片分居切口两侧只是巧合，两者在高度上
    // 恰好对齐（公式行对公式编号），是通栏正文行把两"块"穿起来的
    //（458a8897 附录页：整页短行被排到通栏行前面）
    // 只在左右两侧都有行的高度范围内数（区域上方的通栏标题、作者行不算）
    const sy0 = Math.max(Math.min(...left.map((l) => l.yTop)), Math.min(...right.map((l) => l.yTop))) - 4
    const sy1 = Math.min(Math.max(...left.map((l) => l.yTop)), Math.max(...right.map((l) => l.yTop))) + 4
    const straddle = detectable.filter((l) => !l.skip && l.yTop >= sy0 && l.yTop <= sy1 && l.x0 < cut - 2 && l.x1 > cut + 2)
    if ((globalThis as { __plOlc?: boolean }).__plOlc)
      console.log(
        `[olc] p${lines[0].page} bX0=${bX0.toFixed(0)} cut=${cut.toFixed(0)} y=${y0.toFixed(0)}..${y1.toFixed(0)} L=${left.length} R=${right.length} straddle=${straddle.length}: ${straddle.map((l) => JSON.stringify(l.text.slice(0, 14)) + '@' + l.x0.toFixed(0) + '-' + l.x1.toFixed(0)).join(' ')}`
      )
    if (straddle.length > Math.max(1, (left.length + right.length) * 0.15)) continue
    regions.push({ cut, y0, y1, left, right })
  }
  if (regions.length === 0) return lines
  // 去重：y 范围重叠的 region 只保留行数多的
  regions.sort((a, b) => b.left.length + b.right.length - (a.left.length + a.right.length))
  const kept: Region[] = []
  for (const r of regions) {
    if (kept.some((k) => !(r.y1 < k.y0 || r.y0 > k.y1))) continue
    kept.push(r)
  }
  kept.sort((a, b) => a.y0 - b.y0)
  const inRegion = (l: Line) => kept.find((r) => r.left.includes(l) || r.right.includes(l))
  const out: Line[] = []
  const emitted = new Set<Region>()
  for (const l of [...lines].sort(topDown)) {
    const r = inRegion(l)
    if (!r) {
      out.push(l)
      continue
    }
    if (emitted.has(r)) continue
    emitted.add(r)
    out.push(...r.left, ...r.right)
  }
  return out
}

export function orderLines(lines: Line[], pageWidth: number, pageHeight?: number): Line[] {
  // 同一视觉行的片段按 x 排，而不是纯按 y：同一行里字形高矮不同（括号、上下标、
  // 引文标注）会让片段的行顶差 1–2.5pt，纯按 y 排会把行尾的 "[4-5，22-24]。"
  // 排到整行正文之前，段落被从中间切开（中文论文的引文标注每段都中招）。
  // 先按 y 聚成基线带（相邻 ≤2.5pt 同带），带内按 x
  const byY = [...lines].sort((a, b) => a.yTop - b.yTop || a.x0 - b.x0)
  let band = Number.NaN
  for (const l of byY) {
    if (Number.isNaN(band) || l.yTop - band > 2.5) band = l.yTop
    l.band = band
  }
  const topDown = (a: Line, b: Line): number => a.yTop - b.yTop || a.x0 - b.x0
  // 带内按 x 排；已剔除的行（边栏行号）排在该带最后，保证下游 lines[i-1]
  // 这种"上一条行"的查找拿到的仍是可见行
  const inBand = (a: Line, b: Line): number =>
    (a.band ?? a.yTop) - (b.band ?? b.yTop) || Number(!!a.skip) - Number(!!b.skip) || a.x0 - b.x0
  const body = [...lines].sort(inBand)
  if (body.length < 6) return body

  // 行 x0 聚类成列簇（相邻 x0 差距过大则断开）
  const byX0 = [...body].sort((a, b) => a.x0 - b.x0)
  const clusters: { lines: Line[]; x0max: number }[] = []
  for (const l of byX0) {
    const last = clusters[clusters.length - 1]
    if (!last || l.x0 - last.x0max > 30) clusters.push({ lines: [l], x0max: l.x0 })
    else {
      last.lines.push(l)
      last.x0max = Math.max(last.x0max, l.x0)
    }
  }

  // 边栏簇：平均行宽 < 15% 页宽（正文行通常 > 20%）；图片行不参与边栏判定
  const avgW = (ls: Line[]) => ls.reduce((n, l) => n + (l.x1 - l.x0), 0) / ls.length
  // 边栏必须贴页面左/右边缘。图表内部的坐标轴数字（"1.000"、"0.000"…）
  // 也是窄行，但位于版心内部；若判成边栏会被整组移到页尾，再被跨页段落
  // 合并吸进正文（曾出现 "…is crucial 0.000 and challenging…"）。
  const atMargin = (ls: Line[]) =>
    ls.every((l) => l.x1 < pageWidth * 0.22 || l.x0 > pageWidth * 0.78)
  // 公式碎片（分式/上下标）也是窄行，曾被当成边栏整组排到页尾
  // （MDPI 第 6 页三条公式全部掉到正文之后）——数学行不参与边栏判定
  const isSidebar = (ls: Line[]) =>
    avgW(ls) < pageWidth * 0.15 && ls.length >= 3 && atMargin(ls) && ls.every((l) => !isMathishLine(l))

  const main: Line[] = []
  const sidebar: Line[] = []
  for (const c of clusters) (isSidebar(c.lines) ? sidebar : main).push(...c.lines)
  const mainSorted = main.sort(inBand)

  const mid = pageWidth / 2
  const gutter = pageWidth * 0.02
  const isSpanning = (l: Line): boolean => l.x0 < mid - gutter && l.x1 > mid + gutter
  // 跨栏居中的窄公式行（display equation）：不是双栏证据，
  // 参与统计会让跨栏公式多的页面误回退单栏（第 2 页交错根因）
  const isNarrowFormula = (l: Line): boolean => {
    const w = l.x1 - l.x0
    // 只认数学占比信号：fragCount 在 MuPDF 管线里是词数，正文行也会 ≥5，
    // 曾把整段通栏摘要误判成「居中的窄公式行」（首页区域随后全丢）
    return w < pageWidth * 0.6 && (l.mathRatio >= 0.3 || l.charMathRatio >= 0.1)
  }
  // 混合版式（Elsevier 首页典型）：顶部标题/摘要通栏、下方正文双栏。
  // 直接按「通栏行占比 ≥25% ⇒ 单栏」会把整页退化成 y 序，正文两栏交错
  // （实测 "1. Introduction" 后接右栏首行，左栏正文被排到后面）。
  // 先找最早的「双栏证据」行带（同一 y 同时有左栏行和右栏行），cut 之上
  // 按通栏处理，cut 之下才做双栏判定。
  let cut = Number.POSITIVE_INFINITY
  for (const l of mainSorted) {
    const band = mainSorted.filter((m) => Math.abs(m.yTop - l.yTop) <= 3)
    const hasL = band.some((m) => m.x1 <= mid + gutter && !isSpanning(m))
    const hasR = band.some((m) => m.x0 >= mid - gutter && !isSpanning(m))
    if (hasL && hasR) {
      // 证据带里左右两行的行顶可差 1–3pt：cut 取带内最靠上的行顶，否则略高一点的
      // 那条栏行（IEEE 首页右栏首行比左栏摘要高 0.8pt）会被当成"带之上"的通栏行，
      // 排到左栏摘要前面，右栏首段被拆掉第一行
      cut = Math.min(...band.map((m) => m.yTop))
      break
    }
  }
  const headMain = cut < Number.POSITIVE_INFINITY ? mainSorted.filter((l) => l.yTop < cut) : []
  const bodyMain = cut < Number.POSITIVE_INFINITY ? mainSorted.filter((l) => l.yTop >= cut) : mainSorted
  const headWide = headMain.filter((l) => l.x1 > mid + gutter)
  // 混合版式只用于首页：标题/作者/摘要通栏 + 下方正文双栏。
  // 其余页沿用原逻辑，避免把「通栏图 + 双栏」页误当混合版式。
  const useMix =
    cut < Number.POSITIVE_INFINITY && headWide.length > 0 && headMain[0]?.page === 1

  const realSpanning = bodyMain.filter((l) => isSpanning(l) && !isNarrowFormula(l))
  const midFormulas = bodyMain.filter((l) => isSpanning(l) && isNarrowFormula(l))

  // 跨栏行（标题/作者/通栏图表）不能进 left/right——此前它们会被双栏判定直接丢弃
  // 分类必须互斥完备：右栏短行（x0≥mid 但 x1≤mid+gutter，如公式编号）
  // 曾同时不满足两个判据掉出集合，令 left+right<80% 误回退单栏
  const rest = bodyMain.filter((l) => !isSpanning(l))
  const left = rest.filter((l) => l.x1 <= mid)
  const right = rest.filter((l) => l.x1 > mid)
  // 栏判定只数正文行（≥6 词、有足够宽度）。图内标签/坐标刻度也是短行，
  // 只看行数会把"单栏正文 + 一张左右都有标签的图"误判成双栏（MDPI 第 12 页
  // Figure 7）；反过来，双栏页顶部/底部的通栏图注是跨栏正文行，不能用
  // "通栏正文行 ≥2 ⇒ 单栏"去判，否则整页按 y 序把两栏逐行交错
  // （CVPR 版式每页都有通栏图，实测 AnomalyAgent 第 2–9 页全乱）
  // 词数口径对所有行一致：按空格分词、不计汉字。Line.wordCount 对未合并的行就是这么数的，
  // 对合并过的行却用 countWords（汉字也计词）——中文双栏页里只要有一行被合并过，它就成了
  // 全页唯一的"正文行"，"两栏里的正文行"判据随之翻转，整页退回单栏、两栏逐行交错
  //（0e013cf8 第 3 页）
  const latinWords = (l: Line): number =>
    l.text
      .split(/\s+/)
      .filter((t) => t && !/[\u3400-\u4dbf\u4e00-\u9fff]/.test(t)).length
  const prose = (l: Line): boolean => latinWords(l) >= 6 && l.x1 - l.x0 >= pageWidth * 0.22
  const leftP = left.filter(prose).length
  const rightP = right.filter(prose).length
  const spanP = realSpanning.filter(prose).length
  const colP = leftP + rightP
  // 中文版面的正文行按空格分词没有"词"，prose 数不到它们：双语图注的英文行
  // （"Fig．7 Bearing fault simulation test bench"）一旦落进某一栏，就成了全页唯一的
  // "正文行"，判据以为只有那一栏有正文，整页退回单栏、两栏逐行交错（0e013cf8 第 8 页）。
  // 汉字够多的宽行也算正文，但只用来放行"两侧都得有正文行"，不参与 colP 与 spanP 的比较
  const cjkProse = (l: Line): boolean =>
    (l.text.match(/[\u3400-\u4dbf\u4e00-\u9fff]/g) ?? []).length >= 12 && l.x1 - l.x0 >= pageWidth * 0.22
  const leftC = left.filter(cjkProse).length
  const rightC = right.filter(cjkProse).length
  const bothSidesProse =
    colP === 0 ||
    (leftP >= 2 && rightP >= 2) ||
    (leftP >= 1 && rightP >= 1 && colP >= 4) ||
    (leftC >= 2 && rightC >= 2 && colP <= 4)
  const twoColumn =
    (left.length >= 3 &&
      right.length >= 3 &&
      // 两栏里的正文行不能少于通栏正文行
      colP >= spanP &&
      // 有正文行时两侧都得有正文行；整页一行正文都没有（纯图表/短行）时
      // 退回按行数判
      bothSidesProse) ||
    // 版面被通栏表格占满、页底只剩几行分栏排的正文（Elsevier："Data availability"
    // 与 "References" 同 y 各占一栏，左 2 行右 4 行）：行数不够上面的阈值，但两侧
    // 各有正文行、没有通栏正文，仍是双栏。首页另有混合版式逻辑，不在此列
    (lines[0].page > 1 &&
      cut < Number.POSITIVE_INFINITY &&
      spanP === 0 &&
      leftP >= 1 &&
      rightP >= 1)
  const dbgOrder = (globalThis as { __plOrderPage?: number }).__plOrderPage === lines[0]?.page
  if (twoColumn) {
    if (!useMix) {
      // 首页之外的双栏页按「横向条带」排序：通栏元素（图/表/图注/宽公式）
      // 是条带分隔线，夹在上下两段双栏正文之间；旧逻辑把全部通栏行提到
      // 页首，页中/页底的通栏图表会跑到它上方那段正文的前面
      const out: Line[] = []
      let bandL: Line[] = []
      let bandR: Line[] = []
      const flushBand = (): void => {
        out.push(...bandL.sort(inBand), ...bandR.sort(inBand))
        bandL = []
        bandR = []
      }
      // "第一处双栏证据之上"按 y 直接输出，只适用于真正的单栏页首（通栏标题/摘要，
      // 两边不同时出现）。两栏的行网格错开几 pt 时证据带会落到页面很下方，上方
      // 其实是正常的双栏正文——按 y 直接输出会把两栏逐行交错（MDPI 第 8 页）
      if (cut < Number.POSITIVE_INFINITY) {
        const head = mainSorted.filter((l) => !isSpanning(l) && l.yTop < cut - 3)
        if (head.some((l) => l.x1 <= mid) && head.some((l) => l.x1 > mid)) cut = Number.NEGATIVE_INFINITY
      }
      for (const l of mainSorted) {
        if (isSpanning(l)) {
          flushBand()
          out.push(l)
        } else if (cut < Number.POSITIVE_INFINITY && cut >= 0 && l.yTop < cut - 3) {
          // 第一处双栏证据之上（留出 ±3pt 的基线容差：证据带里的左右两行 y 可差 1pt，
          // 否则其中一行会被当成"带之上"直接输出，右栏的 References 标题排到了
          // 左栏正文前面）：页首的栏宽标题/左栏起始行，按 y 直接输出
          flushBand()
          out.push(l)
        } else (l.x1 <= mid ? bandL : bandR).push(l)
      }
      flushBand()
      if (dbgOrder)
        console.log(
          `[order-dbg] p${lines[0]?.page} 条带排序 cut=${cut.toFixed(1)} left=${left.length} right=${right.length} leftP=${leftP} rightP=${rightP} spanP=${spanP} realSpanning=${realSpanning.length} midFormulas=${midFormulas.length}`
        )
      return [...out, ...sidebar.sort(inBand)]
    }
    // 首页（混合版式）：顶部通栏 + 下方双栏
    // 窄公式行按几何中心归入所在栏
    for (const l of midFormulas) {
      ;((l.x0 + l.x1) / 2 < mid + gutter ? left : right).push(l)
    }
    // 首页页脚（通讯邮箱/doi/版权/收稿日期）在左栏 x 位置、但位于两栏正文
    // 之下：按 y 单独摘出放到双栏之后，否则会被读成左栏正文末尾
    const footCut = pageHeight ? pageHeight * 0.82 : Number.POSITIVE_INFINITY
    // 只把左栏底部的页脚行摘出：右栏正文可能一直排到页面底部
    // （MSF 首页右栏引言到 y=718，之前的全局 y 阈值把引言尾巴拆成页脚，
    // 和左栏作者简介按 y 交错）
    // 页脚都是小字：左栏正文排到 y=659（> 0.82 页高）的最后一行是正文字号，
    // 不能只按 y 摘出——它被排到右栏之后，段落被拆成两块，还和页脚行并在一起
    // （JPC 首页 "…tasks. Chang" + "xuyuan@…" 拼成一段）
    const fsHist = new Map<number, number>()
    for (const l of mainSorted) {
      if (l.wordCount < 6 || l.x1 - l.x0 < pageWidth * 0.22) continue
      const k = Math.round(l.fontSize * 2) / 2
      fsHist.set(k, (fsHist.get(k) ?? 0) + 1)
    }
    let bodyFs = 0
    let bodyN = 0
    for (const [k, n] of fsHist)
      if (n > bodyN) {
        bodyFs = k
        bodyN = n
      }
    const isFoot = (l: Line) =>
      l.yTop > footCut && l.x1 <= mid + gutter && (!bodyFs || l.fontSize < bodyFs - 0.3)
    // 页底的通栏出版信息/水印（IEEE 预印本 "1558-0016 © 2025 IEEE. All rights reserved…"、
    // "Personal use is permitted…"）在两栏正文之下，也要排到两栏之后——原先随通栏行
    // 排在两栏之前，夹进了左栏摘要的开头
    const spanFoot = realSpanning.filter((l) => l.yTop > footCut)
    const spanBody = realSpanning.filter((l) => l.yTop <= footCut)
    return [
      ...headWide.sort(inBand),
      ...orderLocalColumns(headMain.filter((l) => l.x1 <= mid + gutter).sort(inBand)),
      ...spanBody.sort(inBand),
      ...left.filter((l) => !isFoot(l)).sort(inBand),
      ...right.filter((l) => !isFoot(l)).sort(inBand),
      ...[...left, ...right].filter(isFoot).sort(inBand),
      ...spanFoot.sort(inBand),
      ...sidebar.sort(topDown)
    ]
  }
  if (dbgOrder)
    console.log(
      `[order-dbg] p${lines[0]?.page} twoColumn=${twoColumn} cut=${cut} left=${left.length} right=${right.length} leftP=${leftP} rightP=${rightP} spanP=${spanP} colP=${colP} realSpanning=${realSpanning.length} midFormulas=${midFormulas.length} sidebar=${sidebar.length}`
    )
  return [...orderLocalColumns(mainSorted), ...sidebar.sort(topDown)]
}

function levelFor(size: number, bodySize: number): number {
  const ratio = size / bodySize
  if (ratio >= 1.7) return 1
  if (ratio >= 1.35) return 2
  return 3
}

/** 重复出现的页眉/页脚行：出现在多数页的页顶/页底短行 */
export function dropRunningHeads(perPage: { lines: Line[]; height: number }[]): Line[][] {
  const pageCount = perPage.length
  if (pageCount < 3) return perPage.map((p) => p.lines)

  const headCount = new Map<string, number>()
  // 页眉里的页码/文章号逐页不同（Science China "June 2025, Vol. 68, Iss. 6, 160103:3"、
  // "160103:4 J. Wang et al."）：数字归一成 "#" 后再计数
  const normKey = (t: string): string => t.replace(/\d+/g, '#')
  const normCount = new Map<string, number>()
  for (const { lines, height } of perPage) {
    // 页眉区取上 7.5%：中文期刊的页眉（"11期 / 谢刚等：… / 2273"，奇偶页文字不同）贴着 7% 这条线，
    // 富文本行顶差 1–2pt 就落在外面，页眉被留成正文
    const edge = [...lines]
      .filter((l) => l.yTop < height * 0.075 || l.yTop > height * 0.93)
      .map((l) => l.text.trim())
    for (const t of new Set(edge)) headCount.set(t, (headCount.get(t) ?? 0) + 1)
    for (const k of new Set(edge.map(normKey))) normCount.set(k, (normCount.get(k) ?? 0) + 1)
  }
  const need = Math.max(3, Math.ceil(pageCount * 0.35))
  const repeated = new Set(
    [...headCount.entries()]
      .filter(([, c]) => c >= need)
      .map(([t]) => t)
  )
  // 归一键至少 8 个字符、且带字母或汉字（纯数字/刻度归一后都是 "#"，不算页眉）
  const repeatedNorm = new Set(
    [...normCount.entries()]
      .filter(([k, c]) => c >= need && k.length >= 8 && /[A-Za-z\u4e00-\u9fff]{3}/.test(k))
      .map(([k]) => k)
  )

  // 页码只在页边（上 7% / 下 85%）才删：ICLR 的章节号 "1" 单独成行时
  // 位于页面中部，曾被当页码删掉，标题只剩 "INTRODUCTION"
  //
  // 页边的独立数字若紧挨着同一行上的文字行（右侧不到 1.6 字高、基线相差不到 0.6 字高），
  // 是上标记号而不是页码：Springer 首页底部的带号单位（"5" + "Institute for Convergence …"）、
  // 页脚脚注的序号。以前一律按页码删掉，单位/脚注丢了编号，下一行还被并进上一条
  const pageEdge = (l: Line, height: number): boolean => l.yTop < height * 0.07 || l.yTop > height * 0.85
  const isMarker = (n: Line, lines: Line[]): boolean =>
    lines.some((o) => {
      if (o === n || o.base === undefined || n.base === undefined || PAGE_NUMBER_RE.test(o.text.trim())) return false
      const fs = Math.max(o.fontSize, n.fontSize)
      return (
        o.x0 >= n.x1 - 1 &&
        o.x0 - n.x1 <= fs * 1.6 &&
        Math.abs(o.yTop - n.yTop) <= fs &&
        Math.abs(o.base - n.base) <= fs * 0.6
      )
    })
  return perPage.map(({ lines, height }) =>
    lines.filter(
      (l) =>
        !repeated.has(l.text.trim()) &&
        !(
          repeatedNorm.has(normKey(l.text.trim())) &&
          (l.yTop < height * 0.075 || l.yTop > height * 0.93)
        ) &&
        !(PAGE_NUMBER_RE.test(l.text) && pageEdge(l, height) && !isMarker(l, lines))
    )
  )
}

/** 行是公式吗：字体占比 / 符号密度 / 公式编号 / 逐符号碎片结构，任一强信号即判定 */
/** 数学函数/记号名（不算"英文散文词"） */
const MATH_WORD_RE =
  /^(sigma|tanh|exp|max|min|log|arg|sample|softmax|sigmoid|relu|concat|softplus|where|and|then|follows|respectively|diag|det|vec|var|cov|conv|norm|clamp|linear|silu|gelu|elu|layernorm|batchnorm)$/i

/** 以散文连接词/介词起头的行（"and ˆYt−1 …"、"where x = 0 …"）：种子排除用，见 clusterFormulas */
const PROSE_START_RE =
  /^(and|or|where|with|for|from|the|is|are|to|in|by|as|that|this|which|while|when|such|then|it|we|its)(?![A-Za-z])/i
/** 解释公式的句子里才有的虚词/动词（"… , the TA and TV are …"、"where … denote"） */
const PROSE_STOP_RE =
  /\b(?:the|of|to|with|that|which|this|these|those|are|from|into|using|used|based|have|has|had|been|was|were|denote|denotes|denoted|defined|given|where)\b/gi

function isFormulaLine(l: Line): boolean {
  if (l.text.replace(/\s/g, '').length < 1) return false
  const t = mathTextOf(l).trim()
  // 含 ≥4 个汉字的行是中文正文/表格行（公式里的汉字下标最多一两个）：
  // "沿部件维度拼接，得到矩阵 Z∈ℝ…，其中M=4。" 有等号但没有英文散文词
  if (cjkCount(t) >= 4) return false
  // 强信号 1：行尾公式编号 (N) 且散文词≤1 —— display 公式的特征
  // 无元音的 4+ 字母 token 是带下标的数学变量（"Wzst"/"Uzht"），不是散文词
  const proseWords = (t.match(/[A-Za-z]{4,}/g) ?? []).filter(
    (w) => !MATH_WORD_RE.test(w) && /[aeiouAEIOU]/.test(w)
  )
  const hasEqNum = EQ_NUM_TAIL_RE.test(t)
  if (hasEqNum && proseWords.length <= 1) return true
  // 带 2 个以上虚词的是行内夹了公式的句子（"denoted as Vi = vi;1; …, the TA and TV
  // are …"）：整句裁成图就丢了一段正文
  if ((t.match(PROSE_STOP_RE) ?? []).length >= 2) return false
  // 强信号 2：含等号、短行、几乎无散文词、不以连接词起头 —— 纯表达式行
  const eqCount = (t.match(/=/g) ?? []).length
  if (eqCount >= 1 && t.length <= 90 && proseWords.length <= 1 && !PROSE_START_RE.test(t)) return true
  // 算法伪代码的输入/变量声明（如 "Budget, θ, θ−, ER memory"）：
  // 含 2 个以上长英文单词 → 是名词列表不是公式
  const longWords = l.text.match(/[A-Za-z]{4,}/g) ?? []
  if (longWords.length >= 2) return false
  // 句子片段不是公式：以句号结尾、无关系符、无编号的短行
  // （"t −1." 是正文续行，含 − 号也能让 charMathRatio 爆掉）
  if (/\.$/.test(t) && eqCount === 0 && !hasEqNum) return false
  if (l.mathRatio >= 0.5) return true
  if (l.charMathRatio >= 0.25) return true
  if (l.eqNumbered && l.charMathRatio >= 0.02) return true
  return l.charMathRatio >= 0.08 && l.shortFragRatio >= 0.65 && l.fragCount >= 6
}

/** 多行公式的续行：以运算符/括号起头、带函数名，没有等号和编号——
 *  "+ I[format(ŷ)] − λT max(0,T −Tmax),"。isFormulaLine 因含 "format" "max"
 *  两个长词判为正文，随后被"前段无句号 + 后段小写开头"的续段规则并进 "where …" 段。
 *  去掉函数名后没有任何散文词即是公式续行 */
export function isFormulaContinuationText(t: string): boolean {
  const s = t.trim()
  if (s.length < 6 || s.length > 80) return false
  if (!/^[+\-−±=·×(\[\u2212\u2264\u2265]/.test(s)) return false
  const noFn = s.replace(/\b[A-Za-z]{1,}\s*\(/g, '(')
  const proseWords = (noFn.match(/[A-Za-z]{3,}/g) ?? []).filter(
    (w) => !MATH_WORD_RE.test(w) && /[aeiouAEIOU]/.test(w)
  )
  return proseWords.length === 0
}

/** 紧贴公式下缘、横向重叠的单行"公式续行"段落并回公式块（裁图与文本都完整） */
function absorbFormulaContinuation(blocks: ReflowBlock[], bodySize: number): void {
  for (let i = blocks.length - 2; i >= 0; i--) {
    const f = blocks[i]
    if (f.kind !== 'formula' || !f.rect) continue
    let j = i + 1
    while (j < blocks.length) {
      const n = blocks[j]
      if (n.kind !== 'paragraph' || n.role || n.page !== f.page) break
      if (n.top === undefined || n.left === undefined) break
      const fs = Math.max(n.firstFontSize ?? bodySize, 6)
      const bottom = n.bottom ?? n.top + fs
      // 只收单行块：多行块是正文段
      if (bottom - n.top > fs * 1.9) break
      if (n.top < f.rect.y1 - bodySize * 0.9 || n.top > f.rect.y1 + bodySize * 1.8) break
      const nx1 = n.right ?? n.left
      if (nx1 < f.rect.x0 + 2 || n.left > f.rect.x1 - 2) break
      if (!isFormulaContinuationText(n.text)) break
      f.text = `${f.text} ${n.text}`.replace(/\s+/g, ' ')
      if (n.html) f.html = `${f.html ?? ''} ${n.html}`
      f.rect = {
        x0: Math.min(f.rect.x0, n.left),
        x1: Math.max(f.rect.x1, nx1),
        y0: f.rect.y0,
        y1: Math.max(f.rect.y1, bottom + Math.max(4, fs * 0.5))
      }
      blocks.splice(j, 1)
    }
  }
}

/** 文本模式章节标题：罗马数字/字母编号（"I. INTRODUCTION"、"A. Pseudo-Label"），
 *  IEEE/Elsevier 小写大写章节标题字号与正文相同，字号启发式抓不到 */
// Springer 用 "1 Introduction"（数字后无点）；Elsevier/IEEE 用 "1." / "I."；
// 中文论文：数字后不带空格（"1.2.3系统级多部件…"）、"第2章数据扩散…"、中文数字顿号（"二、评价指标…"）、
// 中文期刊的全角点编号（"2．1深度置信网络"，判之前先归一成半角）、学位论文的四级编号（"（1）任务边界"）
const SECTION_HEADING_RE =
  /^(?:\d{1,2}(?:\.\d{1,2})*\s+[A-Z][A-Za-z]{2,}|[A-Z]\.\d{1,2}(?:\.\d{1,2})*\.?\s+\S+|(?:[IVXLC]{1,5}|[A-Z]|\d{1,2}(?:\.\d{1,2})*)\.\s+\S+|\([A-Z]\)\s+[A-Z][A-Za-z]|\(\d{1,2}\)\.\s+[A-Z][A-Za-z]|\(\d{1,2}\)\s*[\u4e00-\u9fff]{2,}|\d{1,2}(?:\.\d{1,2})+\.?\s*[\u4e00-\u9fff]|\d{1,2}\s+[\u4e00-\u9fff]{2,}|第[一二三四五六七八九十百零\d]+[章节]\s*[\u4e00-\u9fffA-Za-z]|[一二三四五六七八九十]+、\s*[\u4e00-\u9fff])/
/** 编号里的全角符号（"2．1…" 的全角点、"（1）" 的全角括号）归一成半角，标题判定与层级都按归一后的文本 */
const normalizeHeadingNum = (t: string): string => t.replace(/．/g, '.').replace(/（(\d{1,2})）/g, '($1)')
function isSectionHeadingText(t: string): boolean {
  const s = normalizeHeadingNum(t.trim())
  if (s.length > 80) return false
  if (!SECTION_HEADING_RE.test(s)) return false
  const words = s.split(/\s+/)
  if (words.length > 12) return false
  // 目录行带点线（"5.4.1 CMAPSS 数据集 …………… 45"），不是标题
  if (/\.{5,}|…{2,}/.test(s)) return false
  // IEEE 的小节 "(A) Spectral Convolution" 与贡献列表 "(A) We propose …" 同形：
  // 小节标题是短名词短语，列表项是成句
  if (/^\([A-Z]\)\s/.test(s) && (words.length > 8 || /[.,;:!?]$/.test(s))) return false
  // 数字编号后没有点号的形态（"3.1 Problem definition"）与正文行同形：
  // 正文行以小数/版本号起头时（"3.1 Flash Image Preview, resulting in 2772 …"）
  // 带逗号/分号，标题不会
  if (/^\d{1,2}(?:\.\d{1,2})+\s/.test(s) && !/^\d{1,2}(?:\.\d{1,2})+\.\s/.test(s) && /[,;]/.test(s))
    return false
  // 中文标题内部不会有句号/逗号/分号（正文行 "2.5倍以上时，…" 会有）
  if (/[\u4e00-\u9fff]/.test(s) && /[。，；]/.test(s)) return false
  // 中文学位论文的四级标题 "（1）任务边界" 与正文里的编号列举 "（1）对数据集进行划分…" 同形：
  // 标题很短，列举项更长
  if (/^\(\d{1,2}\)\s*[\u4e00-\u9fff]/.test(s)) return (s.match(/[\u4e00-\u9fff]/g) ?? []).length <= 14
  // 数字编号（"2.1."）也必须放行；旧正则只匹配字母开头，数字章节标题
  // 会被并进上一段（MDPI "2.1. Convolutional Layer"）
  return /^(?:[A-Z]|\d|第|[一二三四五六七八九十])/.test(s)
}

/** 附录字母编号不带点（ICLR "B EXPERIMENTAL DETAILS"、"A MORE RELATED WORK"、NeurIPS
 *  "B Further Experiments"）：单字母 + 空格 + 标题词（全大写或词首大写，只允许虚词小写）。
 *  与句首的 "A CNN-based approach to…" 同形，所以后面每个词都必须是标题词 */
function isLetterHeadingText(t: string): boolean {
  const m = /^([A-Z])\s+(\S.*)$/.exec(t.trim())
  if (!m) return false
  const words = m[2].split(/\s+/)
  if (words.length < 2 || words.length > 8) return false
  if (/[,.;:?!()]/.test(m[2])) return false
  const STOP = /^(?:and|or|of|for|the|in|on|to|with|a|an|by|via|vs\.?|at|from|its?|their)$/i
  return words.every((w) => /^[A-Z0-9]/.test(w) || STOP.test(w))
}

function isSectionHeadingLine(l: Line): boolean {
  return isSectionHeadingText(l.text)
}

/** 标题层级：编号的深度就是层级（"3" → 1，"3.1" → 2，"3.1.2" → 3；IEEE 的
 *  "II." → 1、"B." → 2；中文 "第2章…" → 1、"2.3…" → 2、"一、" → 1）。此前带编号的
 *  标题一律 h3，整篇论文的层级被抹平。没有编号的按字号定；与正文同字号的
 *  无编号标题里，Abstract / References / Acknowledgments 这类章节级标题给 h2 */
function headingLevelFor(text: string, fontSize: number, bodySize: number): number {
  const t = normalizeHeadingNum(text.trim())
  const num = /^(\d{1,2})((?:\.\d{1,2})+)(?:\.)?(?:\s|[\u4e00-\u9fff])/.exec(t)
  if (num) return Math.min(4, 1 + num[2].split('.').length - 1)
  if (/^\d{1,2}\.?\s+[A-Z\u4e00-\u9fff]/.test(t)) return 1
  if (/^第[一二三四五六七八九十百零\d]+章/.test(t) || /^[一二三四五六七八九十]+、/.test(t)) return 1
  if (/^第[一二三四五六七八九十百零\d]+[节部分]/.test(t)) return 2
  if (/^[IVXLC]{1,5}\.\s/.test(t)) return 1
  // 附录字母编号不带点（"B EXPERIMENTAL DETAILS"）
  if (/^[A-Z]\s+[A-Z0-9]/.test(t)) return 1
  // 附录小节 "A.2. Title" / "A.2.1. Title"：比附录字母号深一级
  const app = /^([A-Z])((?:\.\d{1,2})+)\.?\s/.exec(t)
  if (app) return Math.min(4, 1 + app[2].split('.').length - 1 + 1)
  if (/^[A-Z]\.\s/.test(t)) return 2
  if (/^\([A-Z]\)\s/.test(t) || /^\(\d{1,2}\)\.\s/.test(t)) return 3
  // 中文学位论文的四级标题 "（1）任务边界"
  if (/^\(\d{1,2}\)\s*[\u4e00-\u9fff]/.test(t)) return 4
  // 版面固定栏目名：致谢/数据可用性/附录等在正文各章之后，按二级排；中文论文的 引言/参考文献 是顶级
  if (STRUCTURAL_HEADING_RE.test(t)) return /[\u4e00-\u9fff]/.test(t) ? 1 : 2
  const ratio = fontSize / bodySize
  if (ratio >= 1.7) return 1
  if (ratio >= 1.35) return 2
  if (
    /^(?:abstract|references?|acknowledge?ments?|appendix|appendices|keywords|index terms|highlights|conclusions?|discussion|introduction|related work|summary|supplementary)(?![A-Za-z])/i.test(
      t
    )
  )
    return 2
  return levelFor(fontSize, bodySize)
}

/** 全文行间隙统计：返回最常见行间隙（近似排版行距） */
export function estimateLeading(lines: Line[], bodySize: number): number {
  const buckets = new Map<number, number>()
  for (let i = 1; i < lines.length; i++) {
    const prev = lines[i - 1]
    const l = lines[i]
    if (!prev.fontSize || !l.fontSize) continue
    if (prev.page !== l.page) continue
    // 仅统计同栏（x0 接近）的连续行，排除跨栏跳变
    if (Math.abs(l.x0 - prev.x0) > bodySize * 1.2) continue
    const gap = l.yTop - prev.yTop - prev.fontSize
    if (gap <= 0 || gap > bodySize * 2) continue
    const key = Math.round(gap / (bodySize * 0.08))
    buckets.set(key, (buckets.get(key) ?? 0) + 1)
  }
  let bestKey = -1
  let bestCount = 0
  for (const [k, c] of buckets) {
    if (c > bestCount) {
      bestCount = c
      bestKey = k
    }
  }
  if (bestKey < 0) return bodySize * 0.2 // 兜底：常见默认行距
  return bestKey * bodySize * 0.08 + bodySize * 0.04
}

const LIST_ITEM_RE = /^\(?(?:[0-9]{1,2}|[a-zA-Z]|[ivx]{1,4})[).]\s+\S/
/** 项目符号起头的行（• ● ◦ ▪ ■ ◆ ○ ‣ ∙ 以及作符号用的 – / -）：
 *  每一项是独立的列表项，Scholaread 也逐项成段（此前整列并成一段） */
const BULLET_ITEM_RE = /^[•●◦▪■◆○‣∙–-]\s+\S/

/** 数学记号行判据（行合并与公式聚类共用） */
export const isMathishLine = (l: Line): boolean =>
  l.eqNumbered ||
  /[=\u2295\u2218\u2207\u2190\u2192]/.test(l.text) ||
  l.charMathRatio >= 0.1 ||
  l.shortFragRatio >= 0.5

/** 高括号/伸展定界符独占的行（"(" "]" "|"，字形偏高/偏低，基线偏离正文行半个字高以上） */
const BRACE_CHARS = '()[]{}|‖¦'
const BRACE_ONLY_RE = /^[()\[\]{}|‖¦]+$/
const isBraceOnly = (l: Line): boolean => l.text.trim().length <= 3 && BRACE_ONLY_RE.test(l.text.trim())
/** 定界符 + 贴在它上的上下标（带极限的 "{" + 上标 n、"}" + 下标 t=1）：除定界符外只剩小字号字符 */
const isDelimiterPiece = (l: Line): boolean => {
  if (isBraceOnly(l)) return true
  if (!l.chars) return false
  let braces = 0
  for (const c of l.chars) {
    if (c.c === ' ') continue
    if (BRACE_CHARS.includes(c.c)) braces++
    else if (!(c.size > 0 && c.size < l.fontSize * 0.85)) return false
  }
  return braces > 0
}
/** 定界符行里定界符字形自身的横向范围（贴着的上下标伸出去的部分不算） */
const braceSpan = (l: Line): { x0: number; x1: number } => {
  if (!l.chars) return { x0: l.x0, x1: l.x1 }
  const xs: number[] = []
  for (const c of l.chars) if (BRACE_CHARS.includes(c.c)) xs.push(c.x, c.x + (c.adv || 0))
  return xs.length ? { x0: Math.min(...xs), x1: Math.max(...xs) } : { x0: l.x0, x1: l.x1 }
}

/** 把同一视觉行的几条片段并成一条（写回 pieces[0]，其余标记 skip）。
 *  有逐字符数据时按片段的横向位置重建文本与行内格式：上下标碎片直接贴靠它的基底
 *  （"C" + 下标 "ca" → "C<sub>ca</sub>"），片段间有没有空格看原始文本首尾的空白，
 *  否则紧邻的括号、逗号与间隔不到 0.2 字高的片段之间不加空格。
 *  没有逐字符数据时退回"用空格拼接、丢掉行内格式"的旧做法 */
function joinPieces(pieces: Line[]): void {
  const head = pieces[0]
  if (pieces.every((f) => f.chars)) {
    const ps = [...pieces]
    // 上下标上下叠放（横向大半重叠）时先下标后上标；其余按左边界
    ps.sort((a, b) => {
      const overlap = Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0)
      if (overlap > Math.min(a.x1 - a.x0, b.x1 - b.x0) * 0.6) return (b.base ?? 0) - (a.base ?? 0)
      return a.x0 - b.x0
    })
    const all: CharInfo[] = []
    for (let k = 0; k < ps.length; k++) {
      const f = ps[k]
      if (k > 0) {
        const prev = ps[k - 1]
        const pc = prev.chars!
        const fc = f.chars!
        const fs = Math.max(prev.fontSize, f.fontSize, 6)
        // 上一个字形步进之后的空隙：正文词间空格约 0.25–0.3 字高，括号自带左右余白
        const gapC = fc[0].x - (pc[pc.length - 1].x + (pc[pc.length - 1].adv || 0))
        const braceA = isBraceOnly(prev)
        const braceB = isBraceOnly(f)
        let space: boolean
        if (f.spBefore || prev.spAfter) space = true
        else if (braceB) space = /^[([{|]/.test(f.text.trim()) ? gapC > fs * 0.15 : false
        // 高括号的步进自带左右余白：闭括号后接字母（")together"）按词间补空格
        else if (braceA)
          space = /^[)\]}|]/.test(prev.text.trim())
            ? gapC > fs * 0.15 || /^[A-Za-z]/.test(fc[0].c)
            : false
        else if (fc[0].size < fs * 0.8) space = false
        else space = gapC > fs * 0.15 && !/^[)\]},.;:]/.test(fc[0].c)
        if (space)
          all.push({ c: ' ', x: (pc[pc.length - 1].x + fc[0].x) / 2, base: 0, size: 0, adv: 0, qh: 0, font: '', bold: false, italic: false })
      }
      all.push(...f.chars!)
    }
    const g = mainMetrics(all)
    if (g) {
      head.text = all
        .map((c) => c.c)
        .join('')
        .replace(/\s+/g, ' ')
        .trim()
      head.rich = richFromChars(all, g.base, g.size)
      head.html = head.text.replace(
        /[&<>"]/g,
        (c: string) => (({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' } as Record<string, string>)[c])
      )
      head.fontSize = g.size
      head.base = g.base
      head.yTop = g.base - g.size * 0.8
      const richBold = /<b>[\s\S]*?<\/b>/.test(head.rich)
      head.bold = richBold
        ? head.rich.replace(/<b>[\s\S]*?<\/b>/g, '').replace(/<[^>]+>/g, '').trim().length === 0
        : pieces.every((f) => f.bold)
      head.leadBold = richBold && !head.bold && /^\s*<b>/.test(head.rich)
      head.x0 = Math.min(...ps.map((f) => f.x0))
      head.x1 = Math.max(...ps.map((f) => f.x1))
      head.chars = all
      head.pieceX0 = ps.map((f) => f.x0)
      head.wordCount = countWords(head.text)
      head.fragCount = head.wordCount
      head.eqNumbered = ps.some((f) => f.eqNumbered)
      head.spBefore = ps[0].spBefore
      head.spAfter = ps[ps.length - 1].spAfter
      const nsChars = head.text.replace(/\s/g, '')
      let mc = 0
      for (const ch of nsChars) if (MATH_CHAR_RE.test(ch)) mc++
      head.charMathRatio = nsChars.length ? mc / nsChars.length : 0
      for (let k = 1; k < pieces.length; k++) pieces[k].skip = true
      return
    }
  }
  head.text = pieces
    .map((f) => f.text.trim())
    .filter(Boolean)
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim()
  head.html = head.text
  // 合并后文本由多片段拼成，原 rich 只覆盖首片段 → 清空退回纯文本，
  // 否则渲染出来的文字会少于块文本（首字下沉的 "B" 曾因此丢失）
  head.rich = undefined
  head.chars = undefined
  head.x0 = Math.min(...pieces.map((f) => f.x0))
  head.x1 = Math.max(...pieces.map((f) => f.x1))
  head.pieceX0 = pieces.map((f) => f.x0)
  head.eqNumbered = pieces.some((f) => f.eqNumbered)
  head.wordCount = countWords(head.text)
  head.fragCount = head.wordCount
  const nsChars = head.text.replace(/\s/g, '')
  let mc = 0
  for (const ch of nsChars) if (MATH_CHAR_RE.test(ch)) mc++
  head.charMathRatio = nsChars.length ? mc / nsChars.length : 0
  for (let k = 1; k < pieces.length; k++) pieces[k].skip = true
}

/** 同一基线的视觉整行合并：MuPDF 会按字体变化把**一条视觉行**拆成多条
 *  独立行（"Our optimized Transformer (L" / "=" / "10 layers, H" / "="；
 *  "rt = R" / "Yv, Ŷt" / "(11)"）。
 *  必须在表格检测与公式聚类**之前**执行：
 *   ① 行内括号数学（"(L = 10 layers, H = 8 …)"）合并回散文行后不再被当成
 *      display 公式裁图（此前 rect 从第一个 "=" 起算，把左侧文字切掉）；
 *   ② 公式碎片合并后 rect 完整（此前每张裁图缺一半）；
 *   ③ 聚类看到的是整行，不会把行内公式孤立成簇。
 *  合并条件：同页 |Δy| ≤ 2.5pt、横向间距 ≤ 2.5 行高，且该行**至少含一个
 *  数学记号**（纯散文不合并：把表格单元格拼成一行会破坏表格行判据）。 */
export function mergeVisualLines(lines: Line[], bodySize: number): void {
  const byPage = new Map<number, Line[]>()
  for (const l of lines) {
    if (l.skip || l.formulaCluster) continue
    const arr = byPage.get(l.page)
    if (arr) arr.push(l)
    else byPage.set(l.page, [l])
  }
  for (const pageLines of byPage.values()) {
    // 以 y 排序后扫描，同一视觉行的碎片归为一组
    const sorted = [...pageLines].sort((a, b) => a.yTop - b.yTop || a.x0 - b.x0)
    const groups: Line[][] = []
    for (const l of sorted) {
      // 同一视觉行：有逐字符数据时按基线（精确）。富文本行顶 / JSON 行顶相差 ≤2.5pt
      // 的旧判据里，JSON 的行 bbox 顶随字形内容抖动 4–8pt（有升部的行高、只有
      // x 高度的行低）：表格首列上下两个单元格会因 bbox 顶相近被并成一条。
      // 没有逐字符数据的行仍退回旧判据（行首数学字体的富文本行顶会偏低，见 alignLineTops）
      // 字号相差明显的两条片段（OCR 文本层的 "5" 9pt + "结束语" 12pt）基线是估出来的，
      // 上下差 2pt；它们按行顶对齐，退回行顶判据。同字号的片段（表格同列上下两格）只认基线
      const near = (x: Line): boolean => {
        // 页边竖排标签（"Indexed by:"）的行顶可能恰好与标题行相同：旋转方向不同的行不是同一视觉行
        if (!!l.rot !== !!x.rot) return false
        // 扫描件的隐形 OCR 文字层里，图表标签与题名是两条行，基线还上下差着半个字高
        // （"Fig．2" 与 "The two-stage …"）：标签在左、横向间距 3.5 字高以内，按同一条
        // 视觉行处理。邻栏的正文离得远（栏宽减去标签宽度），不会凑上来
        if (
          (isBareCaptionLabel(l.text) || isBareCaptionLabel(x.text)) &&
          Math.abs(l.yTop - x.yTop) <= Math.max(l.fontSize, x.fontSize) * 0.7
        ) {
          const [lt, rt] = l.x0 <= x.x0 ? [l, x] : [x, l]
          const gap = rt.x0 - lt.x1
          if (isBareCaptionLabel(lt.text) && gap >= -1 && gap <= Math.max(l.fontSize, x.fontSize) * 3.5) return true
        }
        if (l.base === undefined || x.base === undefined) {
          return (
            Math.abs(l.yTop - x.yTop) <= 2.5 ||
            (l.boxTop !== undefined && x.boxTop !== undefined && Math.abs(l.boxTop - x.boxTop) <= 2.5)
          )
        }
        if (Math.abs(l.base - x.base) <= 1.2) return true
        const fsMax = Math.max(l.fontSize, x.fontSize)
        return Math.abs(l.fontSize - x.fontSize) >= fsMax * 0.15 && Math.abs(l.yTop - x.yTop) <= 2.5
      }
      // 往前找最近的几组，而不只看最后一组：上一段末行的基线离标题 1.6pt（超过 1.2pt 的
      // 同行容差），按行顶扫描时它正好排在标题和标题编号之间，编号只跟最后一组比就落单
      let best = -1
      for (let gi = groups.length - 1; gi >= 0 && groups.length - 1 - gi < 8; gi--) {
        if (l.yTop - groups[gi][groups[gi].length - 1].yTop > 6) break
        if (groups[gi].some((x) => near(x))) {
          best = gi
          break
        }
      }
      if (best >= 0) groups[best].push(l)
      else groups.push([l])
    }
    // 上下标碎片（整行都是小字号，行顶比所属正文行低/高 3–5pt）：并入基线相差不到
    // 半个字高、字号明显更大的那一组。上标碎片的行顶排在它所属行的上方，按 y 扫描
    // 会落到上一行那组里，所以归组之后单独处理
    for (let i = 0; i < groups.length; i++) {
      const S = groups[i]
      if (S.some((l) => l.base === undefined)) continue
      const sizeS = Math.max(...S.map((l) => l.fontSize))
      let best = -1
      let bestD = Number.POSITIVE_INFINITY
      for (let j = 0; j < groups.length; j++) {
        if (j === i) continue
        const main = groups[j].filter((l) => l.base !== undefined && l.fontSize >= sizeS * 1.18)
        if (main.length === 0) continue
        const fsG = Math.max(...main.map((l) => l.fontSize))
        const bG = main[0].base!
        // 必须落在这一组的横向范围内：邻栏正文的基线可能离下标更近
        const gx0 = Math.min(...groups[j].map((l) => l.x0)) - fsG * 0.8
        const gx1 = Math.max(...groups[j].map((l) => l.x1)) + fsG * 0.8
        if (S.some((l) => l.x1 < gx0 || l.x0 > gx1)) continue
        const d = Math.max(...S.map((l) => Math.abs((l.base ?? 0) - bG)))
        if (d > fsG * 0.5) continue
        if (d < bestD) {
          bestD = d
          best = j
        }
      }
      if (best >= 0) {
        groups[best].push(...S)
        groups.splice(i, 1)
        i--
      }
      {
        const dbg = (globalThis as { __plMergeRow?: [number, number] }).__plMergeRow
        if (dbg && S.some((l) => l.page === dbg[0] && Math.abs(l.yTop - dbg[1]) < 5))
          console.log(
            `[mrg-attach] S=${S.map((l) => JSON.stringify(l.text) + '/fs' + l.fontSize.toFixed(1) + '/b' + l.base?.toFixed(1)).join(',')} best=${best} d=${bestD.toFixed(1)} groups=${groups.map((g) => g.map((l) => JSON.stringify(l.text.slice(0, 8))).join('+')).join(' ; ').slice(0, 500)}`
          )
      }
    }
    // 高括号/伸展定界符独占的行：并入"竖向紧邻、且不与该行文字横向重叠"的视觉行。
    // 正文行被括号从中间断开时，括号正好落在两段之间的空档里。
    // 定界符上贴着上下标极限的（"{" + 上标 n）同样处理，否则它自成一行，
    // 排在正文行之前进了公式缓冲区，整行正文跟着被冲成公式
    for (let i = 0; i < groups.length; i++) {
      const B = groups[i]
      if (!B.every((l) => isDelimiterPiece(l) && l.base !== undefined)) continue
      let best = -1
      let bestOv = Number.NEGATIVE_INFINITY
      for (let j = 0; j < groups.length; j++) {
        if (j === i) continue
        const G = groups[j]
        const main = G.filter((l) => l.base !== undefined && !isBraceOnly(l))
        if (main.length === 0) continue
        const fsG = Math.max(...main.map((l) => l.fontSize))
        const bG = main[0].base!
        const gx0 = Math.min(...G.map((l) => l.x0))
        const gx1 = Math.max(...G.map((l) => l.x1))
        let ov = Number.POSITIVE_INFINITY
        for (const b of B) {
          const bs = braceSpan(b)
          // 与该行的字身带（基线上 0.9 字高到基线下 0.35 字高）重叠或相贴。
          // 右缘放宽到一个字高：行尾的高括号连同贴着它的下标、句点伸出行内其余文字之外
          const o = Math.min(b.yTop + b.fontSize, bG + fsG * 0.35) - Math.max(b.yTop, bG - fsG * 0.9)
          if (o < -fsG * 0.45 || bs.x0 < gx0 - 3 || bs.x1 > gx1 + fsG * 1.2) {
            ov = Number.NEGATIVE_INFINITY
            break
          }
          // 与这一行已有的文字横向重叠 → 不是这一行的括号
          if (G.some((g) => Math.min(g.x1, bs.x1) - Math.max(g.x0, bs.x0) > 1)) {
            ov = Number.NEGATIVE_INFINITY
            break
          }
          ov = Math.min(ov, o)
        }
        if (ov > bestOv) {
          bestOv = ov
          best = j
        }
      }
      if (best >= 0) {
        groups[best].push(...B)
        groups.splice(i, 1)
        i--
      }
    }
    for (const group of groups) {
      if (group.length < 2) continue
      // 上下标碎片并入同一视觉行里横向紧邻的主字号片段。这一步要在"数学行门控"之前：
      // 整组没有数学记号时（上标引用 "…reported" + "[12]"）走不到后面的合并
      {
        const sizeHist = new Map<number, number>()
        for (const l of group)
          if (l.base !== undefined)
            sizeHist.set(l.fontSize, (sizeHist.get(l.fontSize) ?? 0) + l.text.length)
        let rowSize = 0
        let rowN = 0
        for (const [s, n] of sizeHist)
          if (n > rowN) {
            rowN = n
            rowSize = s
          }
        const isScript = (s: Line): boolean =>
          s.base !== undefined &&
          rowSize > 0 &&
          s.fontSize < rowSize * 0.85 &&
          group.some(
            (m) =>
              m !== s &&
              m.base !== undefined &&
              m.fontSize >= rowSize * 0.85 &&
              Math.abs((m.base ?? 0) - (s.base ?? 0)) <= rowSize * 0.55 &&
              Math.min(m.x1, s.x1) >= Math.max(m.x0, s.x0) - rowSize * 0.8
          )
        const scripts = group.filter(isScript).sort((a, b) => a.x0 - b.x0)
        const rest = group.filter((l) => !scripts.includes(l))
        for (const s of scripts) {
          const sBase = s.base ?? 0
          const mains = rest.filter(
            (m) =>
              !m.skip &&
              m.base !== undefined &&
              m.fontSize >= rowSize * 0.85 &&
              Math.abs(m.base - sBase) <= rowSize * 0.55
          )
          // 贴左邻（上下标跟在它的基底之后）；左边没有主字号片段时贴右邻
          const left = mains.filter((m) => m.x1 <= s.x1 && s.x0 - m.x1 <= rowSize * 0.8).sort((a, b) => b.x1 - a.x1)[0]
          const right = mains.filter((m) => m.x0 >= s.x0 && m.x0 - s.x1 <= rowSize * 0.8).sort((a, b) => a.x0 - b.x0)[0]
          if (left || right) joinPieces([left ?? right!, s])
          else rest.push(s)
        }
        group.length = 0
        group.push(...rest.filter((l) => !l.skip).sort((a, b) => a.yTop - b.yTop || a.x0 - b.x0))
        if (group.length < 2) continue
      }
      // 首字下沉（drop cap）：单个大写字母 + 大字号，与紧邻的同基线正文
      // 合并成一个词（"B" + "EARINGS" → "BEARINGS"）。必须在"数学行门控"
      // 之前处理——整组没有数学记号会被门控整体跳过
      {
        const gp = [...group].sort((a, b) => a.x0 - b.x0)
        for (let k = 1; k < gp.length; k++) {
          const a = gp[k - 1]
          const b = gp[k]
          if (
            /^[A-Z]$/.test(a.text.trim()) &&
            a.fontSize > (b.fontSize || 0) * 1.8 &&
            b.x0 - a.x1 < 14
          ) {
            if (b.x0 < a.x1 - 1.5) {
              // 下沉首字占两三行高：与它同基线的正文行已回行到首字下方（行首与首字左缘
              // 对齐、横向重叠），首字其实属于上一行行首的全大写片段（"V" + "ISIBLE-LIGHT"）
              const up = sorted.find(
                (u) =>
                  u !== a &&
                  u !== b &&
                  !u.skip &&
                  u.base !== undefined &&
                  a.base !== undefined &&
                  u.base < a.base - 1 &&
                  a.base - u.base <= a.fontSize * 1.05 &&
                  Math.abs(u.x0 - a.x1) < 16 &&
                  /^[A-Z]{3,}/.test(u.text.trim())
              )
              if (up) {
                const tag = /^((?:<[^>]+>\s*)*)/.exec(up.html ?? '')?.[1] ?? ''
                up.text = `${a.text.trim()}${up.text.trimStart()}`
                up.html = /^<(?:b|i|em|strong)/.test(tag)
                  ? tag + a.text.trim() + (up.html ?? '').slice(tag.length)
                  : up.text
                up.rich = up.rich !== undefined ? up.html : undefined
                up.x0 = a.x0
                up.wordCount = countWords(up.text)
                a.skip = true
                const gi = group.indexOf(a)
                if (gi >= 0) group.splice(gi, 1)
                // 这里原来有一句 k--：gp 是快照、a 还在里面，回退后同一个 a 会反复命中
                // up，死循环（导入时后台预翻译遇到下沉首字就卡在这，整个界面冻住）
              }
              continue
            }
            b.text = `${a.text.trim()}${b.text.trimStart()}`
            b.x0 = a.x0
            b.rich = undefined
            b.html = b.text
            a.skip = true
            const gi = group.indexOf(a)
            if (gi >= 0) group.splice(gi, 1)
          }
        }
        if (group.length < 2) continue
      }
      // 标题编号与标题文字被拆成同基线的两条行（"3.1" + "Problem definition"、
      // "2" + "Related Work"）：拼回一条，否则一个标题变成两个。两条都必须是
      // 标题样式（粗体），间距在一个词宽以内，且这一视觉行只有这两条
      //（表格行通常 ≥3 个单元格，不能跨单元格合并）
      {
        // 纯数字 "4" 的 shortFragRatio=1，按 isMathishLine 会被当成公式碎片；
        // 这里只排除带数学字符/编号的行
        const headingish = (l: Line): boolean =>
          !!l.bold &&
          !isCaptionText(l.text) &&
          !l.eqNumbered &&
          l.charMathRatio < 0.1
        const gp = group.filter((l) => !l.skip).sort((a, b) => a.x0 - b.x0)
        // 图表标签与图表题名同基线分行（"Table 3" + "Performance under…"、"Fig. 3" +
        // "Architecture of…"）：Elsevier 常把粗体标签与题名排成两段。中文期刊的 OCR 文字层里
        // 点号是全角的（"Fig．2"）
        const bareLabel = (l: Line): boolean => isBareCaptionLabel(l.text)
        // 相邻两条片段按"栏内间隔 ≤2.5 字高"成组：编号 + 标题文字必须独占一组
        //（表格行通常 ≥3 个单元格，不能跨单元格合并），但同基线另一栏的正文
        // 不算在内——CVPR 的 "4" + "Experiments" 与右栏 "performance." 同 y，
        // 按整条视觉行数片段会漏掉合并，标题裂成两个块
        for (let k = 1; k < gp.length; k++) {
          const a = gp[k - 1]
          const b = gp[k]
          const gap = b.x0 - a.x1
          if (gap < -2 || gap > bodySize * 2.5) continue
          // 这一对附近（两侧 2.5 字高内）不能有别的短片段：那是同一行的第三个单元格。
          // 邻栏的正文行（栏距常只有 18pt，不到 2.5 字高）是长行，不算在内——
          // ICML 的 "B" + "Further Experiments" 与左栏正文同 y，曾因此漏合并
          const near = (c: Line): boolean => {
            const d = c.x1 <= a.x0 ? a.x0 - c.x1 : c.x0 >= b.x1 ? c.x0 - b.x1 : Number.NaN
            return d >= 0 && d <= bodySize * 2.5 && c.wordCount <= 6
          }
          const lone = !gp.some((c, ci) => ci !== k - 1 && ci !== k && near(c))
          if (!lone) continue
          // PDF 的字体不带粗体标志（ICLR：JSON 无字体信息、富文本无 <b>）时，编号明显
          // 大于后面的标题文字也是标题证据："5"（12pt）+ "CONCLUSION AND FUTURE WORK"（9.6pt）
          const sizeCue =
            !a.bold && !b.bold && a.fontSize >= b.fontSize * 1.12 && a.fontSize >= bodySize * 1.08
          // 字体不带粗体标志的模板（NeurIPS：标题与正文同用 NimbusRomNo9L-Regu）里，
          // 全大写的标题文字本身就是标题证据："D" + "LONG-TERM AND SHORT-TERM FORECASTING"。
          // 小型大写混排后逐字符字号一律取主字号，字号差判据（sizeCue）不再成立
          const capsCue =
            !a.bold &&
            !b.bold &&
            b.fontSize >= bodySize * 1.08 &&
            Math.abs(a.fontSize - b.fontSize) <= b.fontSize * 0.08 &&
            (() => {
              const letters = b.text.replace(/[^A-Za-z]/g, '')
              const words = b.text.trim().split(/\s+/)
              return (
                letters.length >= 8 &&
                words.length >= 2 &&
                words.length <= 8 &&
                [...letters].filter((ch) => ch >= 'A' && ch <= 'Z').length >= letters.length * 0.9
              )
            })()
          const numbered =
            ((headingish(a) && headingish(b)) || sizeCue || capsCue) &&
            // 数字章节号（"4" / "3.1"）或附录字母号（ICML/ACL 的 "A" + "Experimental Details"）
            (/^\d{1,2}(?:\.\d{1,2})*\.?$/.test(a.text.trim()) || /^[A-Z]$/.test(a.text.trim())) &&
            /^[A-Z\u4e00-\u9fff]/.test(b.text.trim())
          const labelled = bareLabel(a) && b.text.trim().length > 3 && !bareLabel(b)
          // 中文学术期刊的章节标题常是常规字重，编号与标题文字被拆成同基线的两条
          // （"1．2" + "图卷积神经网络"、"2" + "提出方法"）：编号是纯数字、后面是一小段
          // 汉字（可夹着缩写："PHM框架"）、这一视觉行只有这两条 → 拼回一条标题
          const cjkTitle =
            /^\d{1,2}(?:[.．]\d{1,2})*[.．]?$/.test(a.text.trim()) &&
            /^[\u4e00-\u9fffA-Za-z0-9]{2,16}$/.test(b.text.trim()) &&
            /[\u4e00-\u9fff]/.test(b.text.trim()) &&
            a.fontSize <= b.fontSize * 1.15
          if (!(numbered || labelled || cjkTitle)) continue
          a.text = `${a.text.trim()} ${b.text.trim()}`
          // 主字号/基线/行内格式按合并后的字符重算（与 joinPieces 同一口径）：编号比标题
          // 文字小（"2" 9.5pt + "工业装备PHM中的深度学习模型" 11.6pt）时沿用编号的字号，
          // 后面按"字号比正文大两成"判标题就落空
          let joined = false
          if (a.chars && b.chars && a.chars.length && b.chars.length) {
            const ac = a.chars
            const all: CharInfo[] = [
              ...ac,
              { c: ' ', x: (ac[ac.length - 1].x + b.chars[0].x) / 2, base: 0, size: 0, adv: 0, qh: 0, font: '', bold: false, italic: false },
              ...b.chars
            ]
            const g = mainMetrics(all)
            if (g) {
              a.rich = richFromChars(all, g.base, g.size)
              a.fontSize = g.size
              a.base = g.base
              a.yTop = g.base - g.size * 0.8
              a.chars = all
              const richBold = /<b>[\s\S]*?<\/b>/.test(a.rich)
              a.bold = richBold
                ? a.rich.replace(/<b>[\s\S]*?<\/b>/g, '').replace(/<[^>]+>/g, '').trim().length === 0
                : a.bold && b.bold
              a.leadBold = richBold && !a.bold && /^\s*<b>/.test(a.rich)
              joined = true
            }
          }
          // 两段都有富文本时拼接（保住标题的粗体），否则退回纯文本
          if (!joined) a.rich = a.rich !== undefined && b.rich !== undefined ? `${a.rich} ${b.rich}` : undefined
          a.html = a.rich ?? a.text
          a.x1 = Math.max(a.x1, b.x1)
          a.pieceX0 = [a.x0, b.x0]
          a.wordCount = countWords(a.text)
          a.fragCount = a.wordCount
          b.skip = true
          const bi = group.indexOf(b)
          if (bi >= 0) group.splice(bi, 1)
          break
        }
        if (group.every((l) => l.skip) || group.length < 2) continue
      }
      // 作者行常被拆成逐词片段且不含数学记号（"Liang Jiang (" / ") , Chuanlong
      // Ding ("…）：首页标题下方的短片段行按「姓名行」放宽合并
      const nameRow =
        group[0].page === 1 &&
        group[0].yTop < 260 &&
        group.length >= 2 &&
        group.some((l) => /[()]/.test(l.text)) &&
        group.every((l) => l.text.trim().length < 40)
      if (!nameRow && !group.some((l) => isMathishLine(l))) {
        // 行内的高括号/上下标把一条正文行从中间断开、剩下几截都不带数学记号时
        // （"Long-term trend: The X(i)" + "s is first smoothed…"：下标 s 贴给了右半截，
        // 两截横向还叠着几 pt），按"间距 ≤0.3 字高"直接拼回，不看右截是不是小写起头、
        // 左截是不是括号收尾。表格单元格之间总有 ≥0.5 字高的留白，不会命中
        {
          const ts = [...group].sort((a, b) => a.x0 - b.x0)
          const runsT: Line[][] = []
          for (const f of ts) {
            const lastRun = runsT[runsT.length - 1]
            const prevF = lastRun?.[lastRun.length - 1]
            const em = prevF ? Math.min(prevF.fontSize, f.fontSize) : 0
            const gap = prevF ? f.x0 - prevF.x1 : Number.POSITIVE_INFINITY
            if (!prevF || gap > em * 0.3 || gap < -em) runsT.push([f])
            else lastRun.push(f)
          }
          if (runsT.some((r) => r.length >= 2)) {
            for (const r of runsT) if (r.length >= 2) joinPieces(r)
            group.length = 0
            group.push(...runsT.filter((r) => r.length === 1).map((r) => r[0]))
            if (group.length < 2) continue
          }
        }
        // 两端对齐把词距拉大时，MuPDF 会把一条正文行拆成逐词行（行内粗体小标题
        // "Hyperparameters / For / each / backbone / and"，ICML 附录）。粗体首词
        // 被单独判成标题、其余另起一段。相邻间隙 ≤1.15 字高（栏间距不小于 1.3 字高）、
        // 左片段停在句中、且各片段 x0 不与上下行的片段对齐（表格单元格上下对齐）→ 拼回一条
        const ws = [...group].sort((a, b) => a.x0 - b.x0)
        // 先按间隙切分成连续片段组（同基线邻栏的正文行与它们隔着栏距，不在一组）
        const runsW: Line[][] = []
        for (const f of ws) {
          const lastRun = runsW[runsW.length - 1]
          const prevF = lastRun?.[lastRun.length - 1]
          if (!prevF || f.x0 - prevF.x1 > (prevF.fontSize || bodySize) * 1.15 || f.x0 - prevF.x1 < -1)
            runsW.push([f])
          else lastRun.push(f)
        }
        for (const runW of runsW) {
          if (runW.length < 2) continue
          let stretched =
            runW.every((l) => l.fontSize >= bodySize * 0.8) &&
            !/[.!?:;]["'”’)\]]*$/.test(runW[runW.length - 2].text.trim())
          for (const f of runW.slice(1)) {
            if (!stretched) break
            const aligned = pageLines.filter(
              (o) =>
                o !== f &&
                !o.skip &&
                Math.abs(o.x0 - f.x0) <= 2 &&
                Math.abs(o.yTop - f.yTop) <= 80 &&
                Math.abs(o.yTop - f.yTop) > 3
            ).length
            if (aligned >= 2) stretched = false
          }
          if (!stretched) continue
          const headW = runW[0]
          const firstBold = !!headW.bold
          const allBold = runW.every((l) => l.bold)
          headW.text = runW
            .map((f) => f.text.trim())
            .filter(Boolean)
            .join(' ')
            .replace(/\s+/g, ' ')
            .trim()
          headW.rich = runW.every((f) => f.rich !== undefined) ? runW.map((f) => f.rich).join(' ') : undefined
          headW.html = headW.rich ?? headW.text
          headW.x0 = Math.min(...runW.map((f) => f.x0))
          headW.x1 = Math.max(...runW.map((f) => f.x1))
          headW.bold = allBold
          headW.leadBold = firstBold && !allBold
          headW.wordCount = countWords(headW.text)
          headW.fragCount = headW.wordCount
          const charsW = headW.text.replace(/\s/g, '')
          let mcW = 0
          for (const ch of charsW) if (MATH_CHAR_RE.test(ch)) mcW++
          headW.charMathRatio = charsW.length ? mcW / charsW.length : 0
          for (let k = 1; k < runW.length; k++) runW[k].skip = true
        }
        continue
      }
      group.sort((a, b) => a.x0 - b.x0)
      // 组内含散文片段时，横向大缝隙是栏间距而不是行内碎片：
      // Eksp 首页的 "▪ 高亮条目" 与右侧 Abstract 行同 y、间距 23pt，
      // 旧阈值 2.5×字号会把它们拼成一条，摘要首行被吞进高亮条目
      const proseFragment = group.some(
        (l) => (l.text.match(/[A-Za-z]{3,}/g) ?? []).length >= 4
      )
      // 列表编号 "(1)" / "1)" 与同一视觉行的正文必须合并（栏距收紧规则
      // 曾把它们拆开，编号被当成公式、列表文本丢标记）
      const markerRow = group.some((l) => /^\(\d{1,2}\)$/.test(l.text.trim()) || /^\d{1,2}[.)]$/.test(l.text.trim()))
      // 同一基线上 ≥3 条片段：按"行内字体切换"的间隙（≤1 个字宽）拼接。
      // 表格的一行常被拆成多个单元格，单元格式数学斜体时整行都成了数学行，
      // 旧阈值 2.5×正文（≈18pt）会把所有单元格拼成一条长行——随后既不像表格行
      // （词数超限）又被当成正文，表格在表头处被截断（CVPR 表头 "AUC AP F1 …"）
      const multiCell = group.length >= 3 && !nameRow
      const isMarkerPiece = (x: Line): boolean =>
        /^\(\d{1,2}\)$/.test(x.text.trim()) || /^\d{1,2}[.)]$/.test(x.text.trim())
      // 每一对相邻片段各自定间隙上限。组里只要有一个 "(1)" 式编号就整体放宽到 2.5 字高
      // 是不行的：邻栏公式行末的公式编号 "(15)" 也长这样，整行文字会跨栏拼进邻栏公式
      const gapLimit = (a: Line, b: Line): number => {
        if (nameRow) return Math.max(30, bodySize * 5)
        if (isMarkerPiece(a) || isMarkerPiece(b)) return Math.max(18, bodySize * 2.5)
        // 左片段停在开括号后、或右片段以闭括号/标点起头：它们是同一句话的两段
        // （中间隔着上下标或高括号，"…agent (A" + ") performs…" 间隙可达 1 字高）
        const hung = /[(\[{]$/.test(a.text.trim()) || /^[)\]},.;:]/.test(b.text.trim())
        if (multiCell) return Math.max(5, Math.min(a.fontSize, b.fontSize), hung ? Math.max(a.fontSize, b.fontSize) * 1.6 : 0)
        // 组内含散文片段时，横向大缝隙是栏间距而不是行内碎片：
        // Eksp 首页的 "▪ 高亮条目" 与右侧 Abstract 行同 y、间距 23pt，
        // 旧阈值 2.5×字号会把它们拼成一条，摘要首行被吞进高亮条目
        if (proseFragment) {
          // 一侧是章节号/附录字母号（单记号）、另一侧是标题文字时，间隔按标题字号算
          //（12pt 标题的编号后空 1 个字宽，超过按正文字号定的 1.2 倍上限）
          const token = (x: Line): boolean =>
            /^(?:\d{1,2}(?:\.\d{1,2})*[.．]?|[A-Z])$/.test(x.text.trim())
          if (token(a) !== token(b)) {
            return Math.max(10, bodySize * 1.2, Math.min(a.fontSize, b.fontSize) * 1.15)
          }
          return Math.max(10, bodySize * 1.2)
        }
        return Math.max(18, bodySize * 2.5)
      }
      const runs: Line[][] = []
      let run: Line[] = [group[0]]
      for (let k = 1; k < group.length; k++) {
        const prev = run[run.length - 1]
        const gap = group[k].x0 - prev.x1
        // 多片段组：间隙与相邻两条片段中较小的字号比较
        const limit = gapLimit(prev, group[k])
        if (gap > limit) {
          runs.push(run)
          run = [group[k]]
        } else run.push(group[k])
      }
      runs.push(run)
      {
        const dbg = (globalThis as { __plMergeRow?: [number, number] }).__plMergeRow
        if (dbg && dbg[0] === group[0].page && Math.abs(dbg[1] - group[0].yTop) < 4) {
          console.log(
            `[mrg] group n=${group.length} multi=${multiCell} prose=${proseFragment} marker=${markerRow} name=${nameRow} | ` +
              group.map((x) => `${JSON.stringify(x.text.slice(0, 18))}@${x.x0.toFixed(0)}-${x.x1.toFixed(0)}/fs${x.fontSize.toFixed(1)}`).join(' ')
          )
          for (const rr of runs)
            console.log(`[mrg]   run n=${rr.length}: ${rr.map((x) => JSON.stringify(x.text.slice(0, 16))).join(' | ')}`)
        }
      }
      for (const r of runs) {
        if ((globalThis as { __plDropDbg?: boolean }).__plDropDbg && r.some((x) => /EARINGS|^B$/.test(x.text.trim())))
          console.log('[drop]', 'n=' + r.length, r.map((x) => JSON.stringify(x.text.slice(0, 14)) + '@' + x.x0.toFixed(0) + '/fs' + x.fontSize.toFixed(0)).join(' '))
        if (r.length < 2) continue
        // 首字下沉（drop cap）：单个大写字母 + 大字号，紧邻同基线正文 →
        // 拼成一个词（"B" + "EARINGS" → "BEARINGS"），字号取正文
        const first = r[0]
        const second = r[1]
        if (
          /^[A-Z]$/.test(first.text.trim()) &&
          first.fontSize > (second.fontSize || 0) * 1.8 &&
          r.length === 2
        ) {
          second.text = `${first.text.trim()}${second.text.trimStart()}`
          second.x0 = first.x0
          second.rich = undefined // 文本已改，旧的富文本 HTML 与之不符
          second.html = second.text
          for (const f of r) if (f !== second) f.skip = true
          continue
        }
        const head = r[0]
        joinPieces(r)
      }
    }
  }
}

/** 文本恰为 "References" 但只是表格列标题单元格的块（linesToBlocks 标记） */
const refCellBlocks = new WeakSet<ReflowBlock>()

/** "References" 是表格的列标题单元格（综述的长表每张都有 "References" 列）而非文献标题。
 *  邻栏正文行虽然也同 y，但是排满栏宽的长行，不算；邻栏段落的短末行会同 y 且只隔
 *  一个栏距，但它排在栏基线上，也不算。边栏行号（纯数字行）由调用方剔除 */
function inTableCellContext(
  h: { page: number; top: number; left: number; right: number; fs: number },
  all: Array<{ page: number; top: number; left: number; right: number }>,
  textWidth: number,
  atBase: (x: number) => boolean
): boolean {
  // 同一视觉行上的短单元格：不在栏基线上的 ≥1 个，或任意位置的 ≥2 个
  let shortPeers = 0
  let offBasePeer = false
  for (const o of all) {
    if (o === h || o.page !== h.page) continue
    if (o.right - o.left < textWidth * 0.3) {
      if (Math.abs(o.top - h.top) <= 3 && (o.left > h.right + 2 || o.right < h.left - 2)) {
        shortPeers++
        const gap = o.left > h.right ? o.left - h.right : h.left - o.right
        if (gap <= 60 && !atBase(o.left)) offBasePeer = true
      }
      if (o.top > h.top + 2 && o.top <= h.top + h.fs * 3.2 && Math.abs(o.left - h.left) <= 5) return true
    }
  }
  return offBasePeer || shortPeers >= 2
}

/** 行流 → 语义块（标题/段落/公式/图片） */
export function linesToBlocks(lines: Line[], bodySize: number): ReflowBlock[] {
  // 自适应段距阈值：实际行距（众数）+ 30% 余量；下限 0.35×字号防过敏
  // 段距阈值：排版 1.4 行距的 PDF 段距仅比行距大 2-4pt，
  // 0.3×字号 的余量会与段距重叠（实测漏掉 MSF-DFormer 的 Meanwhile 段）
  const paraGap = Math.max(bodySize * 0.35, estimateLeading(lines, bodySize) + Math.max(1.5, bodySize * 0.18))
  // 每页的 flush-left 基线（x0 直方图众数）：排版缩进可能只有 10pt，
  // 用「1.6×字号」阈值会漏掉（实测 MSF-DFormer 正文 8pt、缩进 10pt）。
  // 双栏页有两个基线（左栏/右栏），按 x0 直方图找出所有高频起点。
  const flushBases = new Map<number, number[]>()
  {
    const byPage = new Map<number, Line[]>()
    for (const l of lines) {
      const arr = byPage.get(l.page)
      if (arr) arr.push(l)
      else byPage.set(l.page, [l])
    }
    for (const [pg, arr] of byPage) {
      const hist = new Map<number, number>()
      let bodyCount = 0
      for (const l of arr) {
        // 摘要/脚注字号常比正文小 1-2pt（本文正文 13pt、摘要 11pt）：
        // 用 0.85× 会把摘要整段排除在基线统计外，导致摘要行没有本栏基线，
        // 首页区域跨栏行被判成同栏续行
        if (l.fontSize < bodySize * 0.7 || l.fontSize > bodySize * 1.25) continue
        bodyCount++
        const x = Math.round(l.x0)
        hist.set(x, (hist.get(x) ?? 0) + 1)
      }
      if (bodyCount === 0) continue
      const minCount = Math.max(3, Math.round(bodyCount * 0.08))
      let bases = [...hist.entries()]
        .filter(([, n]) => n >= minCount)
        .sort((a, b) => b[1] - a[1])
        .slice(0, 3)
        .map(([x]) => x)
        .sort((a, b) => a - b)
      // 相邻基线合并为同一栏：段落首行缩进常是 10-20pt，若当成第二栏基线，
      // 每段第二行都会被判成"换栏"而断开（MDPI 每段都缩进 21pt）
      bases = bases.filter((b, i) => i === 0 || b - bases[i - 1] >= Math.max(20, bodySize * 5))
      if (bases.length === 0) bases = [Math.min(...arr.map((l) => l.x0))]
      flushBases.set(pg, bases)
    }
  }
  /** 该行所属栏的基线（不超过该行 x0 的最大基线） */
  const baseOf = (l: Line): number | undefined => {
    const bases = flushBases.get(l.page)
    if (!bases) return undefined
    let best: number | undefined
    for (const b of bases) if (b <= l.x0 + 1) best = b
    return best ?? bases[0]
  }
  // 各页的行：按"同基线 / 下方接续 / 同页并排"找邻行时只在本页内找。
  // 逐字符数据给出了每个字的粗体标志，被判成标题样式的行成倍增多，每次判定都从头筛全篇的行
  // 是平方级的（长文档里占整个提取的一半耗时）
  const linesOfPage = new Map<number, Line[]>()
  for (const l of lines) {
    const arr = linesOfPage.get(l.page)
    if (arr) arr.push(l)
    else linesOfPage.set(l.page, [l])
  }
  // 每页最宽的行（≈栏宽/版心宽，判断"短单元格"用）
  const pageTextWidth = new Map<number, number>()
  for (const l of lines)
    if (!l.skip) pageTextWidth.set(l.page, Math.max(pageTextWidth.get(l.page) ?? 0, l.x1 - l.x0))
  /** 行所在的位置是不是表格单元格（同一行/同一列有并排的短行）：表格里的 "References" 列标题、
   *  "Methods" 列标题都不是章节标题。边栏行号（"8"）与文献条目标记（"[1]"，恰在标题正下方、同 x0）
   *  都不算单元格 */
  // 各页参与判定的行（按页缓存，调用时再剔除已并入别的行的）
  const pageCells = new Map<number, Array<{ page: number; top: number; left: number; right: number; src: Line }>>()
  const cellsOf = (pg: number): Array<{ page: number; top: number; left: number; right: number }> => {
    let arr = pageCells.get(pg)
    if (!arr) {
      arr = (linesOfPage.get(pg) ?? [])
        .filter((o) => !/^(?:\d{1,3}|\[\d{1,3}(?:\s*[-–,]\s*\d+)*\]|\d{1,3}[.)])$/.test(o.text.trim()))
        .map((o) => ({ page: o.page, top: o.yTop, left: o.x0, right: o.x1, src: o }))
      pageCells.set(pg, arr)
    }
    return arr.filter((o) => !o.src.skip)
  }
  const inHeadingCellContext = (l: Line): boolean =>
    inTableCellContext(
      { page: l.page, top: l.yTop, left: l.x0, right: l.x1, fs: l.fontSize },
      cellsOf(l.page),
      pageTextWidth.get(l.page) ?? 500,
      (x) => (flushBases.get(l.page) ?? []).some((b) => Math.abs(x - b) <= 3)
    )
  /** 行是文献标题：文本是 References/Bibliography（可带冒号），且不是表格里的列标题单元格 */
  const isRefHeadingLine = (l: Line): boolean =>
    REFERENCES_HEADING_RE.test(l.text.trim()) && l.text.trim().length <= 20 && !inHeadingCellContext(l)

  /** 每页每栏的右边界与是否两端对齐。两端对齐的栏里，没有顶到右边界的行
   *  就是段落末行——IEEE/CVPR/arXiv 这类无首行缩进、无段距的版式，
   *  段落边界只有这一个几何信号 */
  const colEdge = new Map<string, { right: number; justified: boolean }>()
  {
    const byCol = new Map<string, Line[]>()
    for (const l of lines) {
      if (l.skip || l.formulaCluster || l.image || l.tableZone) continue
      if (l.fontSize < bodySize * 0.85 || l.fontSize > bodySize * 1.2 || l.wordCount < 5) continue
      const b = baseOf(l)
      if (b === undefined) continue
      const k = `${l.page}|${b}`
      const arr = byCol.get(k)
      if (arr) arr.push(l)
      else byCol.set(k, [l])
    }
    for (const [k, arr] of byCol) {
      const hist = new Map<number, number>()
      for (const l of arr) {
        const x = Math.round(l.x1 / 2) * 2
        hist.set(x, (hist.get(x) ?? 0) + 1)
      }
      const [modeX] = [...hist.entries()].sort((a, b) => b[1] - a[1])[0]
      const atEdge = arr.filter((l) => Math.abs(l.x1 - modeX) <= 3).length
      colEdge.set(k, { right: modeX, justified: arr.length >= 4 && atEdge / arr.length >= 0.55 })
    }
  }
  const endsAtParaBreak = (prev: Line, l: Line): boolean => {
    const bp = baseOf(prev)
    if (bp === undefined || bp !== baseOf(l)) return false
    const edge = colEdge.get(`${l.page}|${bp}`)
    if (!edge?.justified) return false
    if (prev.wordCount < 3 || edge.right - prev.x1 < bodySize * 0.9) return false
    // 小字（摘要、图注）与大字不参与栏右缘统计，edge.right 是正文的右缘，比它们宽：
    // 这种行只要不比同字号的下一行短，就是排满的一行，不是段末短行
    //（Science China 的 7pt 摘要每行都排满、常以句号收尾，曾被逐行切碎）
    if (
      (prev.fontSize < bodySize * 0.85 || prev.fontSize > bodySize * 1.2) &&
      Math.abs(l.fontSize - prev.fontSize) < 0.6 &&
      l.x1 >= prev.x1 - 3
    )
      return false
    return /[.!?。！？]["'”’)\]）]*$/.test(prev.text.trim())
  }

  const blocks: ReflowBlock[] = []
  // 字号阈值 1.35×正文（1.18 会被 bbox 行高抖动误触：Elsevier 11pt 正文
  // 的括号行 h=13 → 误判标题）；同时要求短行、无句末标点
  const isHeadingSize = (s: number) => s > bodySize * 1.35 && s >= 11.5

  let bufT: string[] = []
  let bufH: string[] = []
  let bufPage = 1
  let bufKind: 'heading' | 'paragraph' | 'formula' = 'paragraph'
  /** 当前缓冲区是否由列表项起头（"1) xxx" / "(a) xxx"） */
  let bufIsList = false
  let bufLevel = 0
  let bufImages: string[] = []
  let bufLines: Line[] = []
  // 参考文献区（isRefStart 之后）：条目里的作者缩写 "H. Ahmad" 与章节
  // 编号模式 "A. Section" 撞车，区内一律不做标题判定
  let inRefZone = false
  // 摘要带：IEEE 摘要正文常是粗体，"Abstract—…" 到 "Index Terms—…" 之间
  // 的行一律按正文处理（否则每行都被 bold 规则判成标题、摘要被切碎）
  let inAbsBand = false

  // 中日韩文字的行与行之间不加空格（西文行间用空格拼接）：中文论文曾被排成
  // "…建模 的 价值 主要 体现…"（每个行尾多出一个空格）；全角标点、破折号、省略号同属此类
  const CJK_CHAR = /[\u3000-\u303f\u4e00-\u9fff\uff00-\uffef\u2014\u2026]/
  const visibleText = (s: string): string => s.replace(/<[^>]+>/g, '')
  const joinPieces = (arr: string[]): string => {
    let out = ''
    for (const s of arr) {
      if (!s) continue
      const o = visibleText(out)
      const v = visibleText(s)
      const noSpace =
        (!!o && CJK_CHAR.test(o[o.length - 1])) || (v.length > 0 && CJK_CHAR.test(v[0]))
      out = out ? (noSpace ? out + s : `${out} ${s}`) : s
    }
    return out
  }

  const flush = (): void => {
    if (bufImages.length > 0) {
      blocks.push({ kind: 'image', page: bufPage, text: '', images: bufImages })
      bufImages = []
    }
    if (bufT.length === 0) {
      bufLines = []
      return
    }
    const text = joinPieces(bufT).replace(/\s+/g, ' ').trim()
    const html = joinPieces(bufH)
    if (text) {
      const block: ReflowBlock =
        bufKind === 'heading'
          ? { kind: 'heading', level: bufLevel, page: bufPage, text }
          : { kind: bufKind, page: bufPage, text }
      if (bufKind !== 'formula' || /<[a-z]/i.test(html)) block.html = html
      if (bufKind === 'formula' && bufLines.length > 0) {
        // 裁图 rect 一律用公式行自身的紧包围盒（上下各留 0.6 字高余量，
        // 覆盖分式/根式/上下标外溢）。eqZone 是"编号行到相邻正文行"的
        // 整栏区间，相邻行很远时会把大段正文圈进裁图 —— 只保留给 LLM
        // 识别路径，不能作为裁图依据。
        const fs0 = Math.max(...bufLines.map((l) => l.fontSize || 8))
        // 上下不对称：上方只留 0.35 字高（多了会蹭到上一行正文的字头），
        // 下方留 1.1 字高（分式/根式的分母常超出字框，留少了被切）
        const y0 = Math.min(...bufLines.map((l) => l.yTop)) - Math.max(2, fs0 * 0.2)
        const y1 =
          Math.max(...bufLines.map((l) => l.yTop + Math.max(l.fontSize, 6))) + Math.max(4, fs0 * 0.5)
        const x0 = Math.min(...bufLines.map((l) => l.x0))
        const x1 = Math.max(...bufLines.map((l) => l.x1))
        block.rect = { x0, x1, y0, y1 }
        const zone = bufLines.find((l) => l.eqZone)?.eqZone
        if (zone) block.eqZone = zone
      }
      if (bufLines[0]) {
        block.top = bufLines[0].yTop
        block.bottom = Math.max(...bufLines.map((l) => l.yTop + Math.max(l.fontSize, 6)))
        block.right = Math.max(...bufLines.map((l) => l.x1))
        block.firstFontSize = bufLines[0].fontSize
        block.left = bufLines[0].x0
        if (bufLines[0].itemStart && block.kind === 'paragraph') block.itemStart = true
        if (block.kind === 'heading' && bufLines.length >= 2) {
          const xs = bufLines.map((l) => l.x0)
          block.align = Math.max(...xs) - Math.min(...xs) <= 3 ? 'left' : 'center'
        }
        if (bufLines.filter((l) => l.bold).length * 2 > bufLines.length) block.bold = true
      }
      // 表格的列标题单元格 "References"（不是文献标题）：记下来，markReferences 不以它开启文献区
      if (
        bufLines[0] &&
        REFERENCES_HEADING_RE.test(text) &&
        text.length <= 20 &&
        !isRefHeadingLine(bufLines[0])
      )
        refCellBlocks.add(block)
      // 块级字体类别：多数行的字体族（用于按原文类型匹配随包字体）
      if (bufLines.length > 0) {
        const tally: Record<string, number> = {}
        for (const l of bufLines) if (l.fontKind) tally[l.fontKind] = (tally[l.fontKind] ?? 0) + 1
        const top = Object.entries(tally).sort((a, b) => b[1] - a[1])[0]
        if (top) block.fontKind = top[0] as 'serif' | 'sans' | 'mono'
      }
      // 跨栏 / 跨页段落标注（对标 Scholaread 引擎的 -cross 类）
      if (block.kind === 'paragraph' && bufLines.length >= 3) {
        const pages = new Set(bufLines.map((l) => l.page))
        if (pages.size > 1) block.cross = 'page'
        else {
          const minX = Math.min(...bufLines.map((l) => l.x0))
          const maxX = Math.max(...bufLines.map((l) => l.x0))
          if (maxX - minX > bodySize * 6) block.cross = 'col'
        }
      }
      // 标题保留 PDF 原始字号比例（对标 Scholaread 的 adjustable_fsN：
      // 各级标题大小来自原文而非固定 em 阶梯）
      if (block.kind === 'heading' && block.firstFontSize && bodySize > 0) {
        block.fontScale = Math.min(2.1, Math.max(1.02, block.firstFontSize / bodySize))
      }
      // 列表项角色只给"以列表项起头"的块（bufIsList），不再单看文本形态：
      // 段内列举折到行首的 "(2) …" 并进上一段后，整段曾被标成列表项
      if (block.kind === 'paragraph' && bufIsList && text.length < 160 && !/^([IVXLC]{1,5})\./.test(text.trim())) block.role = 'list-item'
      blocks.push(block)
    }
    bufT = []
    bufH = []
    bufLines = []
    bufIsList = false
  }

  // ── 公式散件预处理 ──
  // ① 分式的分子/分母、上下标常被拆成独立小字号行且落在同一基线附近，
  //    单独成块会让裁图切掉分母（实测公式 (8) 分母被切半）
  // ② 独立编号行 "(11)" 离公式主体很远时会被栏切分到另一个块，
  //    裁图只剩一个编号 —— 按同基线并回公式行
  const isMathish = (x: Line): boolean =>
    x.eqNumbered ||
    /[=⊕∘∇←→]/.test(x.text) ||
    x.charMathRatio >= 0.1 ||
    x.shortFragRatio >= 0.5

  // 断词/复合词判定用的词表：PDF 行末连字符既可能是断词（effi- ciency），
  // 也可能是复合词（frequency- domain）。若连字符前的片段本身就是文档里
  // 出现过的词，保留连字符；否则视为断词去掉
  // 常见构词前缀：trans-forming / inter-action 这类断词，拼回去是完整词
  const HYPHEN_PREFIX = new Set([
    'trans', 'inter', 'multi', 'semi', 'micro', 'macro', 'hyper', 'ultra',
    'electro', 'thermo', 'hydro', 'photo', 'bio', 'geo', 'neuro', 'nano'
  ])
  const wordCounts = new Map<string, number>()
  for (const l of lines)
    for (const w of l.text.toLowerCase().match(/[a-z]{2,}/g) ?? [])
      wordCounts.set(w, (wordCounts.get(w) ?? 0) + 1)

  // ⓪ 同一基线的视觉整行合并（见 mergeVisualLines：行内数学与公式碎片
  //    都必须在分类前拼回整行）
  mergeVisualLines(lines, bodySize)
  {
    // 调试：globalThis.__plOrderPage = 页码（且 __plOrderVerbose）时打印合并后的行（不设则零开销）
    const pg = (globalThis as { __plOrderPage?: number }).__plOrderPage
    if (pg && (globalThis as { __plOrderVerbose?: boolean }).__plOrderVerbose) {
      let n = 0
      for (const l of lines)
        if (l.page === pg && !l.skip && ++n)
          console.log(
            `[merged2] #${n} y=${l.yTop.toFixed(1)} base=${(l.base ?? 0).toFixed(1)} x=${l.x0.toFixed(1)}..${l.x1.toFixed(1)} fs=${l.fontSize.toFixed(1)}${l.tableZone ? ` TZ=${l.tableZone.y0.toFixed(0)}..${l.tableZone.y1.toFixed(0)}` : ''}${l.capCont ? ' capCont' : ''} | ${l.text.slice(0, 60)}`
          )
    }
  }

  for (let i = 0; i < lines.length; i++) {
    const l = lines[i]
    if (l.skip || l.formulaCluster) continue
    // ⓪ 叠在正文行上方的小字号散件（"prediction set {…}N′t−1i=1"：带花括号的上标里再
    // 套上下标时，"N ′" 被排到上一行的高度）。它是下一行的上标；留在阅读序里会被判成
    // 公式行，把前后的正文行隔成两段。横向落在相邻行范围内、竖向紧贴，且那一行自身
    // 带上下标 → 标 skip（文字随该行的上下标一起留在原行），不打断正文
    if (
      !l.eqNumbered &&
      !l.forceKind &&
      !l.tableZone &&
      !l.image &&
      l.fontSize > 0 &&
      l.fontSize < bodySize * 0.85 &&
      l.text.replace(/\s/g, '').length <= 6 &&
      cjkCount(l.text) === 0
    ) {
      // 那一行自身带上下标（同一视觉行上已并进来的小字号片段，或行内的小字号字符）
      const rowHasScripts = (xi: number, x: Line): boolean => {
        for (let k = Math.max(0, xi - 8); k <= Math.min(lines.length - 1, xi + 8); k++) {
          const p = lines[k]
          if (p === x || p.page !== x.page || !p.skip) continue
          if (Math.abs(p.yTop - x.yTop) > bodySize * 0.8) continue
          if (p.x0 < x.x0 - 2 || p.x1 > x.x1 + 2) continue
          if (p.fontSize > 0 && p.fontSize <= x.fontSize * 0.85) return true
        }
        return !!x.chars && x.chars.some((c) => c.c !== ' ' && c.size <= x.fontSize * 0.85)
      }
      const stackedOn = (xi: number): boolean => {
        const x = lines[xi]
        if (!x || x === l || x.page !== l.page || x.skip || x.formulaCluster || x.tableZone || x.image) return false
        // 宿主是带行内公式的正文行（至少 3 个英文词、数学字符占比不高），不是公式行
        if (!(x.fontSize >= bodySize * 0.9) || x.eqNumbered || x.charMathRatio >= 0.25) return false
        if ((x.text.match(/[A-Za-z]{3,}/g) ?? []).length < 3) return false
        if (l.x0 < x.x0 - 2 || l.x1 > x.x1 + 2) return false
        const above = l.yTop < x.yTop && x.yTop - (l.yTop + l.fontSize) <= bodySize * 0.6
        const below = l.yTop > x.yTop && l.yTop - (x.yTop + x.fontSize) <= bodySize * 0.6
        if (!above && !below) return false
        return rowHasScripts(xi, x)
      }
      if (stackedOn(i + 1) || stackedOn(i - 1)) {
        l.skip = true
        continue
      }
    }
    // ② 独立编号行：合并到同基线最近的公式行
    if (EQ_NUM_ONLY_RE.test(mathTextOf(l).trim())) {
      let best = -1
      let bestDx = Number.POSITIVE_INFINITY
      for (let k = 0; k < lines.length; k++) {
        const m = lines[k]
        if (m === l || m.page !== l.page || m.skip || m.formulaCluster) continue
        if (Math.abs(m.yTop - l.yTop) > 3) continue
        if (!isMathish(m)) continue
        const dx = Math.min(Math.abs(m.x1 - l.x0), Math.abs(l.x1 - m.x0))
        if (dx < bestDx && dx < 320) { bestDx = dx; best = k }
      }
      if (best >= 0) {
        const m = lines[best]
        m.text = `${m.text} ${l.text}`.replace(/\s+/g, ' ')
        m.html = `${m.html} ${l.html}`
        m.x1 = Math.max(m.x1, l.x1)
        m.eqNumbered = true
        l.skip = true
      }
      continue
    }
    // ① 公式散件：分式分子/分母/上下标常被拆成独立行（字号可能仍是正文
    //    大小，如 "j=1 exp"）。自身带数学记号或字号偏小、且贴近公式行时
    //    标记为公式行，随后并入公式块 —— 否则公式 (8) 的分母被漏裁
    const len = l.text.trim().length
    // 含 ≥4 个汉字的行是中文正文/表格行，不是公式散件
    if (len <= 40 && cjkCount(l.text) < 4 && (isMathish(l) || (l.fontSize > 0 && l.fontSize < bodySize * 0.9))) {
      const near = (x: Line | undefined): boolean =>
        !!x &&
        x.page === l.page &&
        Math.abs(x.yTop - l.yTop) < bodySize * 1.5 &&
        isMathish(x) &&
        !(x.x1 < l.x0 - 40 || l.x0 > x.x1 + 40)
      // 句子片段（"t −1."）不标公式：含 − 号会让数学占比爆掉，
      // 却被邻近的公式行"带"成 eqCollect
      const fragText = l.text.trim()
      const sentenceFrag =
        /\.$/.test(fragText) && !/[=\u2248\u2264\u2265\u2295\u2218\u2207\u2190\u2192]/.test(fragText) && !l.eqNumbered
      // 含 2 个以上普通英文词的短行是引出公式的句子（"and B̄, which are defined as
      // follows:"：行首的变量和紧随的逗号让"短词占比"过半），不是公式散件——标成公式后
      // 整句连同下方的 (3)–(7) 被裁进一张图，再因含散文词整块降级，公式全丢
      const proseWords = (fragText.match(/[A-Za-z]{4,}/g) ?? []).filter(
        (w) => !MATH_WORD_RE.test(w) && /[aeiouAEIOU]/.test(w)
      )
      if (!inRefZone && !sentenceFrag && proseWords.length < 2 && (near(lines[i - 1]) || near(lines[i + 1])))
        l.eqCollect = true
    }
  }

  for (let i = 0; i < lines.length; i++) {
    const l = lines[i]
    if (l.skip) continue
    {
      const dbg0 = (globalThis as { __plLine?: string }).__plLine
      if (dbg0 && l.text.includes(dbg0))
        console.log(
          '[line0]',
          JSON.stringify(l.text.slice(0, 30)),
          'page',
          l.page,
          'eqCollect',
          !!l.eqCollect,
          'cluster',
          !!l.formulaCluster,
          'bold',
          !!l.bold,
          'leadBold',
          !!l.leadBold,
          'zone',
          !!l.tableZone,
          'force',
          l.forceKind,
          'fs',
          l.fontSize,
          'i',
          i,
          'buf',
          bufT.length + ':' + bufKind,
          'prev',
          (() => {
            const p = lines[i - 1]
            return p ? `p${p.page} y=${p.yTop.toFixed(0)} x=${p.x0.toFixed(0)}..${p.x1.toFixed(0)} skip=${!!p.skip} ${JSON.stringify(p.text.slice(0, 24))}` : 'none'
          })(),
          'rich',
          JSON.stringify((l.rich ?? '').slice(0, 50))
        )
    }
    // 几何聚类的公式簇标记行：矩形已最终化，直接产块
    if (l.formulaCluster) {
      flush()
      blocks.push({
        kind: 'formula',
        geo: true,
        page: l.page,
        text: l.formulaCluster.text,
        proseWords: l.formulaCluster.proseWords,
        rect: {
          x0: l.formulaCluster.x0,
          x1: l.formulaCluster.x1,
          y0: l.formulaCluster.y0,
          y1: l.formulaCluster.y1
        },
        top: l.yTop,
        firstFontSize: l.fontSize
      })
      continue
    }

    // 孤立碎片（内容判据，不依赖字号——MuPDF 的 bbox.h 与正文接近：
    // ① 极短无标点孤立行（"t"、"u trn"）② 含希腊/数学符号的短行
    // （"L(πθ), the optimization of L(πθ)"）→ 并入前块
    const stripped = l.text.replace(/\s/g, '')
    const isOrphanShort =
      !l.eqNumbered &&
      stripped.length <= 3 &&
      /^[A-Za-z]$/.test(stripped)
    const isGreekShort =
      !l.eqNumbered &&
      l.text.length <= 60 &&
      /[\u0370-\u03FF]/.test(l.text) &&
      (l.text.match(/[A-Za-z]{4,}/g) ?? []).length <= 3
    const tinyDebris = isOrphanShort || isGreekShort
    // 公式块后的小字号行：display 公式的下标散件，无条件并入（字号是强证据）。
    // 不进 bufLines——公式 rect 保持主体行范围，避免 LLM 裁图混入碎片段
    if (
      bufKind === 'formula' &&
      bufT.length > 0 &&
      bufLines.length > 0 &&
      l.fontSize > 0 &&
      l.fontSize < bodySize * 0.85 &&
      !l.eqNumbered &&
      // 距离约束：小字号行可能是**另一个**公式的分式散件（页面上相隔很远），
      // 无条件并入会让 rect 跨过两式之间的正文（实测 (11) 裁图裹进半页正文）
      Math.abs(l.yTop - bufLines[bufLines.length - 1].yTop) <= bodySize * 2.4
    ) {
      bufT.push(l.text)
      bufH.push(l.html)
      continue
    }
    if (
      tinyDebris &&
      bufT.length > 0 &&
      bufLines.length > 0 &&
      l.text.replace(/\s/g, '').length <= 12 &&
      Math.abs(l.yTop - bufLines[bufLines.length - 1].yTop) <= bodySize * 2.4
    ) {
      bufT.push(l.text)
      bufH.push(l.html)
      continue
    }

    if (l.isRefStart) {
      flush() // REFERENCES 标题强制起新块（防并入前段尾部）
      // 表格列标题里的 "References" 单元格不开启文献区
      if (isRefHeadingLine(l)) inRefZone = true
    }
    // 文献区在行级结束：附录标题行（"Appendix" / "D.2 …" / 粗体的字母编号标题
    // "A Experimental Details"）。文献区内不判标题与公式，不在这里结束的话
    // 参考文献之后的附录标题与公式全部丢失
    if (inRefZone && isAppendixHeadingLine(l)) inRefZone = false
    // 数字编号参考文献（MDPI/Springer "7. Lee, W.; …"）：每条独立成块；
    // 参考文献不跨页续接（跨页时强制 flush，否则整页条目并进上一页一段）
    if (inRefZone && bufT.length > 0) {
      if (l.page !== bufPage) flush()
      else if (/^\d{1,3}\.\s+[A-Z]/.test(l.text.trim())) flush()
    }
    // 引用条目标记行（"[8]" 单独成行）：新条目开始，强制分块——
    // 否则条目连成一片，编号错位插进上一条结尾
    if (bufT.length > 0 && /^\[\s*\d{1,3}\s*\]$/.test(l.text.trim())) flush()
    // 纯数字条目号单独成行、排在版心左缘之外（Science China："1" + "Chen H, Liu Z…"）：
    // 新条目开始
    if (
      inRefZone &&
      bufT.length > 0 &&
      /^\d{1,3}$/.test(l.text.trim()) &&
      baseOf(l) !== undefined &&
      l.x0 < baseOf(l)! - 2
    )
      flush()
    // 悬挂缩进的无编号条目（作者-年份式："Smith J, … 2020. Title."）：续行缩进、
    // 下一条回到外伸的行首——回到行首即新条目。但上一行排满整行、停在句中时，回到行首的
    // 是续行：中文学位论文的条目是首行缩进式（"[1] Jardine A K S, … and" + "prognostics
    // implementing…"），每条第一行缩进、其余行在页边
    {
      const prevL = lines[i - 1]
      const prevEdge = colEdge.get(`${l.page}|${baseOf(prevL ?? l)}`)
      const prevFull =
        !!prevL && !!prevEdge && prevL.x1 > prevEdge.right - bodySize * 0.9 && !/[.!?]["'”’)\]]*$/.test(prevL.text.trim())
      if (inRefZone && bufT.length > 0 && prevL && !prevL.skip && l.page === bufPage && l.x0 < prevL.x0 - 2 && !prevFull)
        flush()
    }

    if (l.tableZone) {
      flush()
      let capText = l.capHidden ? '' : l.text.replace(/\s+/g, ' ').trim()
      let capHtml = l.capHidden ? '' : l.rich ?? l.html
      // 跨页续表：续页没有表注，题名沿用上一页的表注并标 "(continued)"
      if (l.tableContOf) {
        capText = `${l.tableContOf.text.replace(/\s+/g, ' ').trim()} (continued)`
        capHtml = l.tableContOf.rich ?? l.tableContOf.html ?? capText
        capHtml = `${capHtml} (continued)`
      }
      // 表题折成多行（或表题附注紧随其后）：detectTableZones 标记的续行并入表题，
      // 断词连字符按正文同一规则处理（"accu-" + "racy" → "accuracy"）
      for (const n of lines.filter((c) => c.capCont === l && !c.skip).sort((a, b) => a.yTop - b.yTop)) {
        const b = n.text.trim()
        const prevWord = /([A-Za-z]{2,})[-\u2010]\s*$/.exec(capText)?.[1].toLowerCase()
        const nextWord = /^([A-Za-z]{2,})/.exec(b)?.[1].toLowerCase()
        const joined = prevWord && nextWord ? prevWord + nextWord : ''
        const keepHyphen =
          /^[a-z]/.test(b) &&
          !!prevWord &&
          prevWord.length >= 4 &&
          !HYPHEN_PREFIX.has(prevWord) &&
          !(joined && (wordCounts.get(joined) ?? 0) > 0)
        if (/[-\u2010]\s*$/.test(capText) && /^[a-z]/.test(b)) {
          capText = `${capText.replace(/\s+$/, '').replace(/[-\u2010]$/, keepHyphen ? '-' : '')}${b}`
          capHtml = `${capHtml.replace(/\s+$/, '').replace(/[-\u2010](?=(?:<\/(?:b|i|u|em|strong|span)>)*$)/, keepHyphen ? '-' : '')}${(n.rich ?? n.html).replace(/^\s+/, '')}`
        } else {
          capText = `${capText} ${b}`
          capHtml = `${capHtml} ${n.rich ?? n.html}`
        }
        n.skip = true
      }
      blocks.push({
        kind: 'table',
        role: l.tableAlgo ? 'algorithm' : undefined,
        page: l.page,
        text: capText,
        html: capHtml,
        captionBelow: l.tableCapBelow || undefined,
        rect: l.tableZone,
        textLines: l.zoneText,
        rotate: l.rotTable,
        top: l.yTop
      })
      continue
    }

    if (l.image) {
      // 连续图片行（同一张图被拆成多张）合并进一个图片块
      if (bufImages.length === 0) flush()
      bufImages.push(l.image)
      bufPage = l.page
      continue
    }

    // 公式优先：含等号/数学符号/Greek/撇号（s′ a′ 续行撑高 bbox）的行
    // 即使 bbox 偏大（上下标撑高）也不是标题。
    // 典型误判："optimal policy θopt = arg max" 曾被当作大标题；
    // "and action, respectively, and s′ and a′ denote…" 曾被当成 H1
    const looksMathy =
      /[=<>⊕∘∇×÷±≤≥≠≈∈∑∏√←→]/.test(l.text) ||
      /[\u0370-\u03FF\u2300-\u23FF]/.test(l.text) ||
      /[\u2032-\u2037]/.test(l.text) ||
      l.eqNumbered ||
      l.charMathRatio >= 0.08
    const headingEligible =
      !isFormulaLine(l) &&
      !l.eqCollect &&
      !looksMathy &&
      // 图注/表注是段落（CVPR 图注的 "Figure 1: …" 前半行是粗体，曾被判成标题）
      !isCaptionText(l.text) &&
      // 续行小写开头不是标题（真实标题以大写/数字/CJK 开头）
      !/^[a-z]/.test(l.text.trim()) &&
      // "Correspondence:" 是首页元信息标签，不是章节标题
      !/^\*?\s*correspondence(?![A-Za-z])/i.test(l.text.trim())
    const headingText = l.text.trim()
    const absOpen = l.page === 1 && /^abstract\s*[—–-]/i.test(headingText)
    const absClose = l.page === 1 && /^index terms\s*[—–-]/i.test(headingText)
    if (absOpen) inAbsBand = true
    const forceParaByBand = inAbsBand || absClose
    if (absClose) inAbsBand = false
    // 标题不以句中/句末标点收尾（中文列表项的续行 "2. 工况与任务剖面条件；" 会），
    // 也不含目录的点线（"5.4.1 CMAPSS 数据集 …………… 45"）。
    // 行尾的连字符是折行断词（"C. Redundancy Suppression and Adaptive Feature Fu-" + "sion"），
    // 下一行小写起头时不算收尾
    // 下一行只在行尾是连字符时才需要：逐行 slice 整个行流是平方级的拷贝
    // （长文档里占整个提取的一半耗时）
    let nextLine: Line | undefined
    const dashEnd = /[-‐]$/.test(headingText)
    if (dashEnd)
      for (let k = i + 1; k < lines.length; k++) {
        const o = lines[k]
        if (!o.skip && o.page === l.page) {
          nextLine = o
          break
        }
      }
    const dashIsHyphenation =
      dashEnd &&
      !!nextLine &&
      /^[a-z]/.test(nextLine.text.trim()) &&
      nextLine.yTop > l.yTop &&
      nextLine.yTop - l.yTop <= l.fontSize * 2
    const headingShapeOk =
      headingText.length <= 110 &&
      !/[.,;，；。]$/.test(headingText) &&
      !/^[-‐–—]|[–—]$/.test(headingText) &&
      !(/[-‐]$/.test(headingText) && !dashIsHyphenation) &&
      // 独占一行的日期（Elsevier 预印本封面的 "21 October 2025"）不是标题
      !/^\d{1,2}\s+(?:january|february|march|april|may|june|july|august|september|october|november|december)\s+\d{4}$/i.test(
        headingText
      ) &&
      !/\.{5,}|…{2,}/.test(headingText)
    // 没有任何字母/CJK 的行不是标题：公式碎片 "F(j)"、"CoT 1" 的 bbox 被
    // 括号/上下标撑高，仅凭字号会被判成大标题
    // 图内乱码字形（自定义编码的字体被 MuPDF 按码位直出："内㈣"、"《呱∥～，囊腿e___半叫"）：
    // 圈字/部首/私用区字符，或字母数字汉字占比不足一半的行，不是标题
    // 中文乱码行还带句读/半角符号（"以《?D。为中心点，从e一半到e+!竽的共"、"匪[][玉叵玉哑"、
    // "咖machine呵[J]．正EE…"）：汉字标题里不会有句号、分号、半角括号方括号、贴着汉字的小写词
    const cjkGarbled = (t: string): boolean => {
      if (!/[\u4e00-\u9fff]/.test(t)) return false
      if (/[。；]/.test(t)) return true
      if ((t.match(/，/g) ?? []).length >= 2) return true
      if (/[^0-9]．/.test(t)) return true
      if (/[{}[\]|\\^_~`]|《[A-Za-z]/.test(t)) return true
      const lowerNextToCjk = /(?<=[\u4e00-\u9fff])[a-z]{2,}(?![A-Za-z])|(?<![A-Za-z])[a-z]{2,}(?=[\u4e00-\u9fff])/g
      return (t.match(lowerNextToCjk) ?? []).length >= 2
    }
    const hasLetters = (() => {
      const t = l.text
      if (!/[A-Za-z]{2,}|[\u4e00-\u9fff]/.test(t)) return false
      if (/[\u2460-\u24FF\u25A0-\u25FF\u2E80-\u2FDF\u3200-\u32FF\uE000-\uF8FF\uF900-\uFAFF]/.test(t)) return false
      if (cjkGarbled(t)) return false
      const chars = [...t].filter((c) => c.trim())
      const wordish = chars.filter((c) => /[A-Za-z0-9\u4e00-\u9fff]/.test(c)).length
      return wordish * 2 >= chars.length
    })()
    // 仅凭粗体判标题时的位置关：① 同基线上没有别的文字行（表格一行有多个单元格、
    // 图例标签并排）；② 下方 4 行高内有正文行接续（左边界落在栏基线上，或相对标题居中）
    // —— 图内标签下面是空白或另一条错位的标签
    const boldHeadingPlacedOk = (x: Line): boolean => {
      // 同基线的"别的文字"限定在 80pt 内（同一行的表格单元格、图例标签）；
      // 双栏页另一栏同 y 的标题/正文离得远，不算
      const peers = (linesOfPage.get(x.page) ?? []).filter(
        (o) =>
          o !== x &&
          !o.skip &&
          Math.abs(o.yTop - x.yTop) <= 3 &&
          (o.x0 > x.x1 + 2 ? o.x0 - x.x1 <= 80 : o.x1 < x.x0 - 2 && x.x0 - o.x1 <= 80)
      )
      if (peers.length > 0) return false
      const bases = flushBases.get(x.page) ?? []
      const cx = (x.x0 + x.x1) / 2
      // 接在下面的必须是成行正文：图注/表注不算（图内的粗体标签 "GPU HBM" 下方正好是
      // "Figure 1: …"），不足 5 个词的短标签/图例也不算
      return (linesOfPage.get(x.page) ?? []).some(
        (o) =>
          o !== x &&
          !o.skip &&
          o.wordCount >= 5 &&
          !isCaptionText(o.text) &&
          o.yTop > x.yTop + 1 &&
          o.yTop <= x.yTop + x.fontSize * 4 &&
          (Math.abs(o.x0 - x.x0) <= 3 ||
            bases.some((b) => Math.abs(o.x0 - b) <= 3) ||
            Math.abs((o.x0 + o.x1) / 2 - cx) <= Math.max(30, (x.x1 - x.x0) * 0.5))
      )
    }
    // 文献标题按文本认定，不依赖粗体检测：Science China 的 "References" 字体没有
    // 粗体标志位，曾与第一条条目并成一段，文献区起点丢失。
    // 表格列标题里的 "References" 单元格（综述长表的 "References" 列）不是文献标题
    const isRefsHeading = isRefHeadingLine(l)
    // 文献区内遇到标题样式的行 = 文献区结束（章节标题 "1 Introduction"、粗体短行、
    // 大字号）。行级文献区标志只管"不判标题/公式"，此前只在附录标题处解除；论文集里
    // 下一章的章节标题因此全部落成正文。作者缩写 "A. Kumar" 与章节编号 "A. Section"
    // 同形：标题不含逗号/分号
    // 中文单级编号 "1. 在反向去噪网络中预测噪声或" 与列表项同形：只有粗体或大字号才算标题
    // （多级编号 "2.4部件与系统的…" 才是标题）；英文 "1. Introduction" 不受此限
    // 大字号行也要过"同基线"关：同字号量级的短片段并排（大字排的表格一行有多个
    // 单元格、图例标签 "Hyena  Mamba  Random"）不是标题；上标数字（小字号）不算
    const bigFontRowPeer = (x: Line): boolean =>
      (linesOfPage.get(x.page) ?? []).some(
        (o) =>
          o !== x &&
          !o.skip &&
          Math.abs(o.yTop - x.yTop) <= 3 &&
          (o.x0 > x.x1 + 2 ? o.x0 - x.x1 <= 120 : o.x1 < x.x0 - 2 && x.x0 - o.x1 <= 120) &&
          o.wordCount <= 6 &&
          o.fontSize >= x.fontSize * 0.85
      )
    // 中文单级编号（"1. 在反向去噪网络中…"、"1 基础知识"）与列表项同形：只有粗体或大字号才算标题。
    // 例外："2 提出方法" 这种编号后不带点、后面只有一小段纯汉字的行——中文期刊的常规字重标题
    const cjkSingleLevel =
      /^\d{1,2}\.?\s+[\u4e00-\u9fff]/.test(normalizeHeadingNum(headingText)) &&
      !/^\d{1,2}\s+[\u4e00-\u9fff]{2,14}$/.test(headingText)
    // 附录字母编号不带点（"B EXPERIMENTAL DETAILS"）：同一行不能有并排的别的文字（表格单元格/图例）
    const letterHeading = isLetterHeadingText(headingText) && hasLetters && !bigFontRowPeer(l)
    // 版面固定栏目名（"Data availability"、"Acknowledgments"、"参考文献："）整行独占时是标题，
    // 不要求粗体/字号；表格里的 "Methods" 列标题不算
    const structuralHeading =
      STRUCTURAL_HEADING_RE.test(headingText) &&
      headingText.length <= 90 &&
      hasLetters &&
      !inHeadingCellContext(l)
    // 黑体排的中文章节标题字体没有粗体标志，字号只比正文大两到三成（9.5pt 正文配
    // 11.6/12.6pt 标题），够不上 isHeadingSize 的 1.35 倍：带编号的按 1.15 倍、不带编号的
    // 按 1.25 倍放宽。同基线、同栏不能有别的文字（表格一行多个单元格、图例标签并排），
    // 邻栏的正文不算
    const cjkSizedHeading =
      /[\u4e00-\u9fff]/.test(headingText) &&
      headingText.length <= 40 &&
      l.fontSize > bodySize * (isSectionHeadingLine(l) ? 1.15 : 1.25) &&
      l.fontSize >= 10.5 &&
      hasLetters &&
      !bigFontRowPeer(l) &&
      !(linesOfPage.get(l.page) ?? []).some(
        (o) =>
          o !== l &&
          !o.skip &&
          Math.abs(o.yTop - l.yTop) <= 3 &&
          (baseOf(o) === undefined || baseOf(l) === undefined || baseOf(o) === baseOf(l)) &&
          (o.x0 > l.x1 + 2 ? o.x0 - l.x1 <= 120 : o.x1 < l.x0 - 2 && l.x0 - o.x1 <= 120)
      )
    const headingShape =
      (isSectionHeadingLine(l) &&
        (!cjkSingleLevel || !!l.bold || isHeadingSize(l.fontSize) || cjkSizedHeading)) ||
      letterHeading ||
      structuralHeading ||
      // 粗体只对短行生效：作者行/摘要首行/关键词行也是粗体，
      // 旧规则把 MDPI 首页切成多个 h3。只凭粗体判标题还要过位置关：
      // 表头/表体加粗单元格、图例标签也是粗体短行
      (!!l.bold && headingText.length <= 60 && hasLetters && boldHeadingPlacedOk(l)) ||
      ((isHeadingSize(l.fontSize) || cjkSizedHeading) && hasLetters && !bigFontRowPeer(l))
    if (
      inRefZone &&
      !isRefsHeading &&
      headingEligible &&
      headingShapeOk &&
      !forceParaByBand &&
      headingShape &&
      !/[,;]/.test(headingText) &&
      l.wordCount <= 12
    ) {
      inRefZone = false
      flush()
    }
    const heading =
      isRefsHeading ||
      (!inRefZone && headingEligible && headingShapeOk && !forceParaByBand && headingShape)
    // 文献区内不判公式：doi/卷期行被当公式裁图只产出垃圾。
    // 句子片段（"t −1."）同理：含 − 号会让数学占比爆掉
    const kindText = l.text.trim()
    const kindIsFrag =
      /\.$/.test(kindText) && !/[=\u2248\u2264\u2265\u2295\u2218\u2207\u2190\u2192]/.test(kindText) && !l.eqNumbered
    let kind: 'heading' | 'paragraph' | 'formula' =
      l.forceKind
        ? l.forceKind === 'heading'
          ? 'heading'
          : 'paragraph'
        : !inRefZone && !kindIsFrag && (l.eqCollect || isFormulaLine(l))
          ? 'formula'
          : heading
            ? 'heading'
            : 'paragraph'
    // 折行标题的尾行是个括号标签（"4.2.1. Performance comparison … across multiple tasks" +
    // "(RQ1)"）：与标题首行左缘对齐的这种短标签是标题的一部分，不是公式编号——编号靠栏的右缘
    if (
      kind === 'formula' &&
      bufKind === 'heading' &&
      /^\([A-Z]{1,3}\d{0,3}\)$/.test(l.text.trim()) &&
      bufLines.length > 0 &&
      l.page === bufLines[0].page &&
      Math.abs(l.x0 - bufLines[0].x0) <= 2 &&
      l.yTop - bufLines[bufLines.length - 1].yTop <= l.fontSize * 1.6
    )
      kind = 'heading'

    // 缓冲区里只有行内公式的散件（高括号、上下标极限、挤到上一行的编号片段），紧接着来的
    // 是整行正文：散件是这行正文里行内公式的一部分，不是独立公式。丢掉散件，这行按正文
    // 起段——此前整行正文跟着散件一起被冲成公式，段落从中间断开
    if (
      bufKind === 'formula' &&
      kind === 'paragraph' &&
      proseWordsOf(l) >= 3 &&
      l.fontSize >= bodySize * 0.9 &&
      bufLines.length > 0 &&
      bufLines.every((f) => f.eqCollect && mathTextOf(f).trim().length <= 8) &&
      l.page === bufLines[bufLines.length - 1].page &&
      Math.abs(l.yTop - bufLines[bufLines.length - 1].yTop) <= bodySize * 1.3
    ) {
      bufT = []
      bufH = []
      bufLines = []
      bufIsList = false
      bufKind = 'paragraph'
    }

    // 同一视觉行被字体切换拆成多段（MDPI "…in Section 2." + "The intelligent…"）：
    // 同 y、同栏基线、横向紧邻的正文片段直接拼回缓冲区，不参与分段判定。
    // "上一条行"取上一条可见行且必须同页：已剔除的边栏行号与本行同 y、栏基线相同，
    // 上一页排在最后的边栏行 y 也可能与本页首行相差 <2.5pt——都曾把整页正文
    // 并进上一页的块
    if (
      bufT.length > 0 &&
      bufKind === 'paragraph' &&
      kind === 'paragraph' &&
      (() => {
        let k = i - 1
        while (k >= 0 && lines[k].skip) k--
        if (k < 0) return false
        const p = lines[k]
        return (
          p.page === l.page &&
          Math.abs(l.yTop - p.yTop) <= 2.5 &&
          baseOf(l) === baseOf(p) &&
          l.x0 >= p.x1 - 2 &&
          l.x0 - p.x1 <= bodySize * 2
        )
      })()
    ) {
      bufT[bufT.length - 1] = `${bufT[bufT.length - 1]} ${l.text.trim()}`.replace(/\s+/g, ' ')
      bufH[bufH.length - 1] = `${bufH[bufH.length - 1] ?? ''} ${l.html}`.trim()
      continue
    }

    // 孤立公式编号行（"(1)"）：紧跟公式块或编号行的并入前块

    if (
      bufKind === 'formula' &&
      bufT.length > 0 &&
      bufLines.length > 0 &&
      /^\(\d{1,2}\)$/.test(l.text.trim()) &&
      // 编号行必须紧贴当前公式块，否则会在两个相隔很远的公式之间拉出
      // 跨页 rect（实测 (11) 与 (12) 被并成一张裁图）
      Math.abs(l.yTop - bufLines[bufLines.length - 1].yTop) <= bodySize * 2.4
    ) {
      bufT.push(l.text)
      bufH.push(l.html)
      bufLines.push(l)
      continue
    }

    // 拉丁连字符换行：同一个单词，直接拼进缓冲区末元素（join 时才不会多出空格）
    const lastT = bufT[bufT.length - 1] ?? ''
    if (bufT.length > 0 && bufKind !== 'formula' && /[-\u2010]\s*$/.test(lastT)) {
      if ((globalThis as { __plTr?: boolean }).__plTr && /trans-\s*$/.test(lastT))
        console.log('[tr]', JSON.stringify(lastT.slice(-20)), 'lower', /^[a-z]/.test(l.text.trimStart()), 'next', JSON.stringify(l.text.slice(0,12)), 'kind', bufKind)
      // 小写续行 = 断词或复合词（effi- ciency → efficiency；frequency- domain
      // → frequency-domain）；大写缩写续行 = 复合词（PFCG- Transformer）
      const lower = /^[a-z]/.test(l.text.trimStart())
      const acronym = /[A-Z]{2,}[-\u2010]\s*$/.test(lastT) && /^[A-Z]/.test(l.text.trimStart())
      const prevWord = /([A-Za-z]{2,})[-\u2010]\s*$/.exec(lastT)?.[1].toLowerCase()
      const nextWord = /^([A-Za-z]{2,})/.exec(l.text.trimStart())?.[1].toLowerCase()
      // 判断依据：去掉连字符后拼接出的词是否在文档中作为完整词出现过。
      // "represen-"+"tation" → "representation" 出现过 ⇒ 断词，去连字符；
      // "frequency-"+"domain" → "frequencydomain" 从未出现 ⇒ 复合词，保留连字符
      const joined = prevWord && nextWord ? prevWord + nextWord : ''
      // 左片段 ≤3 字母几乎都是断词（hy-phenation），不可能是复合词左半
      const keepHyphen =
        !!acronym ||
        (lower &&
          !!prevWord &&
          prevWord.length >= 4 &&
          !HYPHEN_PREFIX.has(prevWord) &&
          !(joined && (wordCounts.get(joined) ?? 0) > 0))
      if (lower || acronym) {
        const base = lastT.replace(/\s+$/, '')
        bufT[bufT.length - 1] =
          (keepHyphen ? base : base.replace(/[-\u2010]$/, '')) + l.text.replace(/^\s+/, '')
        // 渲染用 html 同步：旧实现只在 </sub>/<sup> 前删连字符，导致
        // "effi-ciency" 的连字符留在可见文本里
        let h = (bufH[bufT.length - 1] ?? '').replace(/\s+$/, '')
        if (!keepHyphen) h = h.replace(/[-\u2010](?=(?:<\/(?:b|i|u|em|strong|span)>)*$)/, '')
        bufH[bufT.length - 1] = h + l.html.replace(/^\s+/, '')
        continue
      }
    }

    // 列表项：每项独立成块。文献区内不判列表项——作者缩写 "H. Ahmad"/"S. Lu"
    // 与单字母列表编号 "a. item" 撞车。
    // 行首的 "(2) …" 也可能是段内列举恰好折到行首（CVPR 摘要 "…rewards: (1) …;
    // (2) reflection rewards …"）：编号式列表项要么相对栏基线缩进起排，要么上一行
    // 已以句末标点收尾；否则是同一段的续行。项目符号（• – ◦ ▪）不受此限
    const prevLine0 = lines[i - 1]
    const listStartIndented = baseOf(l) !== undefined && l.x0 - baseOf(l)! >= 2.5
    const prevEndsClause =
      !!prevLine0 && !prevLine0.skip && prevLine0.page === l.page && /[.;:!?]["'”’)\]]*$/.test(prevLine0.text.trim())
    const bulletStart = BULLET_ITEM_RE.test(l.text.trim())
    const isListItem =
      kind === 'paragraph' &&
      !inRefZone &&
      l.text.length < 160 &&
      (bulletStart || (LIST_ITEM_RE.test(l.text.trim()) && (listStartIndented || prevEndsClause)))

    // 图注/表注独占一段。正文续行以 "Figure 7 that…" 开头时不是图注：
    // 编号后必须是句点/冒号/破折号，或紧跟大写词/数字（图注标题）
    const isCaptionLine = kind === 'paragraph' && isFigureCaptionStart(l.text)
    // 页脚行（通讯邮箱/doi/版权/收稿日期）不能与上一段或下一页正文粘连：
    // 曾把下一页首段整段吞进 E-mail 块
    const FOOTER_LINE_RE =
      /e-?mail\s*[:：]|^[\w.+-]+@[\w.-]+\.\w{2,}|https?:\/\/doi\.org|©|received \d{1,2}\s+\w+\s+\d{4}|available online|equal contribution|corresponding author|^citation\s*:|^[A-Z][A-Za-z ]+\s+\d{4},\s*\d+|www\.mdpi\.com|^electronics\s+\d{4}|^doi\.org\/|ORCID/i
    const isFooterLine = (t: string): boolean => FOOTER_LINE_RE.test(t)
    // 会议论文首页：作者行/单位行/邮箱行/ABSTRACT 标签必须分段，
    // 否则整块拼成一段（ICLR 的 "…@antgroup.com ABSTRACT"）
    const tNow = l.text.trim()
    const prevBuf = bufT[bufT.length - 1] ?? ''
    const frontMatterBreak =
      l.page === 1 &&
      ( /^(?:abstract|highlights|keywords|index terms)$/i.test(tNow) ||
        /^(?:abstract|highlights|keywords|index terms)$/i.test(prevBuf.trim()) ||
        (tNow.includes('@') && !prevBuf.includes('@') && bufT.length > 0) ||
        (/^\d{1,2}[A-Z][a-z]/.test(tNow) && !/^\d{1,2}[A-Z][a-z]/.test(prevBuf.trim())) )
    // 上一行没到句末、这一行小写/斜杠起头：同一段还在往下写（见下面页脚判据处）
    const flowsOn =
      bufT.length > 0 &&
      !/[.!?。！？]["'”’)\]]*$/.test(bufT[bufT.length - 1].trim()) &&
      /^[a-z(/]/.test(tNow.trimStart())
    let brk =
      bufT.length === 0 ||
      // 行首粗体小标题（"Datasets. We use …"）一定是新段落的开始。例外：折成两行的粗体/斜体
      // 引导语（"2) Evaluation of Model Performance Under Small-Sample" + "Conditions: In this
      // section…"）——缓冲区里只有一行、整行加粗或斜体、排到了栏的右缘、还没写到冒号或句末，
      // 这一行开头的粗体是同一个引导语的后半截
      (kind === 'paragraph' &&
        !!l.leadBold &&
        bufKind === 'paragraph' &&
        !(
          bufLines.length === 1 &&
          (bufLines[0].bold ||
            (!!bufLines[0].chars &&
              bufLines[0].chars.some((c) => c.c.trim() !== '') &&
              bufLines[0].chars.every((c) => c.c.trim() === '' || c.bold || c.italic))) &&
          !/[.!?:;]["'”’)\]]*$/.test(bufLines[0].text.trim()) &&
          bufLines[0].x1 >= l.x1 - l.fontSize * 3 &&
          l.page === bufLines[0].page &&
          l.yTop - bufLines[0].yTop <= l.fontSize * 1.7
        )) ||
      // 页边界必须断块：页尾与下一页页首行 y 坐标不可比，跨页合并会把
      // 页尾的图内标签（或页首页眉）吸进段落。真正的跨页续段交给
      // mergePageBoundaryParagraphs 统一处理。
      l.page !== bufPage ||
      kind !== bufKind ||
      isListItem ||
      isCaptionLine ||
      frontMatterBreak ||
      // 参考文献条目里的 DOI/邮箱是条目本身，不是页脚行（曾把每条带 DOI 的条目
      // 从 DOI 行切开）。正文里的网址行同样会命中页脚判据（"…can be downloaded at: https:" +
      // "//www.mdpi.com/…"）：上一行没到句末、这一行以小写字母/斜杠起头，是同一段的续行；
      // 命中判据的行自己没到句末、下一行又小写起头，同理
      (isFooterLine(l.text) && !inRefZone && !flowsOn) ||
      (bufT.length > 0 && isFooterLine(bufT[bufT.length - 1]) && !inRefZone && !flowsOn)
    // 公式块内的垂直断点：阅读序会把不同公式的碎片排到一起（orderLines
    // 的栏桶），其间可能隔着整段正文。相邻公式行 y 跨度超过 1.6 行高就
    // 必须切块——否则 rect 横跨两式之间的正文（实测公式 (11) 裁图里
    // 裹进半页正文）
    if (
      !brk &&
      bufKind === 'formula' &&
      kind === 'formula' &&
      bufLines.length > 0 &&
      Math.abs(l.yTop - bufLines[bufLines.length - 1].yTop) > bodySize * 2.4
    ) {
      brk = true
    }
    // 跨栏防护：公式块只按 y 合并在双栏页会出事（左栏式(1) 与右栏式(2)
    // 在阅读序里相邻）。横向范围不与当前块重叠 >3 字宽 → 换栏，另起一块
    if (!brk && bufKind === 'formula' && kind === 'formula' && bufLines.length > 0) {
      const bx0 = Math.min(...bufLines.map((x) => x.x0))
      const bx1 = Math.max(...bufLines.map((x) => x.x1))
      const gap = l.x1 < bx0 ? bx0 - l.x1 : l.x0 > bx1 ? l.x0 - bx1 : 0
      if (gap > bodySize * 3) brk = true
    }
    // 文献区的悬挂缩进续行（"…Mech. Syst. Sig. Process." + "64–65 (Dec. 2015) …"）：比上一行、
    // 也比当前条目首行更靠右的行是续行，不是下一条的首行缩进。两种形态：
    //   ① 上一行排满整行、停在句中或以缩写点收尾，当前行缩进 → 续行；
    //   ② 条目首行在栏基线上、续行缩进，上一行没到句末 → 续行。
    // 首行缩进式（中文学位论文：新条目缩进、其余行在页边）的新条目跟在上一条的短末行后面，
    // 两种形态都不满足，仍然照常断开
    const prevVis = bufLines.length > 0 ? bufLines[bufLines.length - 1] : lines[i - 1]
    const prevEdge = prevVis ? colEdge.get(`${l.page}|${baseOf(prevVis)}`) : undefined
    const prevFull = !!prevVis && !!prevEdge && prevVis.x1 > prevEdge.right - bodySize * 0.9
    const refHang =
      inRefZone &&
      bufT.length > 0 &&
      !!prevVis &&
      l.page === prevVis.page &&
      l.x0 > prevVis.x0 + 2 &&
      (prevFull ||
        (bufLines[0].x0 <= (baseOf(l) ?? Number.POSITIVE_INFINITY) + 4 &&
          !/[.!?]["'”’)\]]*$/.test(prevVis.text.trim())))
    if (!brk && lines[i - 1]) {
      // 上一条行已被别的块收走（skip）时，间距/字号/缩进都相对缓冲区的末行算：否则续行会并进
      // 与它不相干的当前块（IEEE 会议论文首页的 "monitoring interface of the Industrial
      // Personal Computer (IPC)." 被并进上方居中的单位行）；上一条若是并进视觉行的上标片段
      // （6pt 对正文的 12pt），按它判字号跳变又会把整栏正文逐行拆开
      const prev =
        lines[i - 1].skip && bufLines.length > 0 ? bufLines[bufLines.length - 1] : lines[i - 1]
      const vGap = l.yTop - prev.yTop - prev.fontSize
      // 上一行以公式编号收尾（"Hspe = Linear(SiLU(GN(Mamba(Hi))))). (23)" 没能判成公式块时）：
      // 编号是公式的终点，下一行（"Finally, the spatial …"）是新的段落。行尾的 "(2)" 若是
      // 回行处的列举标号（"… discrepancy [34], etc. (2)" + "Adversarial training: …"）不算：
      // 公式行短、带关系符、几乎没有散文词
      if (bufKind === 'paragraph' && kind === 'paragraph' && EQ_NUM_TAIL_RE.test(prev.text.trim())) {
        const pt = prev.text.trim()
        if (countWords(pt) <= 8 && (/[=≈≤≥]/.test(pt) || proseWordsOf(prev) <= 1)) brk = true
      }
      // 上一行带上下标（"1{ˆcdet t,i̸ =∅}. Eventually, the final loss"）时行距被撑大
      // （12 → 15pt），多出来的那一两pt 不是段间距：上一行有上下标时阈值放宽 0.2 字高
      const hasScripts = (x: Line): boolean => {
        const ch = x.chars
        const xb = x.base
        if (!ch || !ch.length || xb === undefined) return false
        let main = 0
        for (const c of ch) main = Math.max(main, c.size)
        return ch.some((c) => c.c !== ' ' && c.size <= main * 0.85 && Math.abs(c.base - xb) >= main * 0.15)
      }
      if (vGap > paraGap + (!inRefZone && hasScripts(prev) ? bodySize * 0.2 : 0)) brk = true // 段间距（自适应阈值）
      // 字号跳变是不同语义块；不能并成一段，否则作者块吞掉单位、首页角色
      // 判定连锁出错。两种情形：①大跳变（作者 17pt → 单位 13pt）；
      // ②跨越"正文字号"这一侧——7pt 图注接 9pt 正文必须断开，而同为正文的
      // 行之间 bbox 会因括号/上下标抖动 1–2pt，不能断
      const fsJump = Math.abs(l.fontSize - prev.fontSize)
      const sideFlip = l.fontSize >= bodySize * 0.9 !== prev.fontSize >= bodySize * 0.9
      if (fsJump >= Math.max(3, prev.fontSize * 0.25) || (sideFlip && fsJump >= 1.5)) brk = true
      // 首行缩进（1~4.5em 内的右移）；更大的 x0 跳变是换栏，不构成分段。
      // 豁免引用标记 "[n]"↔条目文本的 x 跳变（标记 x0=48 文本 x0=67），
      // 否则标记被劈成独立块再粘到上一条结尾（"[8]" 插句中的根因）
      const isCitLine = (t: string) => /^\[\s*\d{1,3}\s*\]$/.test(t.trim())
      // 列表项结束后回到 flush-left 且大写开头 = 新段落
      //（"1) Sensor SCRM: … Fig. 3(a)." 后的 "In this section…" 曾被吞进列表项）。
      // 例外：列表项上一行排到了栏右缘、没停在句末标点（"2) Evaluation of Model Performance Under
      // Small-Sample"）——列表项自己也在折行，回到栏基线、大写开头的下一行是续行
      if (bufIsList && /^[A-Z]/.test(l.text.trim())) {
        const b0 = baseOf(l)
        const e0 = b0 !== undefined ? colEdge.get(`${l.page}|${b0}`) : undefined
        const itemWraps =
          !!e0 && e0.right - prev.x1 < bodySize * 0.9 && !/[.!?:;]["'”’)\]]*$/.test(prev.text.trim())
        if (b0 !== undefined) {
          if (Math.abs(l.x0 - b0) <= 1.5 && !itemWraps) brk = true
          // 列表项已收尾（上一行短、以句末标点结束），下一行相对栏基线缩进且大写开头：是后面的新段落。
          // 非悬挂缩进的列表里续行在栏基线上，后面的段落首行缩进恰好与列表编号的缩进同宽
          else if (
            !!e0 &&
            e0.right - prev.x1 > bodySize * 1.5 &&
            l.x0 - b0 >= 2.5 &&
            /[.!?:;]["'”’)\]]*$/.test(prev.text.trim())
          )
            brk = true
        }
      }
      const cit = isCitLine(l.text) || isCitLine(prev.text)
      // 换栏：上一行在本栏底部、下一行跳到另一栏顶部 → 必然是段落边界，
      // 除非上行以连字符结尾或下行小写续接（真正的跨栏续段）
      const bCur = baseOf(l)
      const bPrev = baseOf(prev)
      if (bCur !== undefined && bPrev !== undefined && bCur !== bPrev) {
        const prevT = prev.text.trim()
        const curT = l.text.trim()
        // 文献区：条目常跨栏续排（上一条在左栏底、续行在右栏顶，ICML/ACL 版式），
        // 上行没有句末标点即续接；按通用的"大写开头 = 新段"会把一条拆成两块
        const continues = inRefZone
          ? !(/[.!?]["'”’)\]]*$/.test(prevT) && !/^[a-z(]/.test(curT))
          : /[-‐–]$/.test(prevT) || (!/[.!?;:]$/.test(prevT) && /^[a-z(]/.test(curT))
        if (!continues) brk = true
      }
      if (!cit && !brk) {
        // ① 相对本栏基线的首行缩进（>=2.5pt 即段首；实测 10pt 缩进）。
        // 列表项用悬挂缩进：续行与首行都右移 marker 宽度，不能当段首缩进。
        // 上一行左边界相同 → 是整体缩排的块（文献条目/引文块：小字号行不参与
        // 栏基线统计，基线落在外侧）的续行，不是段首缩进。
        // 上一行顶到栏右缘且停在句中（无句末标点）→ 当前行是悬挂缩进条目的续行
        // （ICML 文献：条目首行在基线上、续行缩进 11pt）
        const b = baseOf(l)
        const bp = baseOf(prev)
        const sameBase = b !== undefined && bp === b
        const edge = colEdge.get(`${l.page}|${bp}`)
        // 文献区内条目首行排满整行时一律续接：首行以冒号/逗号收尾很常见
        // （"…fault diagnosis in industrial scenarios:" + "theories, applications…"）
        // 句末标点含中文全角的"。！？；"：中文段落末行以"。"收尾时不是"停在句中的悬挂条目"
        const hangsOver =
          !!edge &&
          edge.right - prev.x1 < bodySize * 0.9 &&
          (inRefZone || !/[.!?:;。！？；]["'”’)\]）]*$/.test(prev.text.trim()))
        // 上一行是所在视觉行的右侧片段时，下一行跟两个位置任一对齐都不是段首缩进：
        // ① 这一行最左片段的起点（"Citation" 标签 + 右侧正文、"Abstract" + 摘要首行：正文回行后
        //    回到标签下方；Science China 的摘要第二行、Citation 第二行曾被拆开）；
        // ② 右侧片段自己的起点（"3 RSSDG Process with …" 的编号与文字是两个片段，第二行
        //    "Methods" 对齐文字片段）。
        // ① 只在这一行排到了栏右缘时适用（容差放宽到 1.6 字高：小字号的摘要不参与右缘统计，
        //    edge.right 是正文的右缘，比摘要行宽十几点）；没排满的行（"6. 以联合目标 L=… 更新参数。"）
        //    之后的行是另一段，起点跟哪个片段都不同正是分段信号
        let rowX0 = prev.x0
        if (edge && edge.right - prev.x1 < bodySize * 1.6) {
          for (let k = i - 1; k >= 0 && k >= i - 8; k--) {
            const q = lines[k]
            if (q.page !== prev.page) break
            if (Math.abs(q.yTop - prev.yTop) <= 3 && q.x0 < rowX0) rowX0 = q.x0
          }
        }
        // 文献区内比上一行更靠右的行是条目的悬挂缩进续行，缩进规则一律放行（见 refHang）
        // 对齐上一行某个片段的起点（编号后的标题文字 "3.3 Core Class …" → "Taxonomy"）也不是缩进
        const pieceAligned = !!prev.pieceX0 && prev.pieceX0.some((x) => Math.abs(l.x0 - x) <= 1.5)
        // 列表项只有一行、没排到栏右缘就停了，下一行回到悬挂缩进的文字起点（第二个片段的起点）
        // 且大写开头：是列表项之后的新段落（"(f) ABLT-1A Bearing Dataset 6205 (Ding et al. 2022)"
        // 之后接 "At zero load conditions…"），不是列表项的续行
        const afterShortItem =
          bufIsList &&
          bufLines.length === 1 &&
          !!prev.pieceX0 &&
          prev.pieceX0.slice(1).some((x) => Math.abs(l.x0 - x) <= 1.5) &&
          !!edge &&
          edge.right - prev.x1 > bodySize * 2 &&
          /^[A-Z]/.test(l.text.trim())
        if (pieceAligned && !afterShortItem) {
          // 片段起点对齐：续行
        } else if (
          b !== undefined &&
          sameBase &&
          l.x0 - b >= 2.5 &&
          !bufIsList &&
          Math.abs(l.x0 - rowX0) > 1.5 &&
          Math.abs(l.x0 - prev.x0) > 1.5 &&
          !hangsOver &&
          !refHang
        )
          brk = true
        else {
          // ② 旧启发式兜底（无基线数据时）
          const dx = l.x0 - prev.x0
          if (dx > bodySize * 1.6 && dx < bodySize * 4.5 && !refHang) brk = true
        }
      }
    }
    // 段末行：上一行没顶到栏的右边界且以句末标点结尾（两端对齐的栏）。
    // 文献区的悬挂缩进续行除外（条目首行以期刊缩写 "J. Sound Vib." 收尾后折行很常见）
    if (
      !brk &&
      kind === 'paragraph' &&
      bufKind === 'paragraph' &&
      bufLines.length > 0 &&
      !refHang &&
      endsAtParaBreak(bufLines[bufLines.length - 1], l)
    ) {
      brk = true
    }
    // 图注/表注块之后回到栏左缘、或字号不同的行是正文，不是题名续行（居中的中文图注
    // "图4故障诊断1D—CNN模型" 不以标点收尾，曾被并进下一段）。题名续行要么与首行
    // 左对齐、要么更靠右（居中），且同字号
    if (
      !brk &&
      kind === 'paragraph' &&
      bufKind === 'paragraph' &&
      bufLines.length > 0 &&
      isCaptionText(bufT[0]) &&
      (l.fontSize >= bufLines[0].fontSize + Math.max(0.9, bufLines[0].fontSize * 0.08) ||
        (l.x0 < bufLines[0].x0 - 2 && l.x0 <= (baseOf(l) ?? Number.POSITIVE_INFINITY) + 1.5))
    ) {
      brk = true
    }
    // 首页标题区的字重切换：粗体大字行（标题末行）之后的第一条常规字重行是作者行
    //（Springer/CVPR 的作者与标题同字号），不分开会并进标题续行所在的块，整块被派成作者
    if (
      !brk &&
      l.page === 1 &&
      l.yTop < 340 &&
      bufLines.length > 0 &&
      bufKind !== 'formula' &&
      kind !== 'formula'
    ) {
      const pv = bufLines[bufLines.length - 1]
      if (
        pv.page === 1 &&
        pv.fontSize >= bodySize * 1.1 &&
        l.fontSize >= bodySize * 1.1 &&
        Math.abs(pv.fontSize - l.fontSize) <= Math.max(1.5, pv.fontSize * 0.08) &&
        !!pv.bold &&
        !l.bold &&
        // 粗体标题的续行以小写起头时可以不是粗体（行内只粗了编号的标题）
        !/^[a-z]/.test(l.text.trim())
      )
        brk = true
    }

    // 行首是带编号的行内公式、后面紧跟正文（"𝑷0 = diag(𝒖)𝐾diag(𝒗), (13) where matrix 𝑲 = …"）：
    // Scholaread 把它另起一段。不另起的话整行并进上一段的末行（"… Specifically,"）
    if (
      !brk &&
      bufT.length > 0 &&
      bufKind === 'paragraph' &&
      kind === 'paragraph' &&
      /^[\s\S]{3,60}?[=≈≤≥][\s\S]{0,40}?\(\d{1,3}\)[,;]?\s+[a-z]/.test(tNow)
    )
      brk = true

    // 上标编号起头的行（Springer 首页的带号单位 "²Department of …"、作者贡献与页脚脚注
    // "¹This work …"）：编号明显小且抬高、与后面的词之间有空隙，是新的一条；不另起一段的话
    // 几条单位连成一块（"…USA 2Department of … 3Industry …"）
    {
      const ch = l.chars
      const m = bufT.length > 0 && bufKind === 'paragraph' && kind === 'paragraph' && ch ? /^(\d{1,2})(\s+)([A-Z])/.exec(l.text.trimStart()) : null
      if (m && ch) {
        const c0 = ch.find((c) => c.c !== ' ')
        if (c0 && c0.size <= l.fontSize * 0.85 && l.base !== undefined && l.base - c0.base >= l.fontSize * 0.12) {
          // 别的规则已经断开时也要打标记：后面的续接合并认的是这个标记
          brk = true
          l.itemStart = true
        }
      }
    }

    // 同一视觉行的后续片段（行内字体切换把一条行拆成多条、没有被 mergeVisualLines
    // 并回：引文标注 "[4-5，22-24]。"、行首数学符号后的正文）：绝不是新段落。
    // 标题行被拆成粗体编号 + 非粗体文字时同理
    {
      const pl = lines[i - 1]
      if (
        bufT.length > 0 &&
        pl &&
        !pl.skip &&
        pl.page === l.page &&
        !!pl.rot === !!l.rot &&
        Math.abs(pl.yTop - l.yTop) <= 3 &&
        l.x0 >= pl.x1 - 3 &&
        // 间隙不超过 1.5 字高：更大的间隙是栏距，不是同一条行的片段
        l.x0 - pl.x1 <= bodySize * 1.5 &&
        (kind === bufKind || bufKind === 'heading') &&
        bufKind !== 'formula' &&
        kind !== 'formula' &&
        !isCaptionLine &&
        !isListItem &&
        !frontMatterBreak
      )
        brk = false
    }
    // 上一块已是标题、本行是自带编号的另一个标题（"2 Related Work" 之后紧接
    // "2.1 Agentic Reinforcement Learning"）：两个标题不能并成一块。合并了编号的标题行
    // 字号偏大，行间距判据分不开它们
    if (bufKind === 'heading' && kind === 'heading' && bufT.length > 0 && SECTION_HEADING_RE.test(headingText))
      brk = true
    // 调试：逐行打印成块决策（scripts/_ordpg3.mjs 设 __plLtb）
    if ((globalThis as { __plLtb?: boolean }).__plLtb) {
      const dp = lines[i - 1]?.skip && bufLines.length > 0 ? bufLines[bufLines.length - 1] : lines[i - 1]
      console.log(
        `[ltb] p${l.page} y=${l.yTop.toFixed(1)} x=${l.x0.toFixed(1)}..${l.x1.toFixed(1)} base=${baseOf(l)} edge=${colEdge.get(`${l.page}|${baseOf(l)}`)?.right?.toFixed?.(1)} pg=${paraGap.toFixed?.(1)} brk=${brk} lb=${!!l.leadBold} fs=${l.fontSize.toFixed(1)}/b${bodySize.toFixed?.(1)} bold=${!!l.bold} kind0=${/^\d{1,2}\s+[\u4e00-\u9fff]/.test(l.text.trim()) ? 'cjk1' : '-'} vg=${dp ? (l.yTop - dp.yTop - dp.fontSize).toFixed(1) : '-'} bufKind=${bufKind} kind=${kind} list=${isListItem} bufList=${bufIsList} n=${bufT.length} | ${l.text.slice(0, 60)}`
      )
    }

    if (brk && (bufT.length > 0 || bufImages.length > 0)) flush()
    if (bufT.length === 0) {
      bufPage = l.page
      bufKind = kind
      // 列表项前缀与长度无关（"1) Sensor SCRM: …" 可能很长，但不是短列表项）
      bufIsList = isListItem
      bufLevel = heading
        ? isRefsHeading
          ? /[\u4e00-\u9fff]/.test(headingText)
            ? 1
            : 2
          : headingLevelFor(headingText, l.fontSize, bodySize)
        : 0
      bufLines = []
    }
    bufT.push(l.text)
    bufH.push(l.rich ?? l.html)
    bufLines.push(l)
  }
  flush()

  // 收尾：把 ≤4 词的碎片段落并入前一段落（同页、同为正文；保留 "2)" 式列表项）
  const merged: ReflowBlock[] = []
  for (const b of blocks) {
    const prev = merged[merged.length - 1]
    const words = countWords(b.text)
    if (
      prev &&
      b.kind === 'paragraph' &&
      prev.kind === 'paragraph' &&
      b.page === prev.page &&
      words <= 4 &&
      // 会议论文首页的邮箱行/ABSTRACT 标签/单位角标行只有 1-4 个词，
      // 不能被碎片段合并规则并回作者或单位块
      !(b.page === 1 &&
        (b.text.includes('@') ||
          /^(?:abstract|highlights|keywords|index terms)$/i.test(b.text.trim()) ||
          /^\d{1,2}[A-Z][a-z]/.test(b.text.trim()) ||
          /equal contribution|corresponding author/i.test(b.text))) &&
      // 不同区域（比如右栏摘要与左栏单位尾行）的碎片不能并：
      // "Province, China" 曾被并进摘要末尾。但同一基线的词片段
      // （MuPDF 把作者简介拆成逐词行）必须并
      (Math.abs((b.top ?? 0) - (prev.top ?? 0)) <= 2.5 ||
        prev.left === undefined ||
        b.left === undefined ||
        Math.abs(b.left - prev.left) <= bodySize * 3) &&
      !/^\d+\)/.test(b.text) &&
      // REFERENCES 标题块（1 词）不能并回前段——参考文献区的起点标记
      !REFERENCES_HEADING_RE.test(b.text.trim()) &&
      // 整块粗体的短块是独立小标题（ICML 附录标题 "A Experimental Details" 在文献区内
      // 不判标题而落成 3 词段落；此时尚未打 ref-entry 角色），不能并进上一段尾巴
      !(b.bold && words <= 8) &&
      // 图注/表注自成一段（"Fig. 3. Overview."、中文 "图8 故障细节" 只有 2–3 个词）
      !isCaptionText(b.text)
    ) {
      prev.text = `${prev.text} ${b.text}`.replace(/\s+/g, ' ')
      prev.html = `${prev.html ?? prev.text} ${b.html ?? b.text}`
    } else {
      merged.push(b)
    }
  }
  return merged
}

/* ── 图片提取：追踪算子流 CTM 得到图片矩形，整页渲染后裁剪 ── */

interface ImgRect {
  x0: number
  y0: number
  x1: number
  y1: number
}

/** 从算子流解析图片放置矩形（PDF 用户空间）。ops 来自 page.getOperatorList() */
export function extractImageRects(
  fnArray: number[],
  argsArray: unknown[][],
  opsConsts: { save: number; restore: number; transform: number; paintImageXObject: number; paintInlineImageXObject: number },
  pageW = 612,
  pageH = 792
): ImgRect[] {
  const rects: ImgRect[] = []
  let ctm: number[] = [1, 0, 0, 1, 0, 0]
  const stack: number[][] = []
  const apply = (m: number[]): void => {
    // pdf.js transform: 新矩阵在左侧 => ctm = m × ctm
    ctm = [
      m[0] * ctm[0] + m[1] * ctm[2],
      m[0] * ctm[1] + m[1] * ctm[3],
      m[2] * ctm[0] + m[3] * ctm[2],
      m[2] * ctm[1] + m[3] * ctm[3],
      m[4] * ctm[0] + m[5] * ctm[2] + ctm[4],
      m[4] * ctm[1] + m[5] * ctm[3] + ctm[5]
    ]
  }
  const px = (x: number, y: number): [number, number] => [
    ctm[0] * x + ctm[2] * y + ctm[4],
    ctm[1] * x + ctm[3] * y + ctm[5]
  ]
  for (let i = 0; i < fnArray.length; i++) {
    const fn = fnArray[i]
    if (fn === opsConsts.save) stack.push([...ctm])
    else if (fn === opsConsts.restore) ctm = stack.pop() ?? ctm
    else if (fn === opsConsts.transform) apply(argsArray[i] as number[])
    else if (fn === opsConsts.paintImageXObject || fn === opsConsts.paintInlineImageXObject) {
      // 图片绘制在单位方形 [0,1]×[0,1] 上，被 CTM 变换到页面
      const pts = [px(0, 0), px(1, 0), px(0, 1), px(1, 1)]
      const xs = pts.map((p) => p[0])
      const ys = pts.map((p) => p[1])
      const rect = {
        x0: Math.min(...xs),
        y0: Math.min(...ys),
        x1: Math.max(...xs),
        y1: Math.max(...ys)
      }
      // clamp 到页面范围：越界放置的图片对象（如 y1 超出页高）会
      // 污染聚类包围盒与裁剪区域，导致图表显示巨大且错乱
      const cl = {
        x0: Math.max(0, rect.x0),
        y0: Math.max(0, rect.y0),
        x1: Math.min(pageW, rect.x1),
        y1: Math.min(pageH, rect.y1)
      }
      // 作者头像/证件照（小尺寸竖版图，期刊作者简介区）：不是内容图表，
      // 混进重排正文只会变成一排无意义人像
      const w = cl.x1 - cl.x0
      const h = cl.y1 - cl.y0
      if (w < 150 && h > w * 1.15 && h < 240) continue
      rects.push(cl)
    }
  }
  return rects
}

/** 浏览器环境：整页渲染后按矩形裁剪出图片 dataURL（导出给阅读器渐进插入用） */
/** pdf.js 算子码（由调用方传入，避免本模块二次 import pdfjs-dist 造成双实例） */
export interface PdfOpsCodes {
  save: number
  restore: number
  transform: number
  paintImageXObject: number
  paintInlineImageXObject: number
}

export async function cropPageImages(
  page: import('pdfjs-dist').PDFPageProxy,
  viewportW: number,
  viewportH: number,
  ops: PdfOpsCodes,
  extraRegions: Array<{
    x0: number
    y0: number
    x1: number
    y1: number
    mask?: Array<{ x0: number; y0: number; x1: number; y1: number }>
  }> = []
): Promise<Line[]> {
  if (typeof document === 'undefined') return []
  // 顺序关键：先 render 再 getOperatorList。反序（oplist→render）会在真 worker 上
  // 把同页 render 悬死（v4 intent 状态互锁），这是此前图片消失的根因
  const scale = Math.min(3, 2000 / viewportW)
  const viewport = page.getViewport({ scale })
  const canvas = document.createElement('canvas')
  canvas.width = Math.floor(viewport.width)
  canvas.height = Math.floor(viewport.height)
  const ctx = canvas.getContext('2d')
  if (!ctx) return []
  // 单次渲染带超时（不 cancel——cancel 会毒化 v4 intentState 导致后续 render 永久挂起；
  // 超时则丢弃任务引用，换新 canvas 重试）
  const tryRender = async (timeoutMs: number): Promise<boolean> => {
    try {
      await Promise.race([
        page.render({ canvasContext: ctx, viewport }).promise,
        new Promise((_, reject) => setTimeout(() => reject(new Error('render-timeout')), timeoutMs))
      ])
      return true
    } catch {
      return false
    }
  }
  if (!(await tryRender(4000))) {
    await new Promise((r) => setTimeout(r, 5000))
    if (!(await tryRender(8000))) {
      const g4 = globalThis as { __plImgRenderErr?: Record<number, string> }
      g4.__plImgRenderErr = {
        ...(g4.__plImgRenderErr ?? {}),
        [page.pageNumber]: 'render-timeout (retried, no-cancel)'
      }
      return []
    }
  }

  const g = globalThis as { __plImgRects?: Record<number, number>; __plImgErr?: Record<number, string> }
  const opList = await page.getOperatorList().catch((e: unknown) => {
    g.__plImgErr = { ...(g.__plImgErr ?? {}), [page.pageNumber]: String(e) }
    return null
  })
  if (!opList) return []
  let rects: ImgRect[] = []
  try {
    rects = extractImageRects(opList.fnArray, opList.argsArray as unknown[][], ops, viewportW, viewportH)
  } catch {
    // 没有图片算子的页面曾在这里抛错，导致整个 cropPageImages 被跳过，
    // 连带后面的矢量图区域裁剪也不执行
    rects = []
  }
  g.__plImgRects = { ...(g.__plImgRects ?? {}), [page.pageNumber]: rects.length }
  if (rects.length === 0 && extraRegions.length === 0) return []

  const lines: Line[] = []
  // 聚类合并：一幅图常由多个图片对象拼成（如网络结构图的部件、分层条带），
  // 间距 <16pt 的矩形归拢为一个包围盒整裁，否则会碎成十几张碎图
  const clusters: ImgRect[] = rects.map((r) => ({ ...r }))
  let merged = true
  while (merged) {
    merged = false
    outer: for (let a = 0; a < clusters.length; a++) {
      for (let b = a + 1; b < clusters.length; b++) {
        const m = clusters[a]
        const r = clusters[b]
        if (r.x0 <= m.x1 + 28 && r.x1 >= m.x0 - 28 && r.y0 <= m.y1 + 28 && r.y1 >= m.y0 - 16) {
          m.x0 = Math.min(m.x0, r.x0)
          m.x1 = Math.max(m.x1, r.x1)
          m.y0 = Math.min(m.y0, r.y0)
          m.y1 = Math.max(m.y1, r.y1)
          clusters.splice(b, 1)
          merged = true
          break outer
        }
      }
    }
  }

  for (const r of clusters) {
    const w = r.x1 - r.x0
    const h = r.y1 - r.y0
    if (w < 30 || h < 30) continue // 装饰性小图
    if (w * h > viewportW * viewportH * 0.92) continue // 整页背景/水印
    const sx = r.x0 * scale
    const sy = (viewportH - r.y1) * scale
    const sw = w * scale
    const sh = h * scale
    const out = document.createElement('canvas')
    out.width = Math.max(1, Math.floor(sw))
    out.height = Math.max(1, Math.floor(sh))
    const octx = out.getContext('2d')
    if (!octx) continue
    // 白底，避免透明图裁出黑块
    octx.fillStyle = '#fff'
    octx.fillRect(0, 0, out.width, out.height)
    octx.drawImage(canvas, sx, sy, sw, sh, 0, 0, out.width, out.height)
    lines.push({
      page: 0,
      yTop: viewportH - r.y1,
      x0: r.x0,
      x1: r.x1,
      imgRect: { x0: r.x0, y0: viewportH - r.y1, x1: r.x1, y1: viewportH - r.y0 },
      fontSize: 0,
      text: '',
      html: '',
      mathRatio: 0,
      charMathRatio: 0,
      shortFragRatio: 0,
      fragCount: 1,
      wordCount: 0,
      eqNumbered: false,
      image: out.toDataURL('image/jpeg', 0.92)
    })
  }
  // 矢量插图（无 paintImage 算子）：按图注上方的空白区域裁剪，像素裁剪白边。
  // MDPI/Springer/ICLR 的结构图、流程图都是矢量绘制，opList 里没有图片对象。
  for (const reg of extraRegions) {
    const x0 = Math.max(0, reg.x0)
    const x1 = Math.min(viewportW, reg.x1)
    const y0 = Math.max(0, reg.y0)
    const y1 = Math.min(viewportH, reg.y1)
    if (x1 - x0 < 40 || y1 - y0 < 30) continue
    // 与已裁图片矩形大面积重叠 → 已有位图，跳过
    const covered = clusters.some((c) => {
      const ix = Math.max(0, Math.min(c.x1, x1) - Math.max(c.x0, x0))
      const iy = Math.max(0, Math.min(c.y1, y1) - Math.max(c.y0, y0))
      return ix * iy > (x1 - x0) * (y1 - y0) * 0.4
    })
    if (covered) continue
    const sx = x0 * scale
    // extraRegions 用 top-down 坐标（与 ReflowBlock.top 一致），
    // 而图片算子矩形是 bottom-up；这里不能套用图片的翻转公式
    const sy = y0 * scale
    const sw = (x1 - x0) * scale
    const sh = (y1 - y0) * scale
    const out = document.createElement('canvas')
    out.width = Math.max(1, Math.floor(sw))
    out.height = Math.max(1, Math.floor(sh))
    const octx = out.getContext('2d')
    if (!octx) continue
    octx.fillStyle = '#fff'
    octx.fillRect(0, 0, out.width, out.height)
    octx.drawImage(canvas, sx, sy, sw, sh, 0, 0, out.width, out.height)
    // 白边裁剪：找非白像素包围盒
    let ix0 = out.width
    let iy0 = out.height
    let ix1 = -1
    let iy1 = -1
    try {
      const data = octx.getImageData(0, 0, out.width, out.height).data
      for (let y = 0; y < out.height; y++) {
        for (let x = 0; x < out.width; x++) {
          const k = (y * out.width + x) * 4
          if (data[k] < 245 || data[k + 1] < 245 || data[k + 2] < 245) {
            // 屏蔽正文/图注文字区域，只保留矢量绘图/图片像素
            if (reg.mask) {
              const px = x0 + x / scale
              const py = y0 + y / scale
              if (
                reg.mask.some(
                  (m) => px >= m.x0 - 1 && px <= m.x1 + 1 && py >= m.y0 - 1 && py <= m.y1 + 1
                )
              )
                continue
            }
            if (x < ix0) ix0 = x
            if (x > ix1) ix1 = x
            if (y < iy0) iy0 = y
            if (y > iy1) iy1 = y
          }
        }
      }
    } catch (e) {
      continue
    }
    if (ix1 < 0) {
      // 没检测到墨迹时保留整块区域（浅色矢量图），由用户视觉判断
      ix0 = 0
      iy0 = 0
      ix1 = out.width - 1
      iy1 = out.height - 1
    }
    if (ix1 - ix0 < 20 || iy1 - iy0 < 20) continue
    const tw = ix1 - ix0 + 3
    const th = iy1 - iy0 + 3
    const trimmed = document.createElement('canvas')
    trimmed.width = tw
    trimmed.height = th
    const tctx = trimmed.getContext('2d')
    if (!tctx) continue
    tctx.fillStyle = '#fff'
    tctx.fillRect(0, 0, tw, th)
    tctx.drawImage(out, ix0, iy0, tw, th, 0, 0, tw, th)
    const rx0 = x0 + ix0 / scale
    const rx1 = x0 + (ix1 + 1) / scale
    const ry0 = y0 + iy0 / scale
    const ry1 = y0 + (iy1 + 1) / scale
    lines.push({
      page: 0,
      yTop: ry0,
      x0: rx0,
      x1: rx1,
      fontSize: 0,
      text: '',
      html: '',
      mathRatio: 0,
      charMathRatio: 0,
      shortFragRatio: 0,
      fragCount: 1,
      wordCount: 0,
      eqNumbered: false,
      image: trimmed.toDataURL('image/jpeg', 0.92)
    })
  }
  const g2 = globalThis as { __plImgLines?: Record<number, number> }
  g2.__plImgLines = { ...(g2.__plImgLines ?? {}), [page.pageNumber]: lines.length }
  return lines
}

/** 调试导出：单页行重建结果（诊断排版问题用） */
export function debugLinesForPage(page: {
  getTextContent: () => Promise<{ items: unknown[]; styles?: unknown }>
  getViewport: (o: { scale: number }) => { width: number; height: number }
}): Promise<Line[]> {
  return page.getTextContent().then((tc) => {
    const styles = (tc.styles ?? {}) as unknown as FontStyles
    const frags: Frag[] = []
    for (const raw of tc.items as unknown[]) {
      const it = raw as RawTextItem
      if (typeof it.str !== 'string' || !it.str.trim() || !it.transform) continue
      const t = it.transform
      const fontSize = Math.hypot(t[2], t[3]) || Math.hypot(t[0], t[1]) || it.height || 10
      const fam = it.fontName ? styles[it.fontName]?.fontFamily : undefined
      frags.push({
        x: t[4],
        y: t[5],
        w: it.width || 0,
        fontSize,
        text: it.str,
        isMath: isMathFontFamily(fam) || looksLikeMathText(it.str)
      })
    }
    const vp = page.getViewport({ scale: 1 })
    return fragsToLines(frags, vp.height, 0)
  })
}

/** 首页结构：标题 / 作者 / 单位 / 摘要 / 关键词归位。
 *  两种摘要版式：IEEE 式摘要段以 "Abstract—" 开头；ICML/ICLR/CVPR/arXiv 式 "ABSTRACT"
 *  是独立的标签行，下一段才是摘要。此前只认前一种，后一种的论文首页不处理：
 *  标题折行裂成两个 h2、粗体的作者名成了标题、摘要没有角色 */
/** 首页结构：报头、摘要、关键词、标题（含续行）、作者/单位。
 *  首页的块序是阅读序，宽版 front matter（通栏摘要、三栏作者）会让数组序错乱，
 *  判定一律按版面位置（top/left）而不是数组下标 */
function structureFirstPage(blocks: ReflowBlock[], bodySize?: number): void {
  const firstPage = (i: number): boolean => i >= 0 && i < blocks.length && blocks[i].page === 1
  const isLabel = (b: ReflowBlock, re: RegExp): boolean =>
    b.page === 1 && !b.role && (b.kind === 'heading' || b.kind === 'paragraph') && re.test(b.text.trim())
  const textBlocks = (): ReflowBlock[] =>
    blocks
      .filter((b) => b.page === 1 && (b.kind === 'heading' || b.kind === 'paragraph'))
      .sort((a, b) => (a.top ?? 9e9) - (b.top ?? 9e9))
  /** 正文字号：调用方给的全篇统计值；没有时按首页文本块的首行字号（块长加权）取中位数 */
  const body = ((): number => {
    if (bodySize && bodySize > 0) return bodySize
    const fs: number[] = []
    for (const b of blocks) {
      if (b.page !== 1 || b.role || !b.firstFontSize) continue
      if (b.kind !== 'paragraph' && b.kind !== 'heading') continue
      for (let k = 0; k < Math.min(240, b.text.length); k += 20) fs.push(b.firstFontSize)
    }
    return median(fs) || 10
  })()

  // ⓪ 报头（期刊名/卷期/DOI）是元信息：页顶的块自己像报头，或紧下方（55pt 内）跟着一行
  // 小字的卷期/DOI（"SCIENCE CHINA Information Sciences" → "June 2025, Vol. 68, Iss. 6 …"）
  const MASTHEAD_RE =
    /(?:\b(?:vol(?:ume)?\.?\s*\d|no\.\s*\d+|issn|isbn|doi|journal homepage|www\.|https?:\/\/)\b|©|all rights reserved)/i
  {
    const seq = textBlocks()
    for (let i = 0; i < seq.length; i++) {
      const b = seq[i]
      if (b.role || (b.top ?? 999) > 100) continue
      const next = seq.slice(i + 1).find((c) => !c.role)
      const below =
        !!next &&
        (next.top ?? 9e9) - (b.top ?? 0) <= 55 &&
        (next.firstFontSize ?? 99) <= Math.max(8, (b.firstFontSize ?? 10) * 0.8)
      // 页顶单独一个小写词（MDPI 的期刊 logo "sensors"）
      const logo = /^\s*[a-z]+\s*$/.test(b.text)
      if (MASTHEAD_RE.test(b.text) || logo || (below && next && MASTHEAD_RE.test(next.text))) {
        b.role = 'meta'
        if (b.kind === 'heading') b.kind = 'paragraph'
      }
    }
  }

  /** 版面栏目名（"PAPER • OPEN ACCESS"、"RESEARCH"、"ORIGINAL ARTICLE"）：去掉非字母后
   *  只剩这几个词的短块 */
  const junkLabel = (t: string): boolean =>
    t.trim().length <= 40 &&
    /^(?:(?:paper|research|article|review|original|openaccess|full|short|rapid|communication|letter|editorial|erratum|correction|preprint|highlights|abstract|keywords|indexterms|contents|articletype|specialtopic)+|journalpreproof)$/.test(
      t.toLowerCase().replace(/[^a-z]/g, '')
    )
  /** 像作者行/单位行（邮箱、校名、带上下标编号的人名、"甲, 乙, 丙" 式名单） */
  const authorLike = (t: string): boolean =>
    /@/.test(t) ||
    /\b(?:university|institute|department|college|school|laboratory|academy|univ\b|corporation|corp\b|gmbh|inc\b|ltd\b|research center|centre)\b/i.test(t) ||
    /大学|学院|研究院|研究所|实验室/.test(t) ||
    (/[·•]/.test(t) && /\d/.test(t)) ||
    (t.match(/\b[A-Z][a-z]+ (?:[A-Z][a-z]+|[A-Z]{2,})\d*[*,*&]/g) ?? []).length >= 2 ||
    ((t.match(/[A-Z][a-z]+ [A-Z][a-z]+\b/g) ?? []).length >= 3 && (t.match(/,/g) ?? []).length >= 2)

  // Elsevier "Journal Pre-proof" 封面页：整页都是元信息——"Journal Pre-proof" 下面的第一段是论文题，
  // 紧跟着的作者行是作者，其余（含 "Reference:" 之类被当成参考文献条目的）一律归为 meta
  {
    const seq = textBlocks()
    const mark = seq.find((b) => /^journal pre-proof$/i.test(b.text.trim()))
    if (mark) {
      const head = seq
        .filter((b) => b !== mark && (b.top ?? 9e9) > (mark.top ?? 0))
        .sort((a, b) => (a.top ?? 0) - (b.top ?? 0))
      const t = head.find((b) => b.text.trim().split(/\s+/).length >= 3)
      if (t) {
        t.role = 'title'
        t.kind = 'heading'
        t.level = 1
        const next = head.find((b) => (b.top ?? 9e9) > (t.top ?? 0))
        if (next && authorLike(next.text)) next.role = 'authors'
      }
      for (const b of seq) {
        if (b === t || b.role === 'authors') continue
        b.role = 'meta'
        b.kind = 'paragraph'
      }
      return
    }
  }

  /** 首页第一个正文章节标题（"1 Introduction" / "I. INTRODUCTION" / "引言"）的行顶：
   * 摘要、关键词只可能排在它之前 */
  const firstSectionTop = ((): number => {
    const h = textBlocks().find(
      (b) =>
        b.kind === 'heading' &&
        b.top !== undefined &&
        b.text.trim().length < 80 &&
        !/^(?:abstract|keywords|index terms|摘要|关键词)/i.test(b.text.trim()) &&
        (SECTION_HEADING_RE.test(b.text.trim()) || /^(?:引言|绪论|前言)/.test(b.text.trim()))
    )
    return h?.top ?? Number.POSITIVE_INFINITY
  })()
  /** 行首标签在富文本里是否带强调（<b>Abstract</b>、<i>Keywords:</i>） */
  const emphLabel = (html: string | undefined): boolean => /^<(?:b|i|em|strong)(?:\s[^>]*)?>/.test((html ?? '').trimStart())

  // ① 行内式摘要（标签与正文同在一行、同一个块："Abstract—…"、"Abstract: …"、"摘要：…"）：
  // 整块就是摘要，标签留在段内——Scholaread 只在标签独占一行时才出 "Abstract" 标题
  let absIdx = -1
  for (let j = 0; j < blocks.length; j++) {
    const b = blocks[j]
    if (b.page !== 1 || b.role || b.kind !== 'paragraph') continue
    if (b.text.length < 150 || (b.top ?? 999) > firstSectionTop) continue
    if (
      /^\s*(?:abstract|摘要)\s*[:：.．—–-]\s*\S/i.test(b.text) ||
      /^\s*<[^>]+>\s*(?:abstract|摘要)\s*(?:<\/[^>]+>\s*)*\S/i.test(b.html ?? '')
    ) {
      absIdx = j
      break
    }
  }
  // ② 独立标签 "Abstract"（独占一行）：标签右侧同一行的段落并回标签（Scholaread 记作同一段），
  // 否则标签出二级标题、其下 60pt 内最靠上的无角色段落是摘要正文
  let labelIdx = -1
  if (absIdx === -1) {
    labelIdx = blocks.findIndex(
      (b) =>
        b.page === 1 &&
        !b.role &&
        (b.kind === 'heading' || b.kind === 'paragraph') &&
        (b.text ?? '').length <= 40 &&
        /^(?:abstract|a\s*b\s*s\s*t\s*r\s*a\s*c\s*t|摘要)$/i.test(b.text.trim())
    )
    if (labelIdx >= 0) {
      const lb = blocks[labelIdx]
      const lbTop = lb.top ?? 0
      const cands = blocks
        .map((b, j) => ({ b, j }))
        .filter(
          ({ b, j }) =>
            j !== labelIdx &&
            firstPage(j) &&
            b.kind === 'paragraph' &&
            !b.role &&
            b.top !== undefined &&
            ((Math.abs(b.top - lbTop) <= 4 && (b.left ?? 0) >= (lb.right ?? lb.left ?? 0) - 2) ||
              (b.top >= lbTop + 1 && b.top - lbTop <= 60))
        )
        .sort((a, c) => a.b.top! - c.b.top! || (a.b.left ?? 0) - (c.b.left ?? 0))
      // 并排的两个框（Eksp：左 Highlights、右 Abstract）里，标签下方 60pt 内两侧的段落都是候选：
      // 有跟标签横向对齐（行首在同一竖线上，或横跨标签所在位置）的就只认它们
      const aligned = cands.filter(
        ({ b }) =>
          Math.abs((b.left ?? 0) - (lb.left ?? 0)) <= 40 ||
          ((b.left ?? 0) <= (lb.left ?? 0) && (b.right ?? 0) >= (lb.right ?? 0))
      )
      const pick = aligned.length > 0 ? aligned : cands
      if (pick.length > 0) {
        const c = pick[0]
        // 标签与正文同在一行（Science China："Abstract" 占左栏、正文从右侧起、回行到标签下方）：
        // 并成一段，标签留在段内
        if (Math.abs((c.b.top ?? 0) - lbTop) <= 4 && (c.b.left ?? 0) >= (lb.right ?? lb.left ?? 0) - 2) {
          c.b.text = `${lb.text.trim()} ${c.b.text.trimStart()}`.replace(/\s+/g, ' ')
          c.b.html = `${lb.html ?? lb.text} ${(c.b.html ?? c.b.text).trimStart()}`
          blocks.splice(labelIdx, 1)
          absIdx = c.j > labelIdx ? c.j - 1 : c.j
          labelIdx = -1
        } else absIdx = c.j
      }
    }
  }
  if (absIdx >= 0) blocks[absIdx].role = 'abstract'
  if (labelIdx >= 0 && labelIdx !== absIdx && blocks[labelIdx].kind !== 'heading') {
    blocks[labelIdx].kind = 'heading'
    blocks[labelIdx].level = 2
  }
  const absTop = Math.min(
    absIdx >= 0 ? blocks[absIdx].top ?? Number.POSITIVE_INFINITY : Number.POSITIVE_INFINITY,
    labelIdx >= 0 ? blocks[labelIdx].top ?? Number.POSITIVE_INFINITY : Number.POSITIVE_INFINITY
  )

  // ③ 关键词：行内标签（"Index Terms—"、"Keywords: a; b; c"、"关键词：…"、Eksp 的
  // "Keywords" 标签 + 小写开头的词条段），或独立标签行之下的段落。只看版面位置在摘要
  // 附近（摘要上方 400pt 到第一个章节标题之间）的块
  {
    const markKeywordLabel = (b: ReflowBlock): void => {
      if (b.kind !== 'heading') {
        b.kind = 'heading'
        b.level = 2
      }
    }
    const paras = blocks.map((b, j) => ({ b, j })).filter(({ b }) => firstPage(0) && b.page === 1 && b.top !== undefined)
    const ordered = [...paras].sort((a, c) => (a.b.top ?? 0) - (c.b.top ?? 0) || (a.b.left ?? 0) - (c.b.left ?? 0))
    for (const { b, j } of ordered) {
      if (b.role || (b.top ?? 0) < absTop - 400 || (b.top ?? 0) > firstSectionTop) continue
      if (b.kind !== 'paragraph' && b.kind !== 'heading') continue
      const bt = b.text.trim()
      // "Keywords explainable adaptive anomaly detection, …"：标签与词条同行、无冒号
      // 标签与词条同行：标签留在段内（Scholaread 记作 "Keywords Modelica · …"），只派角色
      if (/^(?:keywords|index terms)\s+[a-z]/i.test(bt)) {
        b.role = 'keywords'
        b.kind = 'paragraph'
        b.level = undefined
        break
      }
      if (/^(?:index terms|keywords)\s*[—–-]/i.test(bt)) {
        b.role = 'keywords'
        break
      }
      const km = /^(?:keywords?|index terms|关键词)\s*([:：.．—–-]?)\s*/i.exec(bt)
      if (km && bt.length <= 600) {
        const rest = bt.slice(km[0].length)
        const seps = (rest.match(/[;；,，·]/g) ?? []).length
        if (rest.length >= 8 && (seps >= 2 || !!km[1] || emphLabel(b.html))) {
          b.role = 'keywords'
          // 行尾粘上的 DOI（Springer 关键词行右侧的链接）
          b.text = bt.replace(/\s*https?:\/\/\S+\s*$/, '').trim()
          b.html = (b.html ?? b.text).replace(/\s*(?:<[^>]+>\s*)*https?:\/\/\S+\s*(?:<\/[^>]+>\s*)*$/, '')
          b.kind = 'paragraph'
          b.level = undefined
          break
        }
      }
      // 独立标签行（"Keywords" / "CCS Concepts"）：其下（同行右侧，或 80pt 内、横向对齐处）
      // 最靠上的无角色段落是关键词；"Highlights" 只是栏目名——标成标题后继续找后面的 Keywords 标签
      // （它排在 Keywords 上方，原先在这里 break，Keywords 标签就轮不到处理）
      if (/^highlights$/i.test(bt)) {
        markKeywordLabel(b)
        continue
      }
      if (/^(?:keywords|index terms|ccs concepts)$/i.test(bt)) {
        markKeywordLabel(b)
        {
          const below = ordered
            .filter(
              ({ b: c, j: jc }) =>
                jc !== j &&
                !c.role &&
                c.kind === 'paragraph' &&
                ((Math.abs((c.top ?? 0) - (b.top ?? 0)) <= 4 && (c.left ?? 0) >= (b.left ?? 0) + 8) ||
                  ((c.top ?? 0) >= (b.top ?? 0) + 1 &&
                    (c.top ?? 0) - (b.top ?? 0) <= 80 &&
                    Math.abs((c.left ?? 0) - (b.left ?? 0)) <= 60))
            )
            .sort((a, c) => (a.b.top ?? 0) - (c.b.top ?? 0))[0]
          if (below && Math.abs((below.b.top ?? 0) - (b.top ?? 0)) <= 4 && (below.b.left ?? 0) >= (b.left ?? 0) + 8) {
            // 标签与词条同在一行：并成一段，标签留在段内
            below.b.text = `${bt} ${below.b.text.trimStart()}`.replace(/\s+/g, ' ')
            below.b.html = `${b.html ?? bt} ${(below.b.html ?? below.b.text).trimStart()}`
            below.b.role = 'keywords'
            const bi = blocks.indexOf(b)
            if (bi >= 0) {
              blocks.splice(bi, 1)
              if (below.j > bi) below.j--
            }
            break
          }
          if (below) {
            below.b.role = 'keywords'
            // CCS Concepts 之后常还有 "Keywords" 标签 + 段落
            const k2 = ordered.find(
              ({ b: c, j: jc }) =>
                jc !== j &&
                jc !== below.j &&
                !c.role &&
                (c.top ?? 0) > (b.top ?? 0) &&
                (c.top ?? 0) - (b.top ?? 0) <= 200 &&
                isLabel(c, /^(?:keywords|index terms)$/i)
            )
            if (k2) {
              markKeywordLabel(k2.b)
              const k3 = ordered
                .filter(
                  ({ b: c, j: jc }) =>
                    jc !== k2.j &&
                    !c.role &&
                    c.kind === 'paragraph' &&
                    (c.top ?? 0) >= (k2.b.top ?? 0) + 1 &&
                    (c.top ?? 0) - (k2.b.top ?? 0) <= 80
                )
                .sort((a, c) => (a.b.top ?? 0) - (c.b.top ?? 0))[0]
              if (k3) k3.b.role = 'keywords'
            }
          }
        }
        break
      }
    }
  }

  // ④ 标题：摘要之上（找不到摘要时取页面上部）字号最大的标题块；标题行只有行首词粗体
  //（带编号）或字重不变时会落成段落，字号明显大于正文且不像作者/单位的段落也是候选。
  // 报头、版面栏目名、章节标题都不算
  const inTitleBand = (b: ReflowBlock): boolean =>
    b.top !== undefined && (absIdx >= 0 ? b.top < absTop - 2 : b.top < 340)
  // 页边竖排的水印/标签（arXiv 编号、"Received …"）：横向只有二三十点宽，却排了几十个字符。
  // ARTICLE INFO 框里的条目、"Communicated by …" 这类旁注
  const SIDE_NOTE_RE = /^(?:article history|communicated by|keywords?\s*[:：]|index terms\s*[:：])/i
  const sideways = (b: ReflowBlock): boolean =>
    /^arxiv:\d/i.test(b.text.trim()) ||
    ((b.right ?? 999) - (b.left ?? 0) < Math.min(60, b.text.length * (b.firstFontSize ?? 10) * 0.12) &&
      b.text.trim().length > 12)
  {
    const pool = blocks
      .filter(
        (b, j) =>
          firstPage(j) &&
          !b.role &&
          !sideways(b) &&
          inTitleBand(b) &&
          b.text.trim().length >= 6 &&
          !junkLabel(b.text) &&
          !isCaptionText(b.text) &&
          !authorLike(b.text) &&
          !SIDE_NOTE_RE.test(b.text) &&
          (b.kind === 'heading' || (b.firstFontSize ?? 0) >= body * 1.25)
      )
      .filter((b) => absIdx >= 0 || !isSectionHeadingText(b.text))
      .sort(
        (a, b) =>
          (b.firstFontSize ?? 0) - (a.firstFontSize ?? 0) ||
          (b.kind === 'heading' ? 0 : 1) - (a.kind === 'heading' ? 0 : 1) ||
          (a.top ?? 0) - (b.top ?? 0)
      )
    let title: ReflowBlock | undefined
    if (pool.length > 0) {
      const fs = pool[0].firstFontSize ?? 0
      title = pool.find((b) => Math.abs((b.firstFontSize ?? 0) - fs) <= Math.max(1.5, fs * 0.08))
      // 字号没到 1.25 倍正文的"标题"多半是作者名/栏目标题
      if (title && (title.firstFontSize ?? 0) < body * 1.25) title = undefined
      // 有摘要时退一步：摘要之上最靠上的标题块（字号只比正文大一点的论文题，如 14pt 对 12pt 正文）
      if (!title) {
        title = pool
          .filter((b) => b.kind === 'heading' && ((b.firstFontSize ?? 0) >= body * 1.08 || !!b.bold))
          .sort((a, b) => (a.top ?? 0) - (b.top ?? 0))[0]
      }
    }
    if (title) {
      title.kind = 'heading'
      title.level = 1
      title.role = 'title'
      // 续行：紧接在标题末行之下（≤2.2 字高）、同字号（±8%）、不是作者/单位/章节标题的块。
      // 按版面位置找，不看数组序：居中排的续行会被阅读序排到别处
      const fsT = title.firstFontSize ?? 12
      const linePart = (b: ReflowBlock, j: number): boolean =>
        firstPage(j) &&
        b !== title &&
        !b.role &&
        (b.kind === 'heading' || b.kind === 'paragraph') &&
        !sideways(b) &&
        Math.abs((b.firstFontSize ?? 0) - fsT) <= Math.max(1.5, fsT * 0.08) &&
        b.text.trim().length > 0 &&
        b.text.trim().length <= 160 &&
        !/[.!?:;]["'”’)\]]*$/.test(b.text.trim()) &&
        !isSectionHeadingText(b.text) &&
        !junkLabel(b.text) &&
        !authorLike(b.text) &&
        // 标题块整体粗体时，常规字重的续行必须以小写或介词/连词起头（否则像作者行）
        (!title.bold || !!b.bold || /^(?:[a-z]|for\b|of\b|and\b|with\b|via\b|based\b|using\b|on\b|in\b|from\b|to\b|by\b)/i.test(b.text.trim()))
      // 上接：两行标题按"标题块优先、再按位置"挑中了下面一行时，上面一行落在标题上方——
      // 与标题首行行距 ≤0.7 字高（同一段的行距）的块并到标题前面
      for (let pass = 0; pass < 3; pass++) {
        const cand = blocks
          .filter(
            (b, j) =>
              linePart(b, j) &&
              b.bottom !== undefined &&
              title.top !== undefined &&
              title.top - b.bottom >= -3 &&
              title.top - b.bottom <= fsT * 0.7 &&
              !SIDE_NOTE_RE.test(b.text)
          )
          .sort((a, b) => (b.bottom ?? 0) - (a.bottom ?? 0))[0]
        if (!cand) break
        title.text = `${cand.text} ${title.text}`.replace(/\s+/g, ' ').trim()
        title.html = `${cand.html ?? cand.text} ${title.html ?? title.text}`
        if (title.left !== undefined && cand.left !== undefined && Math.abs(cand.left - title.left) > 6) title.align = 'center'
        if (title.lastTop === undefined) title.lastTop = title.top
        title.top = cand.top
        title.left = Math.min(title.left ?? cand.left ?? 0, cand.left ?? 0)
        title.right = Math.max(title.right ?? cand.right ?? 0, cand.right ?? 0)
        blocks.splice(blocks.indexOf(cand), 1)
      }
      for (let pass = 0; pass < 4; pass++) {
        const lastTop = title.lastTop ?? title.top ?? 0
        const cand = blocks
          .filter(
            (b, j) =>
              linePart(b, j) &&
              b.top !== undefined &&
              b.top > lastTop &&
              b.top - lastTop <= fsT * 2.2
          )
          .sort((a, b) => (a.top ?? 0) - (b.top ?? 0))[0]
        if (!cand) break
        title.text = `${title.text} ${cand.text}`.replace(/\s+/g, ' ').trim()
        title.html = `${title.html ?? title.text} ${cand.html ?? cand.text}`
        if (title.left !== undefined && cand.left !== undefined && Math.abs(cand.left - title.left) > 6) title.align = 'center'
        title.lastTop = cand.top
        title.bottom = cand.bottom ?? cand.top
        title.right = Math.max(title.right ?? cand.right ?? 0, cand.right ?? 0)
        blocks.splice(blocks.indexOf(cand), 1)
      }
    }
  }
  // ⑤ 标题与摘要之间（同在摘要标签上方）的块 → 作者名 / 单位机构 / 邮箱（粗体的作者名同时
  // 降回段落）。找不到摘要时不派角色：标题之下可能是封面信息，没有可靠的界线
  const AFFILIATION_RE =
    /university|institute|department|college|laboratory|school of|dept\.|academy|research cent(?:er|re)|ministry of|key lab|@[a-z0-9.-]+\.(com|edu|cn|org)|\b(?:beijing|shanghai|nanjing|xi'?an|wuhan|changsha|harbin|hangzhou|hunan|guangdong|china)\b|中国|大学|学院|研究院|实验室/i
  const hasAbstract = blocks.some((b) => b.role === 'abstract')
  const titleBlk = blocks.find((b) => b.role === 'title')
  const titleBottom = titleBlk ? (titleBlk.lastTop ?? titleBlk.top ?? 0) + (titleBlk.firstFontSize ?? 12) * 1.2 : 0
  // 首页页底的出版信息（Elsevier："Received …; Accepted …"、"Available online …"、
  // "0951-8320/© 2026 Elsevier Ltd. All rights are reserved…"）是小字、位置在摘要下方：
  // 不先标掉的话，mergePageBoundaryParagraphs 会把 "Available online …" 当成跨页续段并进第 2 页首段
  for (const b of blocks) {
    if (b.page !== 1 || b.role || b.kind !== 'paragraph' || (b.firstFontSize ?? 99) > body * 0.95) continue
    // 门槛到 0.95：Elsevier 的日期行是正文字号的九成（正文 8pt、日期行 7.2pt）。
    // 通讯作者/邮箱/doi 行同理标成 meta：它们是第 1 页最后一批无角色的段落，
    // 不标的话跨页续接会把第 2 页首段并到 "E-mail address: …" 后面
    const t = b.text.trim()
    if (
      t.length <= 400 &&
      (/^(?:received|revised|accepted|available online|published online)\b/i.test(t) ||
        /^©|all rights (?:are )?reserved|\d{4}-\d{3}[0-9Xx]\/©/i.test(t) ||
        /^(?:e-?mail address|https?:\/\/(?:dx\.)?doi\.org\/|doi\s*:\s*10\.|\*?\s*corresponding (?:author|to)\b)/i.test(t))
    )
      b.role = 'meta'
  }
  if (hasAbstract) {
    for (const b of blocks) {
      if (b.page !== 1 || b.role || (b.kind !== 'paragraph' && b.kind !== 'heading')) continue
      if (b.top === undefined) continue
      // 只按版面位置判定：摘要下方的版权/页脚块、摘要旁边的栏目标签（Highlights）即使
      // 数组序在前，也不是作者
      if (b.top > absTop - 2 || b.top < titleBottom - 5) continue
      // 页边竖排的 arXiv 水印（"arXiv:2412.01218v1 [cs.AI] 2 Dec 2024"，贴左页边）是元信息；
      // 投稿/录用日期行、"Academic Editor: …" 同理
      const datesOrEditor =
        (/^(?:received|revised|accepted|published|available online)\b/i.test(b.text) ||
          /(?:received|accepted|published)(?:\s*\d{1,2}\s+\w+\s+\d{4}|[:：]|\s+online)/i.test(b.text)) &&
        b.text.length < 320
      if (
        /^arxiv:/i.test(b.text) ||
        datesOrEditor ||
        /^(?:academic |associate |guest |handling )?editor\b/i.test(b.text) ||
        (/^©|all rights reserved|licensed use|doi\b|https?:\/\//i.test(b.text) && !AFFILIATION_RE.test(b.text))
      ) {
        b.role = 'meta'
      } else if (AFFILIATION_RE.test(b.text) && !/member, ieee/i.test(b.text)) {
        b.role = 'affiliation'
      } else {
        b.role = 'authors'
      }
      if (b.kind === 'heading') b.kind = 'paragraph'
    }
  }
}

/** Elsevier 首页模板：期刊报头 → meta、标题/作者/单位/关键词/摘要归位。
 *  版式（Reliability Engineering and System Safety 等）：
 *    [报头: 期刊名/卷期/Contents lists/homepage]
 *    标题（左对齐、最大字号）
 *    作者（含逗号，字号 ~0.75×标题）
 *    单位（含 university/school…）
 *    ARTICLE INFO | ABSTRACT（左关键词 / 右摘要）
 *    1. Introduction … */
function fixElsevierFirstPage(blocks: ReflowBlock[]): void {
  const p1 = blocks.filter((b) => b.page === 1 && b.kind !== 'formula' || (b.page === 1 && b.text.trim().length > 0))
  // 按版面上→下排序做判定（数组顺序是阅读序，首页区域是错乱的）
  const byTop = [...p1].sort((a, b) => (a.top ?? 9e9) - (b.top ?? 9e9))
  const MAST =
    /ScienceDirect|journal homepage|Contents lists|Reliability Engineering|VOL\.?\s*\d+|ISSN|www\.elsevier|l\/locate/i
  for (const b of byTop) if (MAST.test(b.text)) b.role = 'meta'

  let maxFs = 0
  for (const b of byTop) if (!b.role && b.firstFontSize) maxFs = Math.max(maxFs, b.firstFontSize)
  // structureFirstPage 已认出标题时沿用它：它带着角色不参与下面的挑选，maxFs 会落到
  // 作者行的字号，作者行被当成标题、右栏摘要被当成作者（Journal of Process Control 首页）
  const prevTitle = byTop.find((b) => b.role === 'title' && b.kind !== 'formula')
  if (prevTitle?.firstFontSize) maxFs = Math.max(maxFs, prevTitle.firstFontSize)

  // 页顶报头行之间/紧下方的期刊名横幅（"Mechanical Systems and Signal Processing"，
  // 粗体居中、字号不小于论文标题）不参与论文标题的挑选；没有别的候选时才兜底
  const mastTops = byTop.filter((b) => b.role === 'meta' && (b.top ?? 9e9) <= 130).map((b) => b.top ?? 0)
  const inBanner = (b: ReflowBlock): boolean =>
    mastTops.length > 0 && (b.top ?? 9e9) >= Math.min(...mastTops) - 2 && (b.top ?? 9e9) <= Math.max(...mastTops) + 30
  // 标题：最大字号 + 靠左，且必须是「最靠上的那个」
  const titlePick = (b: ReflowBlock): boolean =>
    !b.role && b.kind !== 'formula' && (b.firstFontSize ?? 0) >= maxFs - 2 && (b.left ?? 999) <= 70
  const title = prevTitle ?? byTop.find((b) => titlePick(b) && !inBanner(b)) ?? byTop.find(titlePick)
  if (title) {
    title.kind = 'heading'
    title.level = 1
    title.role = 'title'
    // 续行：紧跟其后、字号相近、小写开头
    for (let pass = 0; pass < 3; pass++) {
      const tail = byTop.find(
        (n) =>
          n !== title &&
          n.page === 1 &&
          !n.role &&
          n.kind !== 'formula' &&
          /^[a-z]/.test(n.text.trim()) &&
          Math.abs((n.firstFontSize ?? 0) - (title.firstFontSize ?? 0)) <= Math.max(3, maxFs * 0.2) &&
          (n.top ?? 0) > (title.top ?? 0) &&
          (n.top ?? 0) - (title.top ?? 0) <= maxFs * 4
      )
      if (!tail) break
      title.text = `${title.text} ${tail.text}`.replace(/\s+/g, ' ')
      title.html = `${title.html ?? title.text} ${tail.html ?? tail.text}`
      const k = blocks.indexOf(tail)
      if (k >= 0) blocks.splice(k, 1)
      const t = byTop.indexOf(tail)
      if (t >= 0) byTop.splice(t, 1)
    }
  }

  const afterTitle = (b: ReflowBlock): boolean =>
    !title || (b.top ?? 0) > (title.top ?? 0)

  // 作者：标题之后、字号 0.55–0.9×标题、含多个逗号、非单位，且在摘要/关键词/第一个章节标题
  // 上方。真正的作者行已被 structureFirstPage 派过角色，不限位置的话会挑中 Introduction 里
  // 第一个带两个逗号的段落（Measurement 的 M2FN），首页重排还把它挪到摘要前面
  const frontLimit = Math.min(
    ...p1
      .filter(
        (b) =>
          b.role === 'abstract' ||
          b.role === 'keywords' ||
          (b.kind === 'heading' && b !== title && (b.top ?? 9e9) > (title?.top ?? 0))
      )
      .map((b) => b.top ?? 9e9)
  )
  const authors = byTop.find(
    (b) =>
      !b.role &&
      b.kind !== 'formula' &&
      (b.firstFontSize ?? 0) >= maxFs * 0.55 &&
      (b.firstFontSize ?? 0) <= maxFs * 0.9 &&
      (b.text.match(/,/g) ?? []).length >= 2 &&
      !/university|college|school of|institute|academy|department/i.test(b.text) &&
      afterTitle(b) &&
      (b.top ?? 9e9) < frontLimit
  )
  if (authors) authors.role = 'authors'

  // 版面标签（"A B S T R A C T" / "A R T I C L E I N F O"）是字母间隔的
  // 排版装饰，常与关键词块粘在一起：下面几处判定都先按剥掉标签后的文字算
  const SPACED_LABEL = /(?:A\s+B\s+S\s+T\s+R\s+A\s+C\s*T|A\s+R\s+T\s+I\s+C\s+L\s+E\s+I\s+N\s+F\s+O)/gi
  const stripSpacedLabel = (t: string): string => t.replace(SPACED_LABEL, ' ').replace(/\s+/g, ' ').trim()

  // 单位。只认不含摘要口吻的短块：摘要正文里也有 "University"（"…Case Western Reserve
  // University (CWRU) bearing data…"），页脚的缩略语表里也有——以前都被判成单位
  for (const b of byTop) {
    if (b.role || b.kind === 'formula') continue
    const t = b.text.trim()
    if (
      /university|college|school of|institute|academy|科研|大学|学院/i.test(t) &&
      t.length <= 350 &&
      !/^abbreviations?\s*[:：]/i.test(t)
    )
      b.role = 'affiliation'
  }
  // 单位续行（"Province, China" 之类的短尾行）。"Communicated by …"、通讯作者/邮箱行、
  // 下载/版权声明也是单位下方的无角色短块，不是地址的尾行
  const NOT_AFF_TAIL =
    /^(?:communicated|corresponding|e-?mail|tel|fax|phone|present|also|deceased|retired|these |current|permanent|guest|associate|academic|editor|received|accepted|available|published|downloaded|authorized)\b|^[^\w\s]|@|https?:|doi\.org/i
  {
    const affs = byTop.filter((b) => b.role === 'affiliation')
    for (const a of affs) {
      for (let pass = 0; pass < 3; pass++) {
        const nxt = byTop.find(
          (n) =>
            !n.role &&
            n.page === 1 &&
            n.kind === 'paragraph' &&
            n.text.trim().length <= 60 &&
            !NOT_AFF_TAIL.test(stripSpacedLabel(n.text)) &&
            (n.top ?? 0) > (a.top ?? 0) &&
            (n.top ?? 0) - (a.top ?? 0) < 80 &&
            !/introduction|abstract|keywords/i.test(n.text)
        )
        if (!nxt) break
        a.text = `${a.text} ${nxt.text}`.replace(/\s+/g, ' ').trim()
        a.html = `${a.html ?? a.text} ${nxt.html ?? nxt.text}`
        const k = blocks.indexOf(nxt)
        if (k >= 0) blocks.splice(k, 1)
        const t = byTop.indexOf(nxt)
        if (t >= 0) byTop.splice(t, 1)
      }
    }
  }

  // "A R T I C L E I N F O | A B S T R A C T" 左右两栏版式：摘要在右栏，收稿日期、
  // 数据集链接在左栏（与论文标题同一起始 x），页脚的通讯作者/版权行也在左侧。拼摘要时只取
  // 起始位置在标题右侧 20pt 之外的块——左栏信息和页脚行不能再并进摘要。
  // 只有 ABSTRACT 标签、标签居中排在通栏摘要上方的版式不受影响
  const twoColFront =
    title !== undefined &&
    title.left !== undefined &&
    p1.some((b) => /A\s+R\s+T\s+I\s+C\s+L\s+E\s+I\s+N\s+F\s+O/i.test(b.text))
  const absMinLeft = twoColFront ? title.left! + 20 : undefined
  for (const b of [...p1]) {
    if (!SPACED_LABEL.test(b.text)) continue
    SPACED_LABEL.lastIndex = 0
    b.text = b.text.replace(SPACED_LABEL, ' ').replace(/\s+/g, ' ').trim()
    b.html = b.text
    if (!b.text) {
      const k = blocks.indexOf(b)
      if (k >= 0) blocks.splice(k, 1)
    }
  }

  // 关键词（去掉 "Keywords:" 标签）
  const kw = byTop.find((b) => !b.role && /^keywords\s*[:：]/i.test(b.text.trim()))
  if (kw) {
    kw.role = 'keywords'
    kw.text = kw.text.replace(/^keywords\s*[:：]\s*/i, '').trim()
    kw.html = kw.text
  }

  // 摘要：把 Introduction 之前、未被派角色的段落按版面顺序拼成一段
  // （Elsevier 摘要常被分成多块；逐块挑选会只取到碎片）
  const introBlk = blocks.find(
    (b) => b.page === 1 && b.kind === 'heading' && /^1\.?\s+introduction/i.test(b.text)
  )
  const introTop = introBlk?.top ?? 9e9
  const cand = blocks.filter(
    (b) =>
      b.page === 1 &&
      !b.role &&
      b.kind === 'paragraph' &&
      (b.top ?? 9e9) < introTop &&
      // 左右两栏版式只取标题右侧的那一栏（见 twoColFront）
      (absMinLeft === undefined || b.left === undefined || b.left >= absMinLeft) &&
      !/A\s*B\s*S\s*T\s*R\s*A\s*C\s*T/i.test(b.text.trim().slice(0, 40)) &&
      !/^keywords(?![A-Za-z])/i.test(b.text.trim())
  )
  const anchor = cand
    .filter((b) => b.text.trim().length >= 60)
    .sort((a, b) => (a.top ?? 0) - (b.top ?? 0))[0]
  // 摘要的末行常因过短（"diagnosis."）被归到窄行组、排到关键词之后；
  // 同 x 带内的小块也要并回摘要，否则摘要尾巴丢字
  const absLeft = anchor?.left
  const parts = anchor
    ? cand
        .filter(
          (b) =>
            b === anchor ||
            b.text.trim().length >= 60 ||
            (absLeft !== undefined &&
              b.left !== undefined &&
              Math.abs(b.left - absLeft) <= 8 &&
              (b.top ?? 0) >= (anchor.top ?? 0) - 6)
        )
        .sort((a, b) => (a.top ?? 0) - (b.top ?? 0))
    : []
  if (parts.length > 0) {
    const abs = parts[0]
    for (const p of parts.slice(1)) {
      const prevT = abs.text.trim()
      const curT = p.text.trim()
      abs.text = /-$/.test(prevT) ? `${prevT.slice(0, -1)}${curT}` : `${prevT} ${curT}`
      abs.html = `${abs.html ?? prevT} ${p.html ?? curT}`
      const k = blocks.indexOf(p)
      if (k >= 0) blocks.splice(k, 1)
    }
    abs.role = 'abstract'
  }
  // 去掉 "A B S T R A C T" 这类字母间隔的版面标签块
  for (let i = blocks.length - 1; i >= 0; i--) {
    const b = blocks[i]
    if (b.page !== 1) continue
    const t = b.text.trim()
    if (t.length <= 30 && /^(?:[A-Z]\s+){3,}[A-Z]$/.test(t)) blocks.splice(i, 1)
  }

  // 页 1 重排：title → authors → affiliation → keywords → abstract → 其它 → meta
  const rank = (b: ReflowBlock): number =>
    b.role === 'title'
      ? 0
      : b.role === 'authors'
        ? 1
        : b.role === 'affiliation'
          ? 2
          : b.role === 'keywords'
            ? 3
            : b.role === 'abstract'
              ? 4
              : b.role === 'meta'
                ? 9
                : 5
  const firstIdx = blocks.findIndex((b) => b.page === 1)
  if (firstIdx < 0) return
  let lastIdx = firstIdx
  while (lastIdx + 1 < blocks.length && blocks[lastIdx + 1].page === 1) lastIdx++
  const page1 = blocks.slice(firstIdx, lastIdx + 1)
  // 前言块（已派角色）按版面上下排；正文块保持阅读序——按 top 排会把右栏首段
  // （行顶比左栏首行高半行）排到左栏段落前面，"…tasks. Chang" 和右栏顶的
  // "es in market demands…" 在数组里隔着别的段落，续接接不上
  const ordered = page1
    .map((b, i) => ({ b, i }))
    .sort(
      (x, y) =>
        rank(x.b) - rank(y.b) ||
        (rank(x.b) >= 5 ? x.i - y.i : (x.b.top ?? 0) - (y.b.top ?? 0)) ||
        x.i - y.i
    )
    .map((x) => x.b)
  blocks.splice(firstIdx, page1.length, ...ordered)
}

/** 吸收紧贴公式裁图的小碎片（分子/分母/上标被拆成独立段）：
 *  例如 MDPI 的 softmax 公式分子 "ezj" 落在裁图 y0 之上，文字单独成段、
 *  裁图又被切掉分子。把矩形扩到碎片并删除该段。 */
function absorbFormulaFragments(blocks: ReflowBlock[], bodySize: number): void {
  for (let i = blocks.length - 1; i >= 0; i--) {
    const f = blocks[i]
    if (f.kind !== 'formula' || !f.rect) continue
    for (const dir of [-1, 1]) {
      const j = i + dir
      const n = blocks[j]
      if (!n || n.page !== f.page || n.kind !== 'paragraph' || n.role) continue
      const t = n.text.trim()
      if (t.length === 0 || t.length > 10 || /\s/.test(t)) continue
      if ((n.firstFontSize ?? bodySize) > bodySize * 1.6) continue
      const overlap =
        Math.min(f.rect.x1, (n.left ?? f.rect.x0) + 12) - Math.max(f.rect.x0, n.left ?? f.rect.x0)
      if (overlap <= 0) continue
      const top = n.top ?? f.top ?? 0
      const bottom = top + (n.firstFontSize ?? bodySize)
      const nearY =
        (top >= f.rect.y0 - bodySize * 2 && top <= f.rect.y1 + bodySize * 0.5) ||
        (bottom >= f.rect.y0 - bodySize * 0.5 && bottom <= f.rect.y1 + bodySize * 2)
      if (!nearY) continue
      f.rect = {
        x0: Math.min(f.rect.x0, n.left ?? f.rect.x0),
        x1: Math.max(f.rect.x1, (n.left ?? f.rect.x0) + 12),
        y0: Math.min(f.rect.y0, top - 2),
        y1: Math.max(f.rect.y1, bottom + 2)
      }
      blocks.splice(j, 1)
      if (dir === -1) i--
      break
    }
  }
}

/** 论文题常被拆成多段（Springer "... via dynamic" + "CAME"），
 *  且中间可能夹着期刊报头块。按几何位置合并同字号的标题碎片。 */
function mergeTitleFragments(blocks: ReflowBlock[]): void {
  const title = blocks
    .filter((b) => b.page === 1 && b.kind === 'heading' && !b.role)
    .sort((a, b) => (b.firstFontSize ?? 0) - (a.firstFontSize ?? 0) || (a.top ?? 0) - (b.top ?? 0))[0]
  if (!title) return
  const fs = title.firstFontSize ?? 0
  if (fs <= 0) return
  for (let pass = 0; pass < 4; pass++) {
    const last = title.lastTop ?? title.top ?? 0
    // 标题块本身可能已由行合并拼了 2 行，但没记录 lastTop：
    // 首轮放宽到 4 行高，否则 Springer 的第三行 "CAME" 超出 2.2 行窗口
    const window = title.lastTop !== undefined ? fs * 2.2 : fs * 4
    // 按 y 顺序吸收：标题第 2 行可能因小写开头被拆成独立段，且排在
    // "CAME" 之后，不能按数组顺序拼
    const cand = blocks
      .filter(
        (b) =>
          b !== title &&
          b.page === 1 &&
          !b.role &&
          b.kind !== 'table' &&
          b.kind !== 'formula' &&
          b.top !== undefined &&
          b.top > last &&
          b.top - last <= window &&
          Math.abs((b.firstFontSize ?? 0) - fs) <= Math.max(1.5, fs * 0.08) &&
          Math.abs((b.left ?? 0) - (title.left ?? 0)) <= 4 &&
          b.text.trim().length > 0 &&
          b.text.trim().length <= 120 &&
          !/[.!?;:]$/.test(b.text.trim()) &&
          !/university|school of|@/i.test(b.text)
      )
      .sort((a, b) => (a.top ?? 0) - (b.top ?? 0))[0]
    if (!cand) break
    title.text = `${title.text} ${cand.text.trim()}`.replace(/\s+/g, ' ').trim()
    title.html = `${title.html ?? title.text} ${cand.html ?? cand.text}`
    title.lastTop = cand.top
    const k = blocks.indexOf(cand)
    if (k >= 0) blocks.splice(k, 1)
  }
}

/** 首页报头杂项：RESEARCH / 旋转裁切的 volV 乱码 / 作者脚注标记
 *  （"Y. Keshun ◆L. Zengwei ◆G. Yingkui (&)"）降级 meta */
function markFrontMatterJunk(blocks: ReflowBlock[]): void {
  for (const b of blocks) {
    if (b.page !== 1) continue
    if (b.role && b.role !== 'list-item') continue
    const t = b.text.trim()
    const junkHeader = /^(?:research(?: article)?|article|review(?: article)?|original article|case report|editorial)$/i.test(t) ||
      /^(?:eksploatacja|volume\s+\d+|vol\.?\s*\d+|journal homepage|indexed by|article citation info|e?-?issn)(?![A-Za-z])/i.test(t) ||
      /^(?:electronics\s+\d{4}|citation\s*:|www\.mdpi\.com|doi\.org\/|licensee\s+mdpi)/i.test(t)
    const rotated = (b.firstFontSize ?? 1) === 0 || (/volV/i.test(t) && t.length < 40)
    const tinyMeta = (b.firstFontSize ?? 99) <= 6 && t.length < 140
    const orcid = /ORCID/i.test(t)
    const citationLine =
      b.page === 1 &&
      (b.top ?? 999) < 160 &&
      t.length > 40 &&
      (/doi\.org|https?:\/\//i.test(t) ||
        ((b.firstFontSize ?? 99) <= 9 &&
          (t.match(/,/g) ?? []).length >= 3 &&
          !/university|school|department|institute|@/i.test(t)))
    const authorNote = /^[A-Z]\.\s+[A-Z][A-Za-z]+.*(?:◆|�|\(&\))/.test(t)
    if (junkHeader || rotated || authorNote || citationLine || tinyMeta || orcid) {
      if (b.kind === 'heading') b.kind = 'paragraph'
      b.role = 'meta'
    }
  }
  // 首页 meta（报头/版权/收稿日期）统一放到页 1 末尾
  const metas = blocks.filter((b) => b.page === 1 && b.role === 'meta')
  if (metas.length > 0 && blocks.some((b) => b.page === 1 && b.role !== 'meta')) {
    for (const m of metas) {
      const k = blocks.indexOf(m)
      if (k >= 0) blocks.splice(k, 1)
    }
    let last = 0
    for (let i = 0; i < blocks.length; i++) if (blocks[i].page === 1) last = i + 1
    blocks.splice(last, 0, ...metas)
  }
}

/** 被页脚/元信息隔断的同页段落：a 未以句末标点结束、b 小写开头，
 *  meta 块夹在中间时也要合并（MDPI 引言被 Electronics 页脚切成两段）。 */
function mergeParagraphsAroundMeta(blocks: ReflowBlock[]): void {
  for (let i = 0; i < blocks.length - 1; i++) {
    const a = blocks[i]
    if (a.kind !== 'paragraph' || (a.role && a.role !== 'para-cont')) continue
    let j = i + 1
    while (j < blocks.length && blocks[j].page === a.page && blocks[j].role === 'meta') j++
    const b = blocks[j]
    if (!b || b.page !== a.page || b.kind !== 'paragraph' || b.role || b.itemStart) continue
    if (/[.!?;:]$/.test(a.text.trim())) continue
    if (!/^[a-z(,]/.test(b.text.trim()) && !/^\d+(?:\.\d+)?\s/.test(b.text.trim())) continue
    const aT = a.text.trim()
    const aH = (a.html ?? aT).replace(/\s+$/, '')
    const bT = b.text.trim()
    const bH = (b.html ?? bT).replace(/^\s+/, '')
    if (/[-‐]$/.test(aT)) {
      // 跨页/被页脚隔断的断词："trans-" + "forming" → transforming
      a.text = `${aT.replace(/[-‐]$/, '')}${bT}`
      a.html = `${aH.replace(/[-‐]((?:\s*<\/(?:b|i|u|em|strong|span)>)*)$/, '$1')}${bH}`
    } else {
      a.text = `${aT} ${bT}`.replace(/\s+/g, ' ').trim()
      a.html = `${aH} ${bH}`
    }
    blocks.splice(j, 1)
  }
}

/** 跨页段落续接：上一页最后正文段未以句末标点结束、下一页首段以小写/括号
 *  开头时合并。页脚 meta 允许夹在中间（Eksp 正文曾被 ORCID 脚注隔断）。 */
function mergePageBoundaryParagraphs(blocks: ReflowBlock[]): void {
  for (let i = 0; i < blocks.length - 1; i++) {
    const a = blocks[i]
    if (a.kind !== 'paragraph' || (a.role && a.role !== 'para-cont')) continue
    let j = i + 1
    while (j < blocks.length && blocks[j].page === a.page && blocks[j].role === 'meta') j++
    const b = blocks[j]
    if (!b || b.page !== a.page + 1 || b.kind !== 'paragraph' || b.role || b.itemStart) continue
    // 首页页底的出版信息（"Received …; Accepted 14 October 2022"，没句末标点）不是没写完的正文段：
    // 右栏末段以 "Hoang [22] et al." 结尾时，它曾把第 2 页首段并到日期行后面
    if (/^(?:received|revised|accepted|available online|published online)\b/i.test(a.text.trim())) continue
    // 段末是缩写（"et al."、"Fig."、"vs."）不算句末标点
    const aEnd = a.text.trim()
    if (/[.!?;:)"'”]$/.test(aEnd) && !/\b(?:et al|Figs?|Refs?|Eqs?|vs|cf|e\.g|i\.e|No|Vol|approx|Mr|Dr|Profs?)\.$/.test(aEnd)) continue
    if (!/^[a-z(,]/.test(b.text.trim()) && !/^\d+(?:\.\d+)?\s/.test(b.text.trim())) continue
    const aT = a.text.trim()
    const aH = (a.html ?? aT).replace(/\s+$/, '')
    const bT = b.text.trim()
    const bH = (b.html ?? bT).replace(/^\s+/, '')
    if (/[-‐]$/.test(aT)) {
      // 跨页/被页脚隔断的断词："trans-" + "forming" → transforming
      a.text = `${aT.replace(/[-‐]$/, '')}${bT}`
      a.html = `${aH.replace(/[-‐]((?:\s*<\/(?:b|i|u|em|strong|span)>)*)$/, '$1')}${bH}`
    } else {
      a.text = `${aT} ${bT}`.replace(/\s+/g, ' ').trim()
      a.html = `${aH} ${bH}`
    }
    blocks.splice(j, 1)
  }
}

/** 双栏页里跨栏续接的段落：左栏末段没有句末标点，右栏最上面一段以小写字母/汉字起头
 *  （Elsevier 首页正文："…diagnosis tasks. Chang" → "es in market demands…"）。
 *  栏首的续行段和左栏末段在数组里隔着别的段落，按邻接的合并接不上，这里按版面位置并回。
 *  Scholaread 在这种情况下并成一段（74 篇里可核对的小写起头 31 处并了 28 处）；左栏末段
 *  上方紧挨着图注/公式/表格（段落被浮动体隔开后再排在图注下方）时它分成两段，这里不并 */
function mergeColumnBreakParagraphs(blocks: ReflowBlock[]): void {
  const boxed = (b: ReflowBlock): boolean =>
    b.top !== undefined && b.bottom !== undefined && b.left !== undefined && b.right !== undefined
  // 落在表格/图片/公式裁图矩形内的短段（表头 "Description"、图内标签）不算栏内段落
  const atomic = blocks.filter(
    (b) =>
      !!b.rect &&
      (b.kind === 'table' || b.kind === 'image' || b.kind === 'formula')
  )
  // 落在表格/图片/公式裁图矩形内的短段（表头 "Description"、图内标签）不算栏内段落。
  // 裁图矩形常常多包进下方的一两行正文（algorithm 区按 360pt 兜底），长段落照常算
  const inAtomic = (b: ReflowBlock): boolean => {
    if (b.text.trim().length > 60) return false
    const cx = ((b.left ?? 0) + (b.right ?? 0)) / 2
    const cy = ((b.top ?? 0) + (b.bottom ?? 0)) / 2
    return atomic.some(
      (t) => t.page === b.page && cx >= t.rect!.x0 - 2 && cx <= t.rect!.x1 + 2 && cy >= t.rect!.y0 - 2 && cy <= t.rect!.y1 + 2
    )
  }
  const paras = blocks.filter((b) => b.kind === 'paragraph' && !b.role && boxed(b) && !inAtomic(b))
  const dbgPg = (globalThis as { __plXcol?: number }).__plXcol
  for (const a of paras) {
    const aT = a.text.trim()
    const dbg = dbgPg === a.page
    if (dbg && aT.length >= 40 && !/[.!?;:)"'”。！？；：）]$/.test(aT))
      console.log(
        `[xcol-dbg] p${a.page} A top=${a.top?.toFixed(0)} L=${a.left?.toFixed(0)} R=${a.right?.toFixed(0)} fs=${a.firstFontSize} | ${aT.slice(-40)}`
      )
    if (aT.length < 40 || /[.!?;:)"'”。！？；：）]$/.test(aT)) continue
    // 伪代码（"25: end if"）、图例（"0.6 RL Reward 0.7"）不是被栏尾截断的正文段
    if ((aT.match(/\s\d{1,2}:\s+[a-z]/g) ?? []).length >= 2) continue
    const tail = aT.slice(-30)
    if ((tail.match(/\d/g) ?? []).length > tail.replace(/\s/g, '').length * 0.3) continue
    const sameCol = (b: ReflowBlock): boolean =>
      Math.min(a.right!, b.right!) - Math.max(a.left!, b.left!) > (b.right! - b.left!) * 0.5
    // a 是所在栏最下面的段落
    const below = paras.some((b) => b !== a && b.page === a.page && sameCol(b) && b.top! > a.top! + 2)
    if (below) continue
    // 同栏上方紧挨着的段落（没有则从页顶算起）
    const above = paras
      .filter((b) => b !== a && b.page === a.page && sameCol(b) && b.top! <= a.top! - 2)
      .sort((x, y) => y.bottom! - x.bottom!)[0]
    const floatBetween = blocks.some(
      (b) =>
        b.page === a.page &&
        boxed(b) &&
        (b.role === 'caption' || b.kind === 'formula' || b.kind === 'table' || b.kind === 'image') &&
        sameCol(b) &&
        b.top! < a.top! - 1 &&
        b.bottom! > (above?.bottom ?? -1) + 1
    )
    // 右栏（同一页）最上面的无角色段落
    const b = paras
      .filter((x) => x !== a && x.page === a.page && x.left! >= a.right! - 4 && x.top! < a.top!)
      .sort((x, y) => x.top! - y.top!)[0]
    if (dbg)
      console.log(
        `[xcol-dbg] p${a.page} above=${above ? 'y' + above.bottom?.toFixed(0) : '-'} float=${floatBetween ? 1 : 0} B=${b ? `top=${b.top?.toFixed(0)} L=${b.left?.toFixed(0)} role=${b.role ?? '-'} fs=${b.firstFontSize?.toFixed(1)} | ${b.text.trim().slice(0, 40)}` : '-'}`
      )
    if (floatBetween) continue
    if (!b) continue
    const bT = b.text.trim()
    if (!/^(?:[a-z]|[\u4e00-\u9fff])/.test(bT)) continue
    // 字号不同不是同一段（首页的单位行与右栏正文）
    if (a.firstFontSize && b.firstFontSize && Math.abs(a.firstFontSize - b.firstFontSize) > 0.35) continue
    const aH = (a.html ?? aT).replace(/\s+$/, '')
    const bH = (b.html ?? bT).replace(/^\s+/, '')
    if (/[-‐]$/.test(aT)) {
      a.text = `${aT.replace(/[-‐]$/, '')}${bT}`
      a.html = `${aH.replace(/[-‐]((?:\s*<\/(?:b|i|u|em|strong|span)>)*)$/, '$1')}${bH}`
    } else {
      // 汉字之间不加空格
      const sep = /[\u4e00-\u9fff]$/.test(aT) && /^[\u4e00-\u9fff]/.test(bT) ? '' : ' '
      a.text = `${aT}${sep}${bT}`.replace(/\s+/g, ' ').trim()
      a.html = `${aH}${sep}${bH}`
    }
    a.bottom = Math.max(a.bottom!, b.bottom!)
    blocks.splice(blocks.indexOf(b), 1)
  }
}

/** 首页版式修复：作者行碎片合并、无数学内容的 formula 降级、
 *  版权块后移、跨栏摘要续接（对标 Scholaread 的首页区域模型）。 */
/** 单位尾行（"102249, China"）被拆成独立段时并回前一个单位/作者块 */
function mergeAffiliationTails(blocks: ReflowBlock[]): void {
  for (let i = blocks.length - 1; i >= 0; i--) {
    const b = blocks[i]
    // 尾行自己也可能已被派成 affiliation（首页角色按位置派发，不看数组序）
    if (b.page !== 1 || b.kind !== 'paragraph' || (b.role && b.role !== 'affiliation')) continue
    const t = b.text.trim()
    if (!/^\d{4,6}[,.]?\s+[A-Z][A-Za-z]/.test(t) || t.split(/\s+/).length > 3) continue
    // 单位块可能因阅读序排在别的块之后：按版面找其上方 260pt 内最靠下的、含单位名的块
    let pIdx = -1
    for (let j = 0; j < blocks.length; j++) {
      const p = blocks[j]
      if (j === i || p.page !== 1 || b.top === undefined || p.top === undefined) continue
      if (p.top >= b.top || b.top - p.top > 260 || p.text.trim().length < 20) continue
      if ((p.kind === 'paragraph' || p.kind === 'heading') && /university|school|institute|college|department|academy/i.test(p.text)) {
        if (pIdx < 0 || (p.top ?? 0) > (blocks[pIdx].top ?? 0)) pIdx = j
      }
    }
    if (pIdx < 0) continue
    const p = blocks[pIdx]
    if (!p.text.includes(t)) {
      p.text = `${p.text} ${t}`.replace(/\s+/g, ' ').trim()
      p.html = `${p.html ?? p.text} ${b.html ?? t}`
    }
    blocks.splice(i, 1)
  }
}

function fixFirstPageLayout(blocks: ReflowBlock[]): void {
  // 先标记报头垃圾（否则字最大的期刊名会被当成论文题），再合并标题碎片
  markFrontMatterJunk(blocks)
  mergeAffiliationTails(blocks)
  mergeTitleFragments(blocks)
  // Elsevier 模板（报头 + ARTICLE INFO 框）走专用路径
  const isElsevier = blocks.some(
    (b) => b.page === 1 && /(A\s?R\s?T\s?I\s?C\s?L\s?E\s+I\s?N\s?F\s?O|Contents lists available at ScienceDirect)/i.test(b.text)
  )
  if (isElsevier) {
    fixElsevierFirstPage(blocks)
    return
  }
  const absIdx = blocks.findIndex((b) => b.page === 1 && b.role === 'abstract')
  if (absIdx < 0) return

  // ① 第 1 页被误当公式的作者碎片（"…Guo ( ) , Hua ( ) , Member, IEEE"）降级
  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i]
    if (b.kind !== 'formula' || b.page !== 1) continue
    if (b.top !== undefined && b.top > 260) continue // 摘要之后的公式不动
    if (/[=+×÷≈≤≥]/.test(b.text)) continue
    if (!/[A-Za-z]{3,}/.test(b.text)) continue
    b.kind = 'paragraph'
    b.role = b.role ?? 'authors'
    delete b.rect
    delete b.geo
    delete b.textLines
  }

  // ② 相邻作者碎片合并为一段
  for (let i = blocks.length - 2; i >= 0; i--) {
    const a = blocks[i]
    const b = blocks[i + 1]
    if (a.role === 'authors' && b.role === 'authors' && a.page === 1 && b.page === 1) {
      a.text = `${a.text} ${b.text}`.replace(/\s+/g, ' ').trim()
      a.html = `${a.html ?? a.text} ${b.html ?? b.text}`
      blocks.splice(i + 1, 1)
    }
  }

  // ③ 版权/许可等块移到第 1 页末尾（其原位置会切断摘要）
  const META_RE =
    /©|all rights reserved|licensed use|rights\/index|IEEE permission|publications\/rights|e-mail address|https?:\/\/doi\.org|available online|received \d{1,2}\s+\w+\s+\d{4}|is with the|are with|also with|digital object identifier|date of publication|corresponding author|equal contribution|^[\w.+-]+@[\w.-]+\.\w{2,}/i
  for (const b of blocks) {
    if (b.page === 1 && b.kind === 'paragraph' && !b.role && META_RE.test(b.text)) b.role = 'meta'
  }
  const metas = blocks.filter((b) => b.page === 1 && b.role === 'meta')
  if (metas.length > 0) {
    for (const m of metas) {
      const k = blocks.indexOf(m)
      if (k >= 0) blocks.splice(k, 1)
    }
    let ins = blocks.findIndex((b) => b.page > 1)
    if (ins < 0) ins = blocks.length
    blocks.splice(ins, 0, ...metas)
  }

  // ④ 摘要区重整：把摘要与关键词之间的段按「续接 / 作者 / 其它」分类
  //    - 小写开头的段落 = 跨栏/跨页续接 → 并回摘要（连字符直拼）
  //    - 作者/单位碎片 → 并入 authors 块（放在摘要之后）
  const ai2 = blocks.findIndex((b) => b.role === 'abstract')
  if (ai2 < 0) return
  // 关键词/引言标题之前才是「摘要与关键词之间」；不能用全局 findIndex
  // （首页关键词角色缺失时会命中后页块，把第 2 页起的正文都塞进摘要）
  let ki = blocks.length
  for (let i = ai2 + 1; i < blocks.length; i++) {
    const b = blocks[i]
    if (b.page !== 1) {
      ki = i
      break
    }
    if (b.role === 'keywords' || (b.kind === 'heading' && /introduction/i.test(b.text))) {
      ki = i
      break
    }
  }
  const wordCounts = new Map<string, number>()
  for (const b of blocks)
    for (const w of b.text.toLowerCase().match(/[a-z]{2,}/g) ?? [])
      wordCounts.set(w, (wordCounts.get(w) ?? 0) + 1)
  const between = blocks.slice(ai2 + 1, ki).filter((b) => b.page === 1)
  const names: ReflowBlock[] = []
  for (const b of between) {
    if (b.kind !== 'paragraph') continue
    if (b.role === 'authors' || b.role === 'affiliation') {
      names.push(b)
      continue
    }
    if (b.role && b.role !== 'para-cont') continue
    const curT = b.text.trim()
    if (!/^[a-z]/.test(curT)) continue
    // 单位/邮箱/基金等不是摘要续接（曾把 "the School of Automation…" 拼进摘要）
    const AFFIL =
      /university|institute|department|college|laboratory|school of|academy|e-?mail|@[a-z0-9.-]+\.[a-z]{2,}|foundation|grant|project no/i
    if (AFFIL.test(curT)) continue
    const prev = blocks[ai2]
    const prevT = prev.text.trim()
    const prevWord = /([A-Za-z]{2,})[-‐]$/.exec(prevT)?.[1].toLowerCase()
    const nextWord = /^([a-z]{2,})/.exec(curT)?.[1]
    const joined = prevWord && nextWord ? prevWord + nextWord : ''
    const keepHyphen = !!prevWord && prevWord.length >= 5 && !(joined && (wordCounts.get(joined) ?? 0) > 0)
    prev.text = /[-‐]$/.test(prevT)
      ? keepHyphen
        ? `${prevT}${curT}`
        : `${prevT.slice(0, -1)}${curT}`
      : `${prevT} ${curT}`
    const ph = (prev.html ?? prevT).replace(/\s+$/, '')
    const bh = (b.html ?? curT).replace(/^\s+/, '')
    prev.html = /[-‐]\s*$/.test(ph)
      ? keepHyphen
        ? `${ph.replace(/[-‐]\s*$/, '-')}${bh}`
        : `${ph.replace(/[-‐]\s*$/, '')}${bh}`
      : /[-‐]((?:\s*<\/(?:b|i|u|em|strong|span)>)*)\s*$/.test(ph)
        ? ph.replace(/[-‐]((?:\s*<\/(?:b|i|u|em|strong|span)>)*)\s*$/, keepHyphen ? '-$1' : '$1') + bh
        : `${ph} ${bh}`
    const k = blocks.indexOf(b)
    if (k >= 0) blocks.splice(k, 1)
    ki--
  }
  // 关键词块重新标记（原结构判断依赖旧位置）
  const kiNow = blocks.findIndex((b) => b.page === 1 && /^index terms\s*[—–-]/i.test(b.text.trim()))
  if (kiNow >= 0) blocks[kiNow].role = 'keywords'
  // 作者碎片统一并到摘要前面的 authors 块（没有则并到第一片）
  if (names.length > 0) {
    const pre = blocks.slice(0, ai2).find((b) => b.role === 'authors')
    if (pre) {
      for (const r of names) {
        if (r === pre) continue
        pre.text = `${pre.text} ${r.text}`.replace(/\s+/g, ' ').trim()
        pre.html = `${pre.html ?? pre.text} ${r.html ?? r.text}`
        const k = blocks.indexOf(r)
        if (k >= 0) blocks.splice(k, 1)
      }
      names.length = 0
    }
  }
  if (names.length > 0) {
    const first = names[0]
    const rest = names.slice(1)
    for (const r of rest) {
      first.text = `${first.text} ${r.text}`.replace(/\s+/g, ' ').trim()
      first.html = `${first.html ?? first.text} ${r.html ?? r.text}`
      const k = blocks.indexOf(r)
      if (k >= 0) blocks.splice(k, 1)
    }
  }

}

/** 主入口：整本 PDF → 重排语义块序列 */
export interface MupdfPageLike {
  toStructuredText: () => { asJSON: () => string; asHTML?: (zoom?: number) => string }
  getBounds: () => number[]
}

/** MuPDF 提取层：原生行分组（精确字形定位）→ Line[]，行质量远高于
 *  pdf.js getTextContent 的碎片输出；下游管线（列锚/段落/标题/表注/
 *  公式 KaTeX/图片裁剪）全部复用 */
/* ── 公式几何聚类（MuPDF 路径专用，替代 linesToBlocks 的公式缓冲区路径）──
 * 背景：MuPDF 把一个公式拆成多条行（主体/分式分子分母/上下标/编号），
 * orderLines 又把这些碎片分到不同"栏桶"，阅读序缓冲区拼块必然出错
 * （跨式合并、切半、拖尾 —— 修了 6 条约束仍顾此失彼）。
 * 方案：对"像数学"的行做纯几何聚类，每簇直接取 union bbox 裁图：
 *   1) 种子 = isFormulaLine 的行；碎片 = 短符号行（编号/上下标/单符号词）
 *   2) 同页行带（y 重叠或 |ΔyTop|≤0.5 行高）内按 x 邻接聚成行簇；
 *      簇总宽 ≤ 栏宽×1.25（防左右栏同 y 互并）
 *   3) 行簇纵向：bbox 垂直重叠或间隙 ≤0.3 行高 → 同一式（分式/多行栈）
 *   4) 每簇产出一条 formulaCluster 标记行，插回原阅读序位置；簇内其余
 *      行移出。簇必须含种子且非平凡（>4 字符），高度 ≤300pt
 * 正文判定天然免疫：散文行不是候选，永远不会进簇 */
/** 行里的英文散文词数。只数主字号字符连成的词：带上下标的变量在文本层连读成"词"
 *  （"λclsLcls(ctra" = λcls·Lcls(c^tra_{t,i}，"Lfinal" = L_final），上下标不计入 */
function proseWordsOf(l: Line): number {
  let main = 0
  for (const c of l.chars ?? []) main = Math.max(main, c.size)
  const src =
    l.chars && l.chars.length && main > 0
      ? l.chars.map((c) => (c.size > 0 && c.size < main * 0.85 ? ' ' : c.c)).join('')
      : l.text
  return (src.match(/[A-Za-z]{4,}/g) ?? []).filter((w) => !MATH_WORD_RE.test(w) && /[aeiouAEIOU]/.test(w))
    .length
}

export function clusterFormulas(lines: Line[], bodySize: number): void {
  // 页面正文带中线与栏宽（判左右栏 / 限簇宽）
  const span = new Map<number, { minX: number; maxX: number }>()
  for (const l of lines) {
    if (l.yTop < 50 || l.yTop > 750) continue
    const s = span.get(l.page)
    if (!s) span.set(l.page, { minX: l.x0, maxX: l.x1 })
    else {
      s.minX = Math.min(s.minX, l.x0)
      s.maxX = Math.max(s.maxX, l.x1)
    }
  }

  // 主字号（众数）：bodySize 是中位数，会被 7pt 说明行拉低，
  // 用它判上下标散件太紧（6pt 散件漏判）—— 取行数最多的字号
  const fsCount = new Map<number, number>()
  for (const l of lines) {
    if (l.yTop < 50 || l.yTop > 750 || l.fontSize <= 0) continue
    const k = Math.round(l.fontSize * 2) / 2
    fsCount.set(k, (fsCount.get(k) ?? 0) + 1)
  }
  let modeFs = bodySize
  let bestN = 0
  for (const [fs, n] of fsCount) if (n > bestN) {
    bestN = n
    modeFs = fs
  }
  const isTinyFragment = (l: Line): boolean => {
    const t = mathTextOf(l).trim()
    if (!t || t.length > 24) return false
    if (EQ_NUM_ONLY_RE.test(t)) return true // 独立编号行 "(11)"
    if (/^\S$/.test(t)) return true // 单字符散件 "X"/"v"/"t"
    if (l.fontSize > 0 && l.fontSize < modeFs * 0.85) return true // 上下标散件（字号小）
    if (l.charMathRatio >= 0.12) return true // "j=1 exp" / 希腊碎片
    // 中文行没有空格，整行是一个"词"：含 ≥2 个汉字的不是公式碎片
    if (/[\u3400-\u4dbf\u4e00-\u9fff]{2,}/.test(t)) return false
    // 单符号词且含非 ASCII 字母（"Ŷt"）；纯 "is"/"of" 这类正文词不算
    if (/^\S+$/u.test(t) && /[^\x00-\x7F]/.test(t)) return true
    return false
  }

  const lineH = (l: Line): number => Math.max(l.fontSize, 6)
  const byPage = new Map<number, Line[]>()
  for (const l of lines) {
    if (l.tableZone || l.skip || l.forceKind) continue
    if (!byPage.get(l.page)) byPage.set(l.page, [])
    byPage.get(l.page)!.push(l)
  }

  const memberCluster = new Map<Line, Line[]>()
  const markerOf = new Map<Line[], Line>()

  for (const [pg, plines] of byPage) {
    // 种子排除"散文续行词开头"的行（PROSE_START_RE："and ˆYt−1" 的 charMathRatio 能到 0.25，
    // 曾是假种子）。用停用词表而非"任意小写词"——"zt ="/"dt ="/"fo =" 是
    // 变量名开头的真公式，不能误杀
    const sp = span.get(pg) ?? { minX: 20, maxX: 592 }
    const mid = (sp.minX + sp.maxX) / 2
    const colW = Math.max(120, mid - sp.minX)
    // 编号锚定：独占一行的公式编号 "(44)"（符号字体里是 "ð44Þ"）是 display 公式的锚点。
    // 公式本体行不一定自己就像公式：续行没有等号（"sin βB RB1 − cos βB − …"）、分式叠排的
    // 两截字符少、数学字符占比低，isFormulaLine 不认，留在正文里成了夹在两张公式裁图之间的
    // 残句。从编号出发收集：同一基线上编号左侧的行，以及上方逐行紧邻的非散文数学行
    const anchored = new Set<Line>()
    /** 整行只是一个连接词（"where," "and thus,"）：不是公式 */
    const STOP_ONLY_RE =
      /^(?:where|and|or|thus|so|then|hence|otherwise|and thus|so that|such that|with|for|from)[,\s]*$/i
    /** true 收下；false 散文/标题/题名（挡住）；null 中性碎片（上下标、单个符号） */
    const rowMember = (l: Line): boolean | null => {
      const vis = l.text.replace(/\s/g, '').length
      if (vis <= 2 || (modeFs > 0 && l.fontSize < modeFs * 0.85)) return null
      const t = mathTextOf(l).trim()
      if (isSectionHeadingLine(l) || isCaptionText(t) || cjkCount(t) >= 4) return false
      if (STOP_ONLY_RE.test(t) || PROSE_START_RE.test(t)) return false
      // 小写起头的断词残行带虚词（"ized to [−1, 1],"）：是上一段末行里的行内公式
      if (/^[a-z]/.test(t) && (t.match(PROSE_STOP_RE) ?? []).length >= 1) return false
      // 只数主字号字符组成的词（见 proseWordsOf）
      const prose = proseWordsOf(l)
      if (prose >= 2) return false
      // 符号字体的字符（映射不出来的字形在文本层是 U+FFFD）同样是数学记号
      const sym = !!l.chars && l.chars.some((c) => c.sym)
      if (
        sym ||
        /[=+\u2212\u00d7\u00f7\u00b1\u2264\u2265\u2248\u2208\u2192\u2211\u222b\u221a]/.test(t) ||
        l.charMathRatio >= 0.05 ||
        l.shortFragRatio >= 0.5
      )
        return true
      // 没有英文词的短片段：矩阵/向量被 MuPDF 按格拆成的行（"sin βB"、"Rb1"）
      return prose === 0 && vis <= 16 && t.split(/\s+/).length <= 4
    }
    const numOnly = (l: Line): boolean => EQ_NUM_ONLY_RE.test(mathTextOf(l).trim())
    const usable = plines.filter((l) => !l.image && !l.skip && !l.tableZone)
    for (const num of usable) {
      if (!numOnly(num)) continue
      // 同基线上编号左侧的行（同一栏：起点离编号不超过一栏宽），从右往左走到散文为止
      const band = usable
        .filter(
          (l) =>
            l !== num &&
            l.x1 <= num.x0 + 2 &&
            l.x0 >= num.x0 - colW * 1.25 &&
            Math.abs(l.yTop - num.yTop) <= Math.max(num.fontSize, 8) * 0.6
        )
        .sort((a, b) => b.x0 - a.x0)
      for (const l of band) {
        const r = rowMember(l)
        if (r === false) break
        if (r === true) anchored.add(l)
      }
      // 编号行上下逐行紧邻的行（行距 ≤0.8 字高；遇到散文、另一个编号行即停）。横向取编号
      // 所在的一栏（编号左侧一栏宽之内起排的行），邻栏同一高度的正文不参与。按基线分行整行判：
      // 矩阵/向量被 MuPDF 按格拆成多条行（"VB = cos βB" | "sin βB" | "RB1" | …）
      const colLo = num.x0 - colW
      const walk = (up: boolean): void => {
        // edge：已收下的最近一行的行顶及其字号（行距从它的行底量起）
        let edge = num.yTop
        let edgeFs = num.fontSize
        const rowList: Line[][] = []
        for (const l of usable
          .filter((l) => (up ? l.yTop < num.yTop - 1 : l.yTop > num.yTop + 1) && l.x0 >= colLo && l.x0 < num.x1)
          .sort((a, b) => (up ? b.yTop - a.yTop : a.yTop - b.yTop))) {
          const row = rowList[rowList.length - 1]
          if (row && Math.abs(l.yTop - row[0].yTop) <= 3) row.push(l)
          else rowList.push([l])
        }
        for (const row of rowList) {
          const top = Math.min(...row.map((l) => l.yTop))
          const maxFs = Math.max(...row.map((l) => l.fontSize))
          if (up ? top >= edge - 1 : top <= edge + 1) continue
          const res = row.map((l) => rowMember(l))
          if (res.some((r) => r === false)) break
          if (row.some((l) => numOnly(l))) break
          const gap = up ? edge - (top + maxFs) : top - (edge + edgeFs)
          // 整行都是带运算符/数学字符的公式行（"+λrefLref(…) ],"）时行距阈值放宽到 1.3 字高：
          // 多行公式的编号竖向居中，排在两行之间，到第二行的距离超过 0.8 字高
          const strong = row.some(
            (l, k) =>
              res[k] === true &&
              (!!l.chars?.some((c) => c.sym) ||
                /[=+\u2212\u00d7\u00f7\u00b1\u2264\u2265\u2248\u2208\u2192\u2211\u222b\u221a]/.test(mathTextOf(l)) ||
                l.charMathRatio >= 0.05 ||
                l.shortFragRatio >= 0.5)
          )
          if (gap > bodySize * (strong ? 1.3 : 0.8)) break
          const yes = row.filter((_, k) => res[k] === true)
          if (yes.length === 0) continue // 整行都是上下标碎片：不影响往外走
          for (const l of yes) anchored.add(l)
          edge = top
          edgeFs = maxFs
        }
      }
      walk(true)
      walk(false)
    }
    const seeds = plines.filter(
      (l) =>
        !memberCluster.has(l) &&
        (anchored.has(l) || (isFormulaLine(l) && !PROSE_START_RE.test(l.text.trim())))
    )
    if ((globalThis as { __plDbg?: boolean }).__plDbg) {
      for (const l of plines) {
        if (l.page === 3 && l.yTop > 615 && l.yTop < 655)
          console.log('[cand]', JSON.stringify(l.text.slice(0, 24)), 'y=' + l.yTop.toFixed(0), 'fs=' + l.fontSize.toFixed(1), 'bs=' + bodySize, 'fsOk=' + (l.fontSize > 0 && l.fontSize < bodySize * 0.78), 'cmr=' + l.charMathRatio, 'seed=' + seeds.includes(l), 'frag=' + isTinyFragment(l))
      }
    }
    if (seeds.length === 0) continue
    const seedSet = new Set(seeds)
    const frags = plines.filter((l) => !seedSet.has(l) && !memberCluster.has(l) && isTinyFragment(l))
    if (frags.length === 0 && seeds.length === 0) continue

    // 1) 行带
    const cand = [...seeds, ...frags].sort((a, b) => a.yTop - b.yTop || a.x0 - b.x0)
    const bands: Line[][] = []
    let cur: Line[] = []
    for (const l of cand) {
      if (cur.length === 0) {
        cur = [l]
        continue
      }
      const last = cur[cur.length - 1]
      const overlap = Math.min(last.yTop + lineH(last), l.yTop + lineH(l)) - Math.max(last.yTop, l.yTop)
      if (overlap > 0 || Math.abs(l.yTop - last.yTop) <= bodySize * 0.5) cur.push(l)
      else {
        bands.push(cur)
        cur = [l]
      }
    }
    if (cur.length) bands.push(cur)

    // 2) 行带内按 x 邻接拆行簇
    const rows: Line[][] = []
    for (const band of bands) {
      band.sort((a, b) => a.x0 - b.x0)
      let g: Line[] = []
      for (const l of band) {
        if (!g.length) {
          g = [l]
          continue
        }
        const gx1 = Math.max(...g.map((m) => m.x1))
        const newW = Math.max(gx1, l.x1) - Math.min(g[0].x0, l.x0)
        const gap = l.x0 > gx1 ? l.x0 - gx1 : 0
        // 独占一行的编号离公式本体可以很远（短公式靠左、编号贴右缘），只要没超出一栏宽就并进同一行簇
        if ((gap > 160 && !(numOnly(l) && newW <= colW * 1.25)) || newW > colW * 1.25) {
          rows.push(g)
          g = [l]
        } else g.push(l)
      }
      if (g.length) rows.push(g)
    }

    // 3) 纵向合并（bbox 重叠或间隙 ≤0.3 行高）
    rows.sort((a, b) => Math.min(...a.map((l) => l.yTop)) - Math.min(...b.map((l) => l.yTop)))
    const clusters: Line[][] = []
    for (const r of rows) {
      if (!clusters.length) {
        clusters.push([...r])
        continue
      }
      const c = clusters[clusters.length - 1]
      const cy1 = Math.max(...c.map((l) => l.yTop + lineH(l)))
      const ry0 = Math.min(...r.map((l) => l.yTop))
      // 横向必须重叠：双栏页左右两栏同 y 的行簇是两个公式，
      // 只按 y 合并会拼成横跨两栏的大簇（实测 (10)+(13)）
      const cx0 = Math.min(...c.map((l) => l.x0))
      const cx1 = Math.max(...c.map((l) => l.x1))
      const rx0 = Math.min(...r.map((l) => l.x0))
      const rx1 = Math.max(...r.map((l) => l.x1))
      // 0.7 行高：Σ 上下限与行内式换行的 gap≈4pt 都要并上；正文行距 ~1.5 行高不会误并
      // 各自带编号的上下两行是两条公式（(3) 之下紧排着 (4)），行距再近也不并
      if (
        ry0 <= cy1 + bodySize * 0.7 &&
        Math.min(cx1, rx1) > Math.max(cx0, rx0) &&
        !(r.some((l) => l.eqNumbered) && c.some((l) => l.eqNumbered))
      )
        c.push(...r)
      else clusters.push([...r])
    }

    if ((globalThis as { __plDbg?: boolean }).__plDbg && pg === 4) {
      for (const r of rows) console.log('[row]', r.map((l) => l.x0.toFixed(0) + '-' + l.x1.toFixed(0) + '@' + l.yTop.toFixed(0)).join(' '), '||', r.map((l) => JSON.stringify(l.text.slice(0, 10))).join(','))
      console.log('[clusters]', clusters.length)
    }
    // 4) 成簇条件 + 标记行
    for (const cl of clusters) {
      if (cl.some((l) => memberCluster.has(l))) continue
      const text = cl
        .map((l) => mathTextOf(l))
        .join(' ')
        .replace(/\s+/g, ' ')
        .trim()
      if ((globalThis as { __plDbg?: boolean }).__plDbg && pg === 4)
        console.log('[cl]', cl.some((l) => seedSet.has(l)) ? 'seed' : 'noseed', 'h=' + (Math.max(...cl.map((l) => l.yTop + lineH(l))) - Math.min(...cl.map((l) => l.yTop))).toFixed(0), 'text=' + JSON.stringify(text.slice(0, 50)))
      if (!cl.some((l) => seedSet.has(l))) continue // 无种子 → 可能是纯碎片群
      if (text.replace(/\s/g, '').length <= 4) continue // 平凡簇
      // 簇级否决：以散文连接词开头的簇是句子续行（"and ˆYt−1 is …"），
      // 其中的 "t −1." 这类纯符号续行会被误判成种子。真公式不会以
      // and/where/for/the 开头
      if (PROSE_START_RE.test(text)) continue
      // 簇级否决：只有符号、没有关系符的短句段（"t −1."）不是公式
      if (!/[=\u2248\u2264\u2265\u2295\u2218\u2207\u2190\u2192]/.test(text) && text.replace(/\s/g, '').length < 6) continue
      const fs0 = Math.max(...cl.map((l) => l.fontSize || 8))
      const x0 = Math.min(...cl.map((l) => l.x0))
      const x1 = Math.max(...cl.map((l) => l.x1))
      const yTop0 = Math.min(...cl.map((l) => l.yTop))
      const y1 = Math.max(...cl.map((l) => l.yTop + lineH(l)))
      if (y1 - yTop0 > 300) continue // 异常高度（误并），放弃聚类
      const marker: Line = {
        page: pg,
        yTop: yTop0,
        x0,
        x1,
        fontSize: fs0,
        text,
        html: text.replace(/[&<>"]/g, (c) =>
          ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' } as Record<string, string>)[c]
        ),
        mathRatio: 0,
        charMathRatio: 1,
        shortFragRatio: 0,
        fragCount: 1,
        wordCount: countWords(text),
        eqNumbered: cl.some((l) => l.eqNumbered),
        formulaCluster: {
          x0,
          x1,
          // 上留 0.2 字高（多了蹭上一行字头），下留 0.5 字高（分式分母外溢）
          y0: yTop0 - Math.max(2, fs0 * 0.2),
          y1: y1 + Math.max(4, fs0 * 0.5),
          text,
          proseWords: cl.reduce((n, l) => n + proseWordsOf(l), 0)
        }
      }
      markerOf.set(cl, marker)
      for (const l of cl) memberCluster.set(l, cl)
    }
  }

  if (markerOf.size === 0) return
  // 原地重写：簇的首个成员位置换成标记行，其余成员移除（保阅读序）
  const out: Line[] = []
  const emitted = new Set<Line[]>()
  for (const l of lines) {
    const cl = memberCluster.get(l)
    if (!cl) {
      out.push(l)
      continue
    }
    if (emitted.has(cl)) continue
    emitted.add(cl)
    out.push(markerOf.get(cl)!)
  }
  lines.length = 0
  lines.push(...out)
}


/* ── 富文本内联格式（对标 Scholaread 的原字体排版）──
 * MuPDF 的 asJSON() 只给逐行一个字体，丢失行内的粗体/斜体/上下标；
 * asHTML(1) 给出 span 级字体并带 <b>/<i>/<sup>/<sub>。
 * 这里把 asHTML 的 <p> 行解析成 map，按 (y, x, 文本前缀) 与 JSON 行对齐，
 * 只保留内联格式标签、丢掉所有 style（尺寸由我们自己的排版控制）。 */
export interface RichLine {
  y: number
  x: number
  plain: string
  inner: string
  /** 真实字号：行内最大 span 的 font-size，解析不到时取 line-height */
  size?: number
}

function sanitizeInline(html: string): string {
  // 先去掉 MuPDF 的 span 包装（带 style），再按白名单处理所有剩余标签：
  // 白名单（b/i/sup/sub/u）丢掉属性保留标签，其他标签整段删除。
  const out = html
    .replace(/<span[^>]*>/gi, '')
    .replace(/<\/span>/gi, '')
    .replace(/<br\s*\/?>/gi, ' ')
    .replace(/<(\/?)([a-zA-Z][a-zA-Z0-9]*)[^>]*>/g, (_m, slash: string, tag: string) => {
      const t = tag.toLowerCase()
      return ['b', 'i', 'sup', 'sub', 'u'].includes(t) ? `<${slash}${t}>` : ''
    })
  return out.replace(/\s+/g, ' ').trim()
}

export function parseRichLines(html: string): RichLine[] {
  const out: RichLine[] = []
  const re = /<p style="top:([\d.]+)pt;left:([\d.]+)pt[^>]*>([\s\S]*?)<\/p>/g
  let m: RegExpExecArray | null
  while ((m = re.exec(html))) {
    const inner = sanitizeInline(m[3])
    if (!inner) continue
    // 字号：按字符数加权的众数 span font-size（行首的项目符号、行内数学符号
    // 常来自另一种字号的字体，取最大值会把列表项/带行内公式的行判成大字号标题）；
    // span 之外的字符记在 line-height 名下
    const plainOf = (s: string): string => s.replace(/<[^>]+>/g, '')
    const lh = Number(/line-height:\s*([\d.]+)pt/.exec(m[0])?.[1] ?? 0)
    const tally = new Map<number, number>()
    let spanChars = 0
    for (const s of m[3].matchAll(/<span[^>]*font-size:\s*([\d.]+)pt[^>]*>([\s\S]*?)<\/span>/g)) {
      const n = plainOf(s[2]).length
      if (!(Number(s[1]) > 0) || !n) continue
      spanChars += n
      tally.set(Number(s[1]), (tally.get(Number(s[1])) ?? 0) + n)
    }
    const rest = plainOf(m[3]).length - spanChars
    if (rest > 0 && lh > 0) tally.set(lh, (tally.get(lh) ?? 0) + rest)
    let size = 0
    let best = 0
    for (const [k, n] of tally)
      if (n > best) {
        best = n
        size = k
      }
    if (!(size > 0)) size = lh
    out.push({
      y: Number(m[1]),
      x: Number(m[2]),
      size: size > 0 ? size : undefined,
      // 与 JSON 行按文本前缀对齐：数学斜体、项目符号等非 ASCII 字符 MuPDF 输出成
      // 数字实体（&#x1d465;），不解码则带行内公式的行、以 "•" 开头的行全部对不上
      plain: m[3]
        .replace(/<[^>]+>/g, '')
        .replace(/&#x([0-9a-f]+);/gi, (_e, h: string) => {
          try {
            return String.fromCodePoint(parseInt(h, 16))
          } catch {
            return ''
          }
        })
        .replace(/&#(\d+);/g, (_e, d: string) => {
          try {
            return String.fromCodePoint(Number(d))
          } catch {
            return ''
          }
        })
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"')
        .replace(/&#39;/g, "'")
        .replace(/&amp;/g, '&')
        .replace(/\s+/g, ' ')
        .trim(),
      inner
    })
  }
  return out
}

/** 行顶对齐到栏内的基线网格。富文本行顶按"行首字体的升部"算：行首是数学字体
 *  （"𝑝. Signal-level enhancement…"，升部度量与正文字体不同）时会比同一行的
 *  其它片段低 4pt——同一条视觉行的两个片段进不了同一个基线组，行间距离也被
 *  算大/算小而把段落从行首带数学符号的那一行拆开（43d09c69/458a8897 每段都被拆成
 *  好几块）。同一栏里上下相邻的宽正文行是可靠的网格点：本行夹在两者正中才对，
 *  且 JSON bbox 的行顶（不受字体升部影响）确实在正中时才纠正 */
function alignLineTops(lines: Line[]): void {
  const sorted = [...lines].filter((l) => !l.skip).sort((a, b) => a.yTop - b.yTop)
  for (const l of sorted) {
    if (l.boxTop === undefined || l.x1 - l.x0 < 60 || l.wordCount < 4) continue
    // 横向重叠过半的上下最近行
    const over = (o: Line): boolean => Math.min(o.x1, l.x1) - Math.max(o.x0, l.x0) > (l.x1 - l.x0) * 0.5
    const above = [...sorted].reverse().find((o) => o.yTop < l.yTop - 3 && over(o))
    const below = sorted.find((o) => o.yTop > l.yTop + 3 && over(o))
    if (!above || !below || above.boxTop === undefined || below.boxTop === undefined) continue
    if (below.yTop - above.yTop > l.fontSize * 3.6) continue
    const mid = (above.yTop + below.yTop) / 2
    const boxMid = (above.boxTop + below.boxTop) / 2
    if (Math.abs(l.yTop - mid) > 2.5 && Math.abs(l.boxTop - boxMid) <= 2.5) l.yTop = mid
  }
}

/** 投稿模板的装订线行号：版心一侧每行正文配一个小字号整数（"36""37"…）。
 *  它们与正文行一一对应，按行数取众数时会当成"正文字号"（实测把 9pt 正文
 *  判成 4pt），随后缩进分段、标题判定、栏基线全部失效。按「纯数字 + 位于
 *  正文版心之外 + 成连续整数」整组剔除。 */
function dropMarginLineNumbers(lines: Line[]): { x0: number; x1: number } | null {
  const isNum = (l: Line): boolean => /^\d{1,4}$/.test(l.text.trim()) && l.x1 - l.x0 < 30
  const nums = lines.filter(isNum)
  if (nums.length < 4) return null
  const text = lines.filter((l) => !isNum(l) && l.wordCount >= 5)
  if (text.length < 4) return null
  // 版心左右边界：正文行 x0 的众数与最大 x1
  const hist = new Map<number, number>()
  for (const l of text) {
    const x = Math.round(l.x0 / 4) * 4
    hist.set(x, (hist.get(x) ?? 0) + 1)
  }
  const left = [...hist.entries()].sort((a, b) => b[1] - a[1])[0][0]
  const right = Math.max(...text.map((l) => l.x1))
  const margin = nums.filter((l) => l.x0 > right + 4 || l.x1 < left - 4)
  if (margin.length < 4) return null
  const vals = margin.map((l) => Number(l.text.trim())).sort((a, b) => a - b)
  let consec = 0
  for (let i = 1; i < vals.length; i++) if (vals[i] === vals[i - 1] + 1) consec++
  if (consec < margin.length * 0.5) return null
  // 装订线行号与正文行一一对应（几乎每条正文行旁都有一个）；参考文献的条目号
  // （"1 Chen H, Liu Z…"，号码在版心左缘之外）只对应每条条目的首行（约占三成），
  // 不能一起删——Science China 的文献编号曾被整组删掉。
  // 行顶按字体升部算，字号不同（行号 5pt / 正文 10pt）时同一基线的行顶差 4pt，
  // 按估算基线（行顶 + 0.8 字号）比较
  const baseY = (l: Line): number => l.yTop + l.fontSize * 0.8
  const covered = text.filter((t) => margin.some((n) => n.page === t.page && Math.abs(baseY(n) - baseY(t)) <= 3))
  if (covered.length < text.length * 0.6) return null
  for (const l of margin) l.skip = true
  return { x0: Math.min(...margin.map((l) => l.x0)), x1: Math.max(...margin.map((l) => l.x1)) }
}

/** 按其它页确定的行号栏位，剔除所有页上的行号：整页表格/插图的页没有"每条正文行
 *  旁都有行号"的证据，逐页判不出，行号会留下来并与同基线的表题拼成 "1 Table 5 …" */
function dropMarginLineNumbersEverywhere(perPage: { lines: Line[] }[], band: { x0: number; x1: number }): void {
  for (const { lines } of perPage)
    for (const l of lines)
      if (!l.skip && /^\d{1,3}$/.test(l.text.trim()) && l.x1 - l.x0 < 30 && l.x1 <= band.x1 + 3 && l.x0 >= band.x0 - 3)
        l.skip = true
}

interface WalkChar {
  x: number
  base: number
  size: number
  adv: number
  qh: number
  font: string
  bold: boolean
  italic: boolean
  /** 字形基线方向不水平（竖排文字的片段） */
  sideways?: true
}
interface WalkLine {
  chars: WalkChar[]
  /** 旋转排版（横排表格里的竖排表头、整页横排的表）：字形基线方向不水平。
   *  这类行的"基线 y"沿行变化，逐字符几何不能按横排规则用，调用方退回旧路径 */
  rot: boolean
  /** 方向不水平的非空白字符数 / 非空白字符总数（判定 rot 用） */
  rotN?: number
  solidN?: number
  /** 旋转字沿基线的纵向步进之和：负 = 自下而上读（整页顺时针转 90° 排版），正 = 自上而下 */
  rotDy?: number
}

/** 字体名里的粗体标志（PDF 字体常不带粗体标志位，只能看名字）。
 *  Computer Modern 的粗体叫 "CMBX10"（bold extended），名字里没有 bold */
const BOLD_FONT_RE = /bold|black|heavy|semibold|demi|cm(?:bx|ssbx|ssdc)/i
/** Computer Modern 的意大利体/斜体正文（CMTI10、CMSL10；数学斜体 CMMI 不算） */
const CM_ITALIC_RE = /cm(?:ti|sl|csci|ssli)\d/i

/** 取一页所有文本行的逐字符几何（与 asJSON 的文本行一一对应、同序）。
 *  walk 的回调签名：onChar(字符, 原点 [x, y]（自页顶向下）, 字体, 字号)。
 *  取不到（旧版绑定 / 回调抛错）时返回空数组，调用方回退到 asHTML 对齐的旧路径。
 *  字符本身不取自 walk：它对增补平面字符（数学斜体 𝑚、𝜽）只给低 16 位 */
function walkCharLines(stObj: unknown): WalkLine[] {
  const out: WalkLine[] = []
  const walker = stObj as { walk?: (w: Record<string, unknown>) => void }
  if (typeof walker.walk !== 'function') return out
  try {
    let cur: WalkLine | null = null
    const coord = (v: unknown, i: number): number => {
      const a = v as number[] | { x: number; y: number } | undefined
      return Number(Array.isArray(a) ? a[i] : i === 0 ? a?.x : a?.y)
    }
    // 字形的基线方向（左上→右上）：横排为 0，竖排/斜排偏离超过 5° 即旋转排版。
    // 空白字符没有字形轮廓，MuPDF 给它补的四边形是斜的，不能参与判定
    const rotated = (q: number[] | undefined): boolean => {
      if (!Array.isArray(q)) return false
      const dx = q[2] - q[0]
      const dy = q[3] - q[1]
      return Math.hypot(dx, dy) > 0.5 && Math.abs(dy) > Math.hypot(dx, dy) * 0.087
    }
    walker.walk({
      beginLine: () => {
        cur = { chars: [], rot: false, rotN: 0, solidN: 0, rotDy: 0 }
        out.push(cur)
      },
      // 过半的非空白字方向不水平才算旋转排版（个别字形的四边形异常不代表整行）
      endLine: () => {
        if (cur) cur.rot = (cur.rotN ?? 0) * 2 > (cur.solidN ?? 0)
      },
      onImageBlock: () => {},
      onVector: () => {},
      onChar: (_c: unknown, origin: unknown, font: unknown, size: number, quad: unknown) => {
        if (!cur) return
        // 字形的四边形 [左上 x, y, 右上 x, y, …]：宽度即步进
        const q = quad as number[] | undefined
        const adv = Array.isArray(q) ? Math.hypot(q[2] - q[0], q[3] - q[1]) : 0
        const isSpace = typeof _c === 'string' && /^\s$/.test(_c)
        const sideways = !isSpace && rotated(q)
        if (!isSpace) {
          cur.solidN = (cur.solidN ?? 0) + 1
          if (sideways) {
            cur.rotN = (cur.rotN ?? 0) + 1
            cur.rotDy = (cur.rotDy ?? 0) + (q?.[3] ?? 0) - (q?.[1] ?? 0)
          }
        }
        const f = font as { isBold?: () => boolean; isItalic?: () => boolean; getName?: () => string } | undefined
        let name = ''
        try {
          name = f?.getName?.() ?? ''
        } catch {
          name = ''
        }
        const flags = (): [boolean, boolean] => {
          try {
            return [!!f?.isBold?.(), !!f?.isItalic?.()]
          } catch {
            return [false, false]
          }
        }
        const [flagBold, flagItalic] = flags()
        cur.chars.push({
          x: coord(origin, 0),
          base: coord(origin, 1),
          size: Number(size) || 0,
          adv: adv > 0 && adv < 200 ? adv : 0,
          // 字框高（升部到降部）：只随纵向缩放变化，用来识别横向拉伸（见 calibrateFontStretch）；
          // 空白字符的四边形是补出来的，不取
          qh: Array.isArray(q) && !isSpace ? Math.abs(q[5] - q[1]) : 0,
          font: name,
          bold: flagBold || BOLD_FONT_RE.test(name),
          italic: flagItalic || /italic|oblique/i.test(name) || CM_ITALIC_RE.test(name),
          ...(sideways ? { sideways: true as const } : {})
        })
      }
    })
  } catch {
    return []
  }
  return out
}

/** 横向拉伸的字（标题撑满版心）在 MuPDF 里字号按字形变换矩阵的行列式折算，比真实的
 *  纵向字号大（13.8pt 拉宽 1.23 倍 → 17），按它算出的行顶偏高、同一标题的两行字号
 *  不同而拼不回去。同一字体的"字框高 / 字号"是常数，横向拉伸只会让这个比值变小：
 *  取全篇同一字体中占比不小（≥12% 字符）的最大比值作基准，把字号还原成纵向字号。
 *  某字体全篇都是拉伸的时无从校正，保持原值；还原幅度封顶 40%，防止异常字框把
 *  正常字缩小 */
function calibrateFontStretch(pageLines: Line[][]): void {
  const ratioOf = (c: CharInfo): number => c.qh / c.size
  // 字体名 → 该字体的全部字符
  const byFont = new Map<string, CharInfo[]>()
  for (const lines of pageLines)
    for (const l of lines)
      if (l.chars)
        for (const c of l.chars)
          // 比值离谱的字（字框高是字号的好几倍或几乎为零）不参与：同一字体内部自成一簇，不影响别的字体
          if (c.size > 0 && c.qh > 0 && c.qh / c.size >= 0.3 && c.qh / c.size <= 4) {
            const arr = byFont.get(c.font)
            if (arr) arr.push(c)
            else byFont.set(c.font, [c])
          }
  for (const chars of byFont.values()) {
    // 比值（2% 一档）→ 字符数
    const hist = new Map<number, number>()
    for (const c of chars) {
      const k = Math.round(ratioOf(c) * 50) / 50
      hist.set(k, (hist.get(k) ?? 0) + 1)
    }
    // 从最高档往下累计，累计到 ≥12% 字符的那一档就是"没拉伸"的那一簇
    let acc = 0
    let floor = 0
    for (const k of [...hist.keys()].sort((a, b) => b - a)) {
      acc += hist.get(k)!
      floor = k
      if (acc >= chars.length * 0.12) break
    }
    // 基准只算这一簇（基准档上下 3% 以内）的字，更高处的零星异常字框不算在内
    let sum = 0
    let n = 0
    for (const c of chars) {
      const r = ratioOf(c)
      if (r >= floor - 0.03 && r <= floor + 0.03) {
        sum += r
        n++
      }
    }
    if (n === 0) continue
    const ref = sum / n
    for (const c of chars) {
      const vsize = c.qh / ref
      if (vsize < c.size) c.size = Math.max(c.size * 0.6, vsize)
    }
    if ((globalThis as { __plCal?: boolean }).__plCal)
      console.log(`[cal] ${chars[0].font} n=${chars.length} floor=${floor} ref=${ref.toFixed(4)} topBuckets=${[...hist.entries()].sort((a, b) => b[0] - a[0]).slice(0, 6).map(([k, v]) => `${k}:${v}`).join(' ')}`)
  }
}

/** 一行字符的主要字号与基线：字号取"占比 ≥25% 的最大字号"（行首的下标不算主字号），
 *  基线取该字号字符的众数 */
function mainMetrics(chars: CharInfo[]): { size: number; base: number } | null {
  let nonSpace = 0
  const sizeHist = new Map<number, number>()
  for (const c of chars) {
    if (c.c === ' ') continue
    nonSpace++
    const k = Math.round(c.size * 10) / 10
    sizeHist.set(k, (sizeHist.get(k) ?? 0) + 1)
  }
  if (nonSpace === 0) return null
  // 主字号：占比 ≥25% 的最大字号（行首的引用上标不算主字号）
  let size = 0
  let fallback = 0
  let fallbackN = 0
  for (const [s, n] of sizeHist) {
    if (n >= nonSpace * 0.25 && s > size) size = s
    if (n > fallbackN) {
      fallbackN = n
      fallback = s
    }
  }
  if (!(size > 0)) size = fallback
  // 小型大写的标题：每个词的首字母用整字号、其余字母缩到八成（"M" 17pt + "ACHINES"
  // 13.8pt，整字号只占 12%）。全行同基线、字号都不小于最大字号的 75% 时，这些字都是
  // 正文字，主字号取最大值——按占比会取到八成字号，同一标题两行字号不同而拼不回去
  {
    const maxS = Math.max(...sizeHist.keys())
    let minS = Number.POSITIVE_INFINITY
    let sum = 0
    for (const c of chars) {
      if (c.c === ' ') continue
      minS = Math.min(minS, c.size)
      sum += c.base
    }
    const meanBase = sum / nonSpace
    if (minS >= maxS * 0.75 && chars.every((c) => c.c === ' ' || Math.abs(c.base - meanBase) <= maxS * 0.12))
      size = maxS
  }
  const baseHist = new Map<number, number>()
  for (const c of chars) {
    if (c.c === ' ' || Math.abs(c.size - size) > 0.26) continue
    const k = Math.round(c.base * 2) / 2
    baseHist.set(k, (baseHist.get(k) ?? 0) + 1)
  }
  let bucket = 0
  let bucketN = -1
  for (const [b, n] of baseHist)
    if (n > bucketN) {
      bucketN = n
      bucket = b
    }
  let sum = 0
  let cnt = 0
  for (const c of chars) {
    if (c.c === ' ' || Math.abs(c.size - size) > 0.26 || Math.abs(c.base - bucket) > 0.26) continue
    sum += c.base
    cnt++
  }
  return { size, base: cnt ? sum / cnt : bucket }
}

/** 字符相对主基线是上标还是下标：字号 < 0.8×主字号，且基线偏离超过 0.1 字高 */
const scriptOf = (c: CharInfo, base: number, size: number): 'sub' | 'sup' | '' =>
  c.size > 0 && c.size < size * 0.8
    ? c.base > base + size * 0.1
      ? 'sub'
      : c.base < base - size * 0.1
        ? 'sup'
        : ''
    : ''

/** 由逐字符数据生成行内格式 HTML（只保留 b/i/sub/sup）。
 *  asHTML 的上下标以上一个字符的基线为参照：下标之后的正常字号文字会被整段标成 <sup>。
 *  这里一律相对本行主基线判定 */
function richFromChars(chars: CharInfo[], base: number, size: number): string {
  const esc = (c: string): string => (c === '&' ? '&amp;' : c === '<' ? '&lt;' : c === '>' ? '&gt;' : c)
  const openTags = (key: string): string =>
    key
      .split('')
      .map((k) => `<${k === 'b' ? 'b' : k === 'i' ? 'i' : k === 's' ? 'sub' : 'sup'}>`)
      .join('')
  const closeTags = (key: string): string =>
    key
      .split('')
      .reverse()
      .map((k) => `</${k === 'b' ? 'b' : k === 'i' ? 'i' : k === 's' ? 'sub' : 'sup'}>`)
      .join('')
  let out = ''
  let open = ''
  for (const c of chars) {
    const key = `${c.bold ? 'b' : ''}${c.italic ? 'i' : ''}${scriptOf(c, base, size) === 'sub' ? 's' : scriptOf(c, base, size) === 'sup' ? 'p' : ''}`
    if (key !== open) {
      if (open) out += closeTags(open)
      open = key
      if (open) out += openTags(open)
    }
    out += esc(c.c)
  }
  if (open) out += closeTags(open)
  return out.trim()
}

/** 调试：globalThis.__plTrace = 页码 时，打印该页在各后处理阶段之后的块，
 *  用来定位是哪一步把结构改坏（不设则零开销）。 */
function traceStage(stage: string, blocks: ReflowBlock[]): void {
  const pg = (globalThis as { __plTrace?: number }).__plTrace
  if (!pg) return
  const rows = blocks.filter((b) => b.page === pg && b.kind !== 'formula')
  console.log(`
[trace:${stage}] p${pg} ${rows.length} 块`)
  for (const b of rows)
    console.log(`   ${b.kind}${b.role ? '/' + b.role : ''} top=${b.top?.toFixed?.(0)} [${b.text.length}] ${b.text.slice(0, 70)}`)
}

/* ── 扫描件文字识别 ──
   扫描件式 PDF 是"整页一张图 + 隐形 OCR 文字层"（或者没有文字层）。那一层文字不光内容
   常错（英文被认成 "falllt"、"Inethod"），行框也会偏（错开一个字、整行上移半行），没法在
   它上面修修补补：主进程用 PP-OCR 的检测 + 识别模型在页面图上自己找行、自己认，这里把
   识别出的文字行做成一份"结构化文本"，顶替这一页原来的文字层——后面的排版逻辑照旧，
   只认行、行框和逐字符几何。不挂识别器（单测、离线脚本）就没有这一步。 */

/** 主进程识别器（经 IPC），阅读器启动时用 setOcrRecognizer 挂上 */
export interface OcrRecognizer {
  /** 这份 PDF 里要整页识别的页（页码从 1 起） */
  detectPages(readingId: number): Promise<number[]>
  /** 整页识别，返回与 pages 同序的文字行 */
  recognizePages(readingId: number, pages: number[]): Promise<OcrRecognizeResult>
}

export interface ExtractOptions {
  /** 书架里的文献 id：识别在主进程里按它取 PDF，所以给了它才做扫描件文字识别 */
  readingId?: number
}

let ocrRecognizer: OcrRecognizer | null = null

/** 挂上主进程的识别器；传 null 关掉 */
export function setOcrRecognizer(r: OcrRecognizer | null): void {
  ocrRecognizer = r
}

/**
 * 把识别出的文字行做成 MuPDF 结构化文本的同形替身：asJSON 给排版管线读行文字与行框，
 * walk 给出逐字符几何（与 JSON 里的行一一对应、同序）。字符在行的墨迹范围内等距排开，
 * 基线和字号取识别侧估的值；扫描件上没有可靠的字体信息，行内一律常规字重
 */
function ocrStext(lines: OcrPageLine[]): { asJSON: () => string; walk: (walker: Record<string, unknown>) => void } {
  const rows = lines.map((l) => {
    const bbox = { x: l.x, y: l.y, w: l.w, h: l.h }
    return { text: l.text, bbox, base: l.base, size: l.size }
  })
  const json = JSON.stringify({
    blocks: rows.map((r) => ({ type: 'text', bbox: r.bbox, lines: [{ text: r.text, bbox: r.bbox }] })),
  })
  return {
    asJSON: () => json,
    walk: (walker) => {
      const beginLine = walker.beginLine as (() => void) | undefined
      const endLine = walker.endLine as (() => void) | undefined
      const onChar = walker.onChar as
        | ((c: string, origin: number[], font: unknown, size: number, quad: number[]) => void)
        | undefined
      for (const r of rows) {
        beginLine?.()
        const cps = [...r.text]
        // 行框两端到墨迹就止：末尾补小半个字的步进，最后一个字才有一点宽度
        const adv = cps.length ? (r.bbox.w + r.size * 0.25) / cps.length : r.bbox.w
        const top = r.base - r.size * 0.8
        const bot = r.base + r.size * 0.2
        for (let k = 0; k < cps.length; k++) {
          const x = r.bbox.x + k * adv
          onChar?.(cps[k], [x, r.base], {}, r.size, [x, top, x + adv, top, x, bot, x + adv, bot])
        }
        endLine?.()
      }
    },
  }
}

export async function extractReflowBlocksMupdf(
  pages: MupdfPageLike[],
  opts: ExtractOptions = {}
): Promise<ReflowBlock[]> {
  // 扫描件：这些页的文字层不可信，改用识别出的文字行
  const ocrPages = new Set<number>()
  if (ocrRecognizer && opts.readingId !== undefined) {
    try {
      for (const n of await ocrRecognizer.detectPages(opts.readingId)) ocrPages.add(n)
    } catch (err) {
      console.warn('[paperlite] 扫描页检测失败，按 PDF 自带的文字层处理', err)
    }
  }
  const perPage: { lines: Line[]; height: number; width: number }[] = []
  const imgRects: Array<{ page: number; x0: number; y0: number; x1: number; y1: number }> = []
  // 装订线行号的栏位（逐页判定成功的页），用于整篇统一剔除
  const marginLineBands: Array<{ x0: number; x1: number }> = []
  // 各页的行与字号来源：全篇取完后做字号校正，再逐页收尾（见循环之后）
  const pageLines: Line[][] = []
  const pageGeo: Array<Array<{ rich?: number; json: number }>> = []
  for (let p = 0; p < pages.length; p++) {
    let stObj = pages[p].toStructuredText()
    // 扫描页：用识别出的文字行顶替这一页原来的文字层
    if (ocrRecognizer && ocrPages.has(p + 1) && opts.readingId !== undefined) {
      try {
        const got = (await ocrRecognizer.recognizePages(opts.readingId, [p + 1])).pages?.[0]
        if (got && got.length > 0) stObj = ocrStext(got)
      } catch (err) {
        console.warn(`[paperlite] 第 ${p + 1} 页文字识别失败，沿用 PDF 自带的文字层`, err)
      }
    }
    const stext = JSON.parse(stObj.asJSON())
    // 富文本行（span 级字体）：解析失败不影响主流程
    let richLines: RichLine[] = []
    try {
      const toHtml = stObj.asHTML
      if (typeof toHtml === 'function') richLines = parseRichLines(String(toHtml.call(stObj, 1)))
    } catch {
      richLines = []
    }
    // 图像块边界（插图）：图内文字（流程图标签/结构图公式）会被文本层
    // 当成 formula 块单独裁图，形成"插图上叠一排重复小图" —— 用图像 bbox
    // 在提取阶段过滤，不依赖 pdf.js 渲染管线是否可用
    for (const b of stext.blocks as Array<{ type?: string; bbox?: { x: number; y: number; w: number; h: number } }>) {
      if (b.type !== 'image' || !b.bbox) continue
      imgRects.push({
        page: p + 1,
        x0: b.bbox.x,
        y0: b.bbox.y,
        x1: b.bbox.x + b.bbox.w,
        y1: b.bbox.y + b.bbox.h
      })
    }
    // 图表内部标签微小块（宽 <45pt 的真文本，如 Fig.3 的 "Xincep="/"6664"）：
    // 页内 ≥4 个时视为图表标签群，整组跳过（图片裁剪已含视觉信息）。
    // 豁免引用条目标记 "[n]"——丢了标记，参考文献条目会连成一片、
    // 编号错位插进上一条结尾
    const isCitMarker = (
      b: { type: string; bbox: { w: number }; lines?: Array<{ text?: string }> }
    ): boolean => {
      const ls = b.lines ?? []
      return ls.length === 1 && /^\[\s*\d{1,3}\s*\]$/.test((ls[0].text ?? '').trim())
    }
    // 图内标签的判据改为"几何上落在图像块内"：原"页内 ≥4 个微块整组跳过"
    // 会把公式碎片（"rt = R"/"Yv, Ŷt"/"(11)" 宽都 <45pt）当图表标签删掉，
    // 聚类时公式缺胳膊少腿
    const inImageRect = (
      b: { type: string; bbox?: { x: number; y: number; w: number; h: number } }
    ): boolean => {
      if (!b.bbox) return false
      const cx = b.bbox.x + b.bbox.w / 2
      const cy = b.bbox.y + b.bbox.h / 2
      return imgRects.some(
        (r) => r.page === p + 1 && cx >= r.x0 && cx <= r.x1 && cy >= r.y0 && cy <= r.y1
      )
    }
    const tinyBlocks = stext.blocks.filter(
      (
        b: {
          type: string
          bbox: { x: number; y: number; w: number; h: number }
          lines?: Array<{ text?: string }>
        }
      ) =>
        b.type === 'text' &&
        b.bbox.w < 45 &&
        (b.lines ?? []).every((l: { text?: string }) => (l.text ?? '').length <= 30) &&
        !isCitMarker(b) &&
        inImageRect(b)
    )
    const skipTiny = tinyBlocks.length > 0 ? new Set(tinyBlocks) : null
    const lines: Line[] = []
    // 每条行的字号来源（与 lines 同下标）：对上的富文本字号 / JSON 字体字号
    const rawGeo: Array<{ rich?: number; json: number }> = []
    // 逐字符几何：与下面的 JSON 文本行一一对应、同序（含被跳过的微块的行）
    const walkLines = walkCharLines(stObj)
    let walkIdx = 0
    for (const block of stext.blocks) {
      const blockLines = block.lines ?? []
      if (skipTiny?.has(block)) {
        walkIdx += blockLines.length
        continue
      }
      for (const l of blockLines) {
        const wl = walkLines[walkIdx++]
        // 页边竖排的标签（Eksp 首页右缘的 "Indexed by:"）被 MuPDF 并进了相邻的横排行：整行不算
        // 旋转行，但其中连续 ≥3 个字方向不水平的片段是竖排文字，从行里切掉（标题曾带着 "Indexed by:"）
        if (wl && !wl.rot && wl.chars.some((c) => c.sideways) && [...(l.text ?? '')].length === wl.chars.length) {
          const cps = [...(l.text ?? '')]
          const cut = cps.map(() => false)
          let run = 0
          let cutN = 0
          for (let k = 0; k < cps.length; k++) {
            if (!wl.chars[k].sideways) {
              run = 0
              continue
            }
            run++
            // 连续的旋转字整体是竖排片段
            if (run >= 3) for (let j = k - run + 1; j <= k; j++) cut[j] = true
          }
          // 片段内部夹的空白（两个词之间的 " " 字形方向不判定）
          for (let k = 1; k + 1 < cps.length; k++) if (!cut[k] && cut[k - 1] && cut[k + 1]) cut[k] = true
          for (let k = 0; k < cps.length; k++) if (cut[k]) cutN++
          if (cutN > 0 && cutN * 2 < cps.length) {
            l.text = cps.filter((_, k) => !cut[k]).join('')
            wl.chars = wl.chars.filter((_, k) => !cut[k])
          }
        }
        let text = (l.text ?? '').replace(/\s+/g, ' ').trim()
        if (!text) continue
        // 页边的检索标签（Eksp 首页右缘的小字 "Indexed by:"，右侧跟着数据库 logo）：夹在标题行右边，
        // 会在视觉行合并时被接到标题行尾。整行只有这几个词的窄行不要
        const bb = l.bbox
        if (bb.w < 90 && /^(?:indexed (?:by|in)|downloaded from)\s*[:：]?$/i.test(text)) continue
        let words: string[] = text.split(/\s+/).filter(Boolean)
        let shortWords = words.filter((w: string) => w.replace(/[^A-Za-z0-9\u4e00-\u9fff]/g, '').length <= 1).length
        let mathChars = 0
        for (const ch of text.replace(/\s/g, '')) {
          if (/[\u2200-\u22FF\u2190-\u21FF\u2A00-\u2AFF\u{1D400}-\u{1D7FF}\u0370-\u03FF]/u.test(ch)) mathChars++
        }
        let chars = text.replace(/\s/g, '')
        // 字体类别：MuPDF 的 family 字段常一律返回 serif，需结合字体名判断
        // （如 Formata/Arial = 无衬线，Times/Georgia = 衬线，Courier/Code = 等宽）
        const fmeta = (l.font ?? {}) as { family?: string; name?: string; size?: number; weight?: string }
        // JSON 里 l.font 是"字体对象数组"（[{name, family, weight, style, size}]）：
        // 按单个对象取 weight/name/size 永远取不到——粗体只能靠富文本 <b>，
        // 没有富文本的行（PDF 无字体标志位）标题判定全部失效
        const fontList: Array<{ name?: string; family?: string; weight?: string; size?: number }> =
          Array.isArray(l.font) ? l.font : l.font ? [fmeta] : []
        const bold = fontList.some((f) =>
          /bold|black|heavy|semibold|demi/i.test(`${f.name ?? ''} ${f.weight ?? ''}`)
        )
        const fam = fontList.map((f) => `${f.family ?? ''} ${f.name ?? ''}`).join(' ').toLowerCase()
        // CMTT/LMTT/zi4 是 LaTeX 里当等宽用的字体名（Computer Modern Typewriter、
        // Latin Modern Mono、Inconsolata）；LinLibertineT 不是（T 是 Type1 命名后缀）
        const fontKind: 'serif' | 'sans' | 'mono' =
          /mono|courier|consol|code|cica|typewriter|cmtt|lmtt|zi4/.test(fam)
            ? 'mono'
            : /sans|formata|arial|helvet|calibri|verdana|gothic|grotesk|roboto|lato|inter|poppins/.test(fam)
              ? 'sans'
              : 'serif'
        // 匹配同基线、同左边界、同前缀的富文本行
        // asHTML 的行 y 是基线附近、asJSON 的 bbox.y 是行顶，二者常差 3-5pt：
        // 先按前缀/左边界筛选，再取 y 最近的一行（容差 6pt）
        const richCand = richLines
          .filter(
            (r) =>
              Math.abs(r.x - bb.x) <= 6 &&
              r.plain.slice(0, 20) === text.slice(0, 20)
          )
          .sort((a, b) => Math.abs(a.y - bb.y) - Math.abs(b.y - bb.y))
        const richLine =
          richCand[0] && Math.abs(richCand[0].y - bb.y) <= 6 ? richCand[0] : undefined
        const rich = richLine?.inner
        // 逐字符几何优先：字符取自 JSON 文本、几何取自 walk；空白折叠规则与上面一致
        let charInfo: CharInfo[] | undefined
        if (wl && !wl.rot && wl.chars.length > 0 && [...(l.text ?? '')].length === wl.chars.length) {
          const built: CharInfo[] = []
          let k = 0
          for (const cp of l.text as string) {
            const wc = wl.chars[k++]
            if (/\s/.test(cp)) {
              if (built.length > 0 && built[built.length - 1].c !== ' ') built.push({ c: ' ', ...wc })
            } else built.push({ c: cp, ...wc })
          }
          while (built.length > 0 && built[built.length - 1].c === ' ') built.pop()
          if (built.map((c) => c.c).join('') !== text) charInfo = undefined
          else {
            charInfo = built
            // 数学记号与相邻文字之间没有空格字符、但横向留白已有词间空格那么宽（LaTeX 的数学
            // 斜体校正："𝑠𝑡denotes"、"𝛾are"——前一个字是下标/数学体时 MuPDF 不补空格）：
            // 按几何补空格。只补数学字符两侧，正文词间的空格字符本来就有
            let spaced = false
            for (let n = 1; n < built.length; n++) {
              const a = built[n - 1]
              const b = built[n]
              if (a.c === ' ' || b.c === ' ' || !(a.adv > 0)) continue
              const em = Math.max(a.size, b.size, 6)
              if (b.x - (a.x + a.adv) >= em * 0.22 && (MATH_CHAR_RE.test(a.c) || MATH_CHAR_RE.test(b.c))) {
                built.splice(n++, 0, {
                  c: ' ',
                  x: (a.x + a.adv + b.x) / 2,
                  base: 0,
                  size: 0,
                  adv: 0,
                  qh: 0,
                  font: '',
                  bold: false,
                  italic: false
                })
                spaced = true
              }
            }
            if (spaced) {
              text = built
                .map((c) => c.c)
                .join('')
                .replace(/\s+/g, ' ')
                .trim()
              words = text.split(/\s+/).filter(Boolean)
              shortWords = words.filter((w: string) => w.replace(/[^A-Za-z0-9\u4e00-\u9fff]/g, '').length <= 1).length
              chars = text.replace(/\s/g, '')
              mathChars = 0
              for (const ch of chars) if (MATH_CHAR_RE.test(ch)) mathChars++
            }
            // 字号失真的字（Type3 字体的升部降部是乱的：一个 "!" 报 0.12pt、字框高 120pt）会把整行
            // 字号带偏：按本行其余字的主字号修补，其余字都失真时整行退回富文本行。
            // 字框高不作为判据——数学字体（Cambria Math）的字框高常是字号的好几倍，但全字体一致
            const bad = built.filter((c) => c.c !== ' ' && c.size < 0.5)
            if (bad.length > 0) {
              const good = mainMetrics(built.filter((c) => c.c === ' ' || !bad.includes(c)))
              if (!good) charInfo = undefined
              else
                for (const c of bad) {
                  c.size = good.size
                  c.qh = good.size
                }
            }
          }
        }
        // 没有逐字符数据时回退：行顶/字号取对上的 asHTML 富文本行（其 top 按字体升部算、
        // span 的 font-size 是真实字号）；JSON 的行 bbox 高与字号没有稳定比例（全小写行 4pt、
        // 带大写 9pt、Elsevier 正文 13pt），没对上富文本的行先按 bbox 高，
        // 整页提取完后按本页的"富文本字号 / JSON 字号"比例换算（见循环之后）。
        // 有逐字符数据的行，主字号、基线、行顶、行内格式在全篇字号校正之后统一算（见循环之后）
        const richGeo = !charInfo && richLine && richLine.size && richLine.size > 0 ? richLine : undefined
        const realSize = richGeo ? richGeo.size! : bb.h
        const lineTop = richGeo ? richGeo.y : bb.y
        const richText = charInfo ? undefined : rich
        // 比例换算的样本：已知真实字号的行（富文本；逐字符的行在循环之后补上）配上 JSON 的取整字号
        rawGeo.push({
          rich: richGeo?.size,
          json: fontList.find((f) => (f.size ?? 0) > 0)?.size ?? 0
        })
        // 行是否整行粗体。MuPDF 的行级 font 只给首个 span 的字体，
        // "Evaluation Metrics. We evaluate…"（粗体小标题 + 正文）会被整行判粗，
        // 随后被当成标题并吞掉后面几段。以粗体之外是否还有文字为准：
        // 有逐字符数据时看每个字的粗体标志，否则看富文本里的 <b>
        const firstChar = charInfo?.find((c) => c.c !== ' ')
        const richBold = charInfo
          ? charInfo.some((c) => c.c !== ' ' && c.bold)
          : richText !== undefined && /<b>[\s\S]*?<\/b>/.test(richText)
        const fullBold = charInfo
          ? richBold && charInfo.every((c) => c.c === ' ' || c.bold)
          : richBold
            ? (richText ?? '').replace(/<b>[\s\S]*?<\/b>/g, '').replace(/<[^>]+>/g, '').trim().length === 0
            : bold
        lines.push({
          page: p + 1,
          rot: !!wl?.rot,
          ...(wl?.rot
            ? {
                rotBox: { x0: bb.x, y0: bb.y, x1: bb.x + bb.w, y1: bb.y + bb.h },
                rotUp: (wl.rotDy ?? 0) < 0
              }
            : {}),
          yTop: lineTop,
          boxTop: bb.y,
          x0: bb.x,
          x1: bb.x + bb.w,
          fontSize: realSize,
          text,
          rich: richText,
          chars: charInfo,
          spBefore: charInfo ? /^\s/.test(l.text as string) : undefined,
          spAfter: charInfo && /\s$/.test(l.text as string) ? true : charInfo ? false : undefined,
          fontKind,
          bold: fullBold,
          leadBold: richBold && !fullBold && (charInfo ? !!firstChar?.bold : /^\s*<b>/.test(richText ?? '')),
          html: text.replace(/[&<>"]/g, (c: string) => (({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' } as Record<string, string>)[c])),
          mathRatio: 0,
          charMathRatio: chars.length ? mathChars / chars.length : 0,
          shortFragRatio: words.length ? shortWords / words.length : 0,
          fragCount: words.length,
          wordCount: words.length,
          eqNumbered: EQ_NUM_TAIL_RE.test(text)
        })
      }
    }
    pageLines.push(lines)
    pageGeo.push(rawGeo)
    // 整篇提取在渲染线程上是同步跑的（一篇十几页要零点几到两秒）：逐页让出主线程，
    // 导入十来篇后后台预翻译时不至于把界面连着冻住
    if (p + 1 < pages.length) await new Promise((r) => setTimeout(r, 0))
  }
  // 横向拉伸的字号校正要用同一字体在全篇的统计（见 calibrateFontStretch）：全篇取完后
  // 统一还原字号，再按还原后的字号重算各行的主字号、基线与行顶
  calibrateFontStretch(pageLines)
  for (let p = 0; p < pages.length; p++) {
    const lines = pageLines[p]
    const rawGeo = pageGeo[p]
    for (let i = 0; i < lines.length; i++) {
      const l = lines[i]
      const dbgCal = (globalThis as { __plCalLine?: string }).__plCalLine ?? ''
      const dbgPg = /^\*p(\d+)\*$/.exec(dbgCal)
      if ((dbgCal === '*top*' && l.page === 1 && l.yTop < 140) || (dbgPg && l.page === Number(dbgPg[1]) && l.yTop > 500 && l.yTop < 546))
        console.log(`[cal-line] "${l.text.slice(0, 40)}" y=${l.yTop.toFixed(1)} fs=${l.fontSize.toFixed(2)} base=${l.base} chars=${l.chars ? l.chars.slice(0, 3).map((c) => `${c.c}/${c.size.toFixed(2)}/${c.base.toFixed(2)}/${c.qh.toFixed(2)}`).join(' ') : 'none'}`)
      if (!l.chars) continue
      const geo = mainMetrics(l.chars)
      if (dbgCal === l.text.trim() || dbgCal === '*all*')
        console.log(
          `[cal-line] "${l.text}" p${l.page} y=${l.yTop.toFixed(1)} bold=${l.bold} geo=${JSON.stringify(geo)} chars=${l.chars.slice(0, 5).map((c) => `${c.c}/${c.size}/${c.qh}/${c.font}${c.bold ? '/B' : ''}`).join(' ')}`
        )
      if (!geo) continue
      l.fontSize = geo.size
      l.base = geo.base
      l.yTop = geo.base - geo.size * 0.8
      l.rich = richFromChars(l.chars, geo.base, geo.size)
      rawGeo[i] = { rich: geo.size, json: rawGeo[i].json }
    }
    // 没对上富文本的行（富文本与 JSON 的行切分不一致、PDF 无文本层字体信息）：
    // bbox 高与富文本字号不在一个尺度上（Elsevier 正文 bbox 13pt / 字号 8pt），
    // 直接用会把普通正文行判成大字号标题。JSON 的 font.size 是取整后的真实字号
    // （9.9pt → 9，10.0pt → 10），按本页"富文本字号 / JSON 字号"的中位比例还原
    {
      const ratios = rawGeo
        .filter((r) => r.rich !== undefined && r.json > 0)
        .map((r) => r.rich! / r.json)
        .sort((a, b) => a - b)
      const ratio = ratios.length >= 5 ? ratios[Math.floor(ratios.length / 2)] : 0
      if (ratio > 0)
        for (let i = 0; i < lines.length; i++) {
          const r = rawGeo[i]
          if (r.rich === undefined && r.json > 0) lines[i].fontSize = r.json * ratio
        }
    }
    const lnBand = dropMarginLineNumbers(lines)
    if (lnBand) marginLineBands.push(lnBand)
    alignLineTops(lines)
    const bounds = pages[p].getBounds()
    perPage.push({ lines, height: bounds[3] - bounds[1], width: bounds[2] - bounds[0] })
  }
  if (marginLineBands.length > 0)
    dropMarginLineNumbersEverywhere(perPage, {
      x0: Math.min(...marginLineBands.map((b) => b.x0)),
      x1: Math.max(...marginLineBands.map((b) => b.x1))
    })
  // 符号字体出的字符算数学字符（老 Springer 的 AdvP4C4E74：ð45Þ 是公式编号 (45)）
  markSymbolFontChars(perPage)
  // 出版社逐页印在页顶/页底的版权与开放获取声明（Data in Brief："© 2023 The Author(s). Published by
  // Elsevier Inc. / This is an open access article under the CC BY license / (http://creativecommons.org/
  // licenses/by/4.0/)"）排在页顶 7.5% 之外，dropRunningHeads 的页眉区够不着；它和左边栏的关键词
  // 同一基线，被并成一行 "Speed Fluctuation (http://creativecommons…)"。与 pdf.js 管线一致，
  // 版权样板行直接丢：短行或在页顶 12%/页底 12% 内的才丢；开放获取声明只在页顶/页底处理，
  // 且混在行里时只摘掉声明片段（正文里的数据可用性声明不动）
  const CC_FRAG_RE = /\(?\s*https?:\/\/creativecommons\.org\/licenses\/[^\s)]*\s*\)?|this is an open access article under the [A-Z][A-Z -]*license/gi
  for (const pg of perPage) {
    pg.lines = pg.lines.filter((l) => {
      if (l.image) return true
      const t = l.text
      // 小开本（Data in Brief 页高 639pt）版心从 7% 开始，页顶声明占到 15%
      const edge = l.yTop < pg.height * 0.15 || l.yTop > pg.height * 0.9
      if (CC_LICENSE_LINE_RE.test(t)) {
        // 只处理整行就是声明的短行。页底的开放获取声明（"…under the terms and conditions of the
        // Creative Commons Attribution (CC BY) license (https://creativecommons…/)"）是正文
        if (!edge || t.trim().length > 70) return true
        // 声明片段在行首或行尾：摘掉片段，留下同一行里的其他文字
        const m = CC_FRAG_RE.exec(t)
        if (!m) return false
        const before = t.slice(0, m.index).trim()
        const after = t.slice(m.index + m[0].length).trim()
        if (before.length > 0 && after.length > 0) return true
        const rest = before || after
        if (rest.replace(/[\s|]/g, '').length < 2) return false
        l.text = rest
        l.html = escapeHtmlStr(rest)
        l.rich = undefined
        if (l.chars) {
          let n = 0
          for (const c of l.chars) {
            if (n >= rest.length) break
            if (c.c.trim()) n++
            l.x1 = c.x + c.adv
          }
        }
        return true
      }
      if (!COPYRIGHT_LINE_RE.test(t)) return true
      // 带版权署名的图注/表注（"…© 2023 IEEE. Reprinted with permission."）不是版权行
      if (/^\s*(?:fig(?:ure)?[.．]?|tab[a-z]{0,3}|图|表)\s*[A-Z]?\d/i.test(t)) return true
      if (edge) return false
      // 版心中间的：整行以版权标记起头的才算（"Authorized licensed use limited to…"）
      return !/^\s*(?:©|\d{4}-\d{3,5}[XS]?[/.]?\s*©|authorized licensed use|downloaded from|personal use is permitted)/i.test(t)
    })
  }
  const kept = dropRunningHeads(perPage)
   const bodyLines = perPage.flatMap((p) => p.lines).filter((l) => !l.image)
  if ((globalThis as { __plRawPage?: number }).__plRawPage)
    for (const l of perPage[(globalThis as { __plRawPage?: number }).__plRawPage! - 1].lines)
      console.log(`[raw] y=${l.yTop.toFixed(1)} box=${(l.boxTop ?? 0).toFixed(1)} x=${l.x0.toFixed(1)}..${l.x1.toFixed(1)} fs=${l.fontSize.toFixed(1)}${l.rot ? ' ROT' : ''}${l.image ? ' IMG' : ''} | ${l.text.slice(0, 60)}`)
  if ((globalThis as { __plRawPage?: number }).__plRawPage) console.log('[raw] bodySize pending')
  // 正文字号：取字符数最多的字号（0.5pt 量化）。中位数会被大量小字号脚注
  // 拉低（Elsevier 11pt 正文 + 7pt 脚注 → 中位数落到 9），使标题 fontScale
  // 虚高、渲染成超大字号；按行数取众数则会被"一行一个"的小字行拉偏
  // （图表刻度、脚注标记），按字符数加权最稳
  const bodySize = ((): number => {
    const hist = new Map<number, number>()
    for (const l of bodyLines) {
      if (l.fontSize <= 0) continue
      const k = Math.round(l.fontSize * 2) / 2
      hist.set(k, (hist.get(k) ?? 0) + l.text.length)
    }
    if (hist.size === 0) return 10
    const total = [...hist.values()].reduce((x, y) => x + y, 0)
    const top = [...hist.entries()].sort((a, b) => b[1] - a[1])[0]
    if (top[1] >= Math.max(200, total * 0.12)) return top[0]
    // 没有明显众数 → 回退中位数（前半分位）
    return (
      median(
        bodyLines
          .map((l) => l.fontSize)
          .sort((a, b) => a - b)
          .slice(0, Math.max(1, Math.floor(bodyLines.length / 2)))
      ) || 10
    )
  })()

  // 视觉整行合并必须早于阅读排序、表格检测与公式聚类（见 mergeVisualLines 注释）。
  // 排在排序之后不行：被行内公式劈成左右两截的正文行在同一基线上各占半行，
  // 排序器把单栏页当成"并排两栏"（458a8897 附录页整页按左半/右半分块输出），
  // 段落的前几行被排到别处，后面怎么并块都对不上
  mergeVisualLines(kept.flat(), bodySize)
  const ordered: Line[] = []
  perPage.forEach((p, i) => ordered.push(...orderLines(kept[i], p.width, p.height)))
  // 调试：globalThis.__plOrderPage = 页码 时打印该页的阅读序（不设则零开销）
  {
    const pg = (globalThis as { __plOrderPage?: number }).__plOrderPage
    if (pg && pg >= 1 && pg <= ordered.length) {
      let n = 0
      for (const l of ordered)
        if (l.page === pg && !l.skip && ++n) {
          const v = (globalThis as { __plOrderVerbose?: boolean }).__plOrderVerbose
          console.log(
            v
              ? `[order] #${n} y=${l.yTop.toFixed(1)} box=${(l.boxTop ?? 0).toFixed(1)} base=${(l.base ?? 0).toFixed(1)} x=${l.x0.toFixed(1)}..${l.x1.toFixed(1)} fs=${l.fontSize.toFixed(1)}${l.bold ? ' B' : ''}${l.leadBold ? ' LB' : ''} | ${l.text.slice(0, 70)}${l.rich !== undefined ? ' ‖ ' + l.rich.slice(0, 90) : ''}`
              : `[order] #${n} y=${l.yTop.toFixed(0)} x=${l.x0.toFixed(0)}..${l.x1.toFixed(0)} | ${l.text.slice(0, 60)}`
          )
        }
    }
  }
  reorderReferenceHeading(ordered)
  // Elsevier 首页模板：按 y 带强制分类（报头/作者/关键词/摘要）
  applyElsevierFirstPageTemplate(ordered)
  // 首页并排的两个框（Eksp 的 Highlights|Abstract、Elsevier 的 Keywords|ABSTRACT）改成栏序
  orderSideBySideBand(ordered, bodySize)
  detectRotatedTables(ordered)
  detectTableZones(ordered, bodySize)
  detectAlgorithms(ordered, bodySize)
  // 公式走几何聚类（不走文本缓冲区）；表格/算法/正文路径不变
  clusterFormulas(ordered, bodySize)
  const blocks = linesToBlocks(ordered, bodySize)
  traceStage('linesToBlocks', blocks)
  mergeFormulaLines(blocks, bodySize)
  traceStage('mergeFormulaLines', blocks)
  mergeFormulaClusters(blocks, bodySize)
  traceStage('mergeFormulaClusters', blocks)
  demoteProseFormulas(blocks)
  traceStage('demoteProseFormulas', blocks)
  mergeOrphanFragments(blocks)
  traceStage('mergeOrphanFragments', blocks)
  structureFirstPage(blocks, bodySize)
  traceStage('structureFirstPage', blocks)
  fixFirstPageLayout(blocks)
  traceStage('fixFirstPageLayout', blocks)
  demoteHeadingsAboveTitle(blocks)
  traceStage('demoteHeadingsAboveTitle', blocks)
  absorbFormulaContinuation(blocks, bodySize)
  traceStage('absorbFormulaContinuation', blocks)
  demoteFootnotes(blocks, bodySize)
  traceStage('demoteFootnotes', blocks)
  mergeFormulaDebris(blocks, bodySize)
  traceStage('mergeFormulaDebris', blocks)
  absorbFormulaFragments(blocks, bodySize)
  traceStage('absorbFormulaFragments', blocks)
  markFormulaContinuation(blocks)
  traceStage('markFormulaContinuation', blocks)
  markCaptions(blocks)
  traceStage('markCaptions', blocks)
  // 图注标记之后、按数组邻接的合并之前：左栏末段先并回栏首的续行段。
  // 放在后面的话，首页重排后栏首的续行段紧跟在右栏末段之后，会被邻接合并并错
  mergeColumnBreakParagraphs(blocks)
  traceStage('mergeColumnBreakParagraphs', blocks)
  dropFigureAxisLabels(blocks, bodySize)
  traceStage('dropFigureAxisLabels', blocks)
  mergeHeadingContinuation(blocks)
  traceStage('mergeHeadingContinuation', blocks)
  splitHeadingBody(blocks)
  traceStage('splitHeadingBody', blocks)
  demoteNumberedSentenceHeadings(blocks)
  traceStage('demoteNumberedSentenceHeadings', blocks)
  demoteDuplicateHeadings(blocks)
  traceStage('demoteDuplicateHeadings', blocks)
  markReferences(blocks)
  traceStage('markReferences', blocks)
  splitInlineEnumerations(blocks)
  traceStage('splitInlineEnumerations', blocks)
  mergeParagraphsAroundMeta(blocks)
  traceStage('mergeParagraphsAroundMeta', blocks)
  mergePageBoundaryParagraphs(blocks)
  traceStage('mergePageBoundaryParagraphs', blocks)
  // 丢弃落在表格/算法裁图矩形内的短段落：表注的多行标题（"EMUs."）会被
  // 单独留成段落，而裁图已把它包含进像素 → 页面出现重复文字
  dropTextInsideAtomicCrops(blocks)
  // 丢弃空文本的公式块（版面装饰/分隔线被聚成空簇）
  // 字母数字按 Unicode 判：Word 公式编辑器导出的变量全在"数学字母数字符号"区
  // （𝐱= 𝐀𝐱+ 𝐁𝐮 / 𝑑𝑡𝑥(𝑡) = 𝐴𝑥(𝑡) + 𝐵𝑢(𝑡)），只认 ASCII 会把整条公式当空簇丢掉。
  // 按码点数（数学斜体字母在增补平面，UTF-16 里占两个码元）：只剩一个孤零零变量的簇仍是空簇。
  // 汉字不算：公式里的汉字只作下标/说明，整簇只有汉字的是被误聚的中文正文/表头
  const nonEmpty = blocks.filter(
    (b) =>
      b.kind !== 'formula' ||
      [...b.text.replace(/[^\p{L}\p{N}]/gu, '').replace(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/gu, '')].length >= 2
  )
  blocks.length = 0
  blocks.push(...nonEmpty)
  // 丢弃落在插图内的公式块（图内标签，不是正文公式）
  const keptBlocks = blocks.filter((b) => {
    if (b.kind !== 'formula' || !b.rect) return true
    const cx = (b.rect.x0 + b.rect.x1) / 2
    const cy = (b.rect.y0 + b.rect.y1) / 2
    return !imgRects.some(
      (r) => r.page === b.page && cx >= r.x0 - 2 && cx <= r.x1 + 2 && cy >= r.y0 - 2 && cy <= r.y1 + 2
    )
  })
  // 成块之后的最后一道工序：数学字母数字符号换回普通字母（见 MATH_ALPHA_MAP）。
  // 放在所有判定之后，公式/标题/散文的判据看到的仍是原字符
  for (const b of keptBlocks) {
    if (b.text) {
      if (MATH_ALPHA_RE.test(b.text)) b.text = foldMathText(b.text)
      b.text = repairUrlBreak(b.text)
    }
    if (b.html) {
      if (MATH_ALPHA_RE.test(b.html)) b.html = foldMathHtml(b.html)
      b.html = repairUrlBreak(b.html)
    }
    if (b.textLines)
      for (const t of b.textLines) if (t.text) t.text = repairUrlBreak(MATH_ALPHA_RE.test(t.text) ? foldMathText(t.text) : t.text)
  }
  return keptBlocks
}

/** 符号字体判定（见 PI_CHAR_MAP）：全篇逐字体统计非空白字符——Latin-1 的符号位
 *  （U+00A1–U+00BF、×、÷，加上被这种字体挪作括号/加号的 ð Þ þ）≥20 个且多于字母数字、
 *  不含汉字的字体，就是符号字体。正文的西文字体里重音字母（é à ñ…）不计入符号位，
 *  缺重音字形时另行嵌入的补字字体不会被误判。
 *  给符号字体的字符打 sym 标记，并计入所在行的数学字符占比、按还原后的文本重判行尾编号 */
function markSymbolFontChars(perPage: { lines: Line[] }[]): void {
  const isPiSymbol = (cp: number): boolean =>
    (cp >= 0xa1 && cp <= 0xbf) || cp === 0xd7 || cp === 0xf7 || cp === 0xf0 || cp === 0xde || cp === 0xfe
  const stat = new Map<string, { sym: number; alpha: number; cjk: number }>()
  for (const pg of perPage)
    for (const l of pg.lines) {
      if (!l.chars) continue
      for (const c of l.chars) {
        const cp = c.c.codePointAt(0)!
        if (cp < 0x20 || cp > 0xffff) continue
        const name = fontBaseName(c.font)
        const s = stat.get(name) ?? { sym: 0, alpha: 0, cjk: 0 }
        if (isPiSymbol(cp)) s.sym++
        else if (cp < 0x80) {
          if (/[A-Za-z0-9]/.test(c.c)) s.alpha++
        } else if (cp >= 0x4e00 && cp <= 0x9fff) s.cjk++
        stat.set(name, s)
      }
    }
  const pi = new Set<string>()
  for (const [name, s] of stat)
    if (s.sym >= 20 && s.sym * 2 >= s.sym + s.alpha && s.cjk === 0) pi.add(name)
  if (pi.size === 0) return
  for (const pg of perPage)
    for (const l of pg.lines) {
      if (!l.chars || l.rot) continue
      let n = 0
      let k = 0
      for (const c of l.chars) {
        if (c.c === ' ') continue
        n++
        if (pi.has(fontBaseName(c.font))) {
          c.sym = true
          k++
        }
      }
      if (k === 0) continue
      l.charMathRatio = (Math.round(l.charMathRatio * n) + k) / n
      l.eqNumbered = EQ_NUM_TAIL_RE.test(mathTextOf(l))
    }
}

/** 删除与表格/算法裁图矩形重叠的短段落（裁图已含其像素，避免重复） */
function dropTextInsideAtomicCrops(blocks: ReflowBlock[]): void {
  const crops = blocks.filter(
    (b) => b.kind === 'table' && b.rect && b.top !== undefined
  )
  if (crops.length === 0) return
  for (let i = blocks.length - 1; i >= 0; i--) {
    const b = blocks[i]
    if (b.kind !== 'paragraph' || b.role || b.top === undefined) continue
    if (b.text.trim().length > 40) continue
    // 横向必须与表格矩形重叠：双栏页上另一栏里与表格同一高度的短行
    //（"(2) Hertzian contact deformation."）不是表内文字
    const inside = crops.some(
      (t) =>
        t !== b &&
        t.page === b.page &&
        b.top! >= t.rect!.y0 - 1 &&
        b.top! <= t.rect!.y1 + 1 &&
        (b.left === undefined ||
          b.right === undefined ||
          (b.right >= t.rect!.x0 - 2 && b.left <= t.rect!.x1 + 2))
    )
    if (inside) blocks.splice(i, 1)
  }
}

/** 标题块吞正文的修复：个别 PDF 把小节标题与正文首行放在同一行
 *  （如 "I. INTRODUCTION B EARINGS are critical components…"），
 *  标题块会整段吞下正文。这里在第一个句末边界拆开：
 *  前半保留 heading，后半还原为 paragraph（含首字下沉断字修正）。 */
function mergeHeadingContinuation(blocks: ReflowBlock[]): void {
  for (let i = blocks.length - 2; i >= 0; i--) {
    const a = blocks[i]
    const b = blocks[i + 1]
    if (a.kind !== 'heading') continue
    if (b.kind !== 'heading' && b.kind !== 'paragraph') continue
    // 已派角色的块（关键词、摘要、作者、列表项、跨栏续段）不是标题的续行：
    // "Keywords" 标签曾与关键词段并成一个标题
    if (a.role || b.role) continue
    if (a.page !== b.page || a.top === undefined || b.top === undefined) continue
    // 后一块自带章节编号（"2 Related Work" 之后紧接 "2.1 Agentic Reinforcement
    // Learning"）：是另一个标题，不是续行
    if (b.kind === 'heading' && SECTION_HEADING_RE.test(b.text.trim())) continue
    // "论文题多行"的特殊处理只给不带章节编号的一级标题；带编号的一级标题
    // （"2 Related Work"）按普通标题处理：只接小写开头的续行
    const titleLike = a.level === 1 && !SECTION_HEADING_RE.test(a.text.trim())
    const aLast = a.lastTop ?? a.top
    if (b.top < a.top || b.top - aLast > (a.firstFontSize ?? 12) * 1.6) continue
    // 同一基线的右栏行会被阅读序排到左栏标题之后；跨栏不能算标题续行
    if (a.left !== undefined && b.left !== undefined &&
        Math.abs(b.left - a.left) > (a.firstFontSize ?? 12) * 4) continue
    const fsA = a.firstFontSize ?? 0
    const fsB = b.firstFontSize ?? 0
    // 一级标题的续行必须几乎同字号（Elsevier 标题 21pt 与作者 17pt 差 19%，
    // 旧 25% 容差会把作者行并进标题）
    const sizeOk =
      a.level === 1
        ? Math.abs(fsA - fsB) <= Math.max(1.5, fsA * 0.08)
        : Math.abs(fsA - fsB) <= Math.max(2, fsA * 0.25)
    if (!sizeOk) continue
    const bt = b.text.trim()
    if (titleLike) {
      // 论文题常折成 3-4 行，续行可能以大写或小写开头：
      // 只挡编号章节、句末标点、过长正文（正文首行通常 >160 字）
      if (/^(?:\d{1,2}|[IVXLC]{1,5})\.\s/.test(a.text.trim())) continue
      if (/[.!?;:]$/.test(bt)) continue
      if (bt.length > 160 || a.text.length + bt.length > 260) continue
    } else if (!/^[a-z]/.test(bt)) continue
    const sameLeft = a.left !== undefined && b.left !== undefined && Math.abs(a.left - b.left) <= 3
    a.align = sameLeft ? 'left' : 'center'
    a.lastTop = b.top
    a.text = `${a.text} ${bt}`.replace(/\s+/g, ' ').trim()
    a.html = `${a.html ?? a.text} ${b.html ?? bt}`
    blocks.splice(i + 1, 1)
    i++ // 同一标题块继续吸收下一行（3-4 行标题）
  }
}

function splitHeadingBody(blocks: ReflowBlock[]): void {
  for (let i = blocks.length - 1; i >= 0; i--) {
    const b = blocks[i]
    if (b.kind !== 'heading') continue
    const t = b.text.trim()
    if (t.length < 40) continue
    // 句末 + 大写首词的从句（标题本身不会以英文句子收尾）
    const m = /^([^]{1,60}?[.!?])\s+([A-Z]\s+[A-Za-z]{4,}.*)$/.exec(t)
    if (!m) continue
    const head = m[1].trim()
    let body = m[2].trim()
    // 首字下沉断字："B EARINGS" → "BEARINGS"
    body = body.replace(/^([A-Z])\s+([A-Z]{3,})/, '$1$2')
    if (head.length < 8 || body.length < 20) continue
    // 只拆带编号 / 全大写的章节标题。行内粗体小标题（LaTeX \paragraph："Selection
    // Mechanism. First, we identify…"、"Task-specific Learning. Most time series…"）
    // Scholaread 保留在段落里，不当标题
    const headCore = head.replace(/[.!?]+$/, '')
    const realHeading =
      SECTION_HEADING_RE.test(headCore) ||
      ((headCore.match(/[A-Z]/g) ?? []).length >= 4 && !/[a-z]/.test(headCore.replace(/\b[a-z]{1,2}\b/g, ''))) ||
      /^第[一二三四五六七八九十百零\d]+[章节]/.test(headCore)
    if (!realHeading) {
      // 不是标题：整块还原为段落
      b.kind = 'paragraph'
      b.level = undefined
      continue
    }
    b.text = head
    b.html = head
    const para: ReflowBlock = {
      kind: 'paragraph',
      page: b.page,
      text: body,
      html: body,
      top: b.top,
      firstFontSize: b.firstFontSize
    }
    const bi = blocks.indexOf(b)
    blocks.splice(bi + 1, 0, para)
  }
}

/** 同一页上文字相同的短"标题"出现多次，是图里的标签（流程图/界面截图里的 "Conclusion"、
 *  "Current Data"、"Step 1"），不是章节：降回文字。真标题不会在同一页重复 */
function demoteDuplicateHeadings(blocks: ReflowBlock[]): void {
  const seen = new Map<string, ReflowBlock[]>()
  for (const b of blocks) {
    if (b.kind !== 'heading' || b.role) continue
    const t = b.text.replace(/\s+/g, ' ').trim()
    if (t.length > 14) continue
    const k = `${b.page}|${t.toLowerCase()}`
    const arr = seen.get(k)
    if (arr) arr.push(b)
    else seen.set(k, [b])
  }
  for (const arr of seen.values()) {
    if (arr.length < 2) continue
    for (const b of arr) {
      b.kind = 'paragraph'
      b.level = undefined
    }
  }
}

/** 带编号的整句/问句不是章节标题（块级后处理）：附录里的算法步骤
 *  "1. Initialize step.Set up the means…"、不带点号的枚举段 "1 For reference, any dynamical
 *  system…"、表格里的问句 "1. Fault code T17: runtime diagnostics to check first?" 与章节编号
 *  "1. Introduction" 同形。章节标题很短、不带句读。只看单级编号（"1." / "1 "）：多级编号
 *  "2.4.1." 后面接的都是真标题；中文标题另有粗体/字号关，不在此限 */
function demoteNumberedSentenceHeadings(blocks: ReflowBlock[]): void {
  for (const b of blocks) {
    if (b.kind !== 'heading' || b.role) continue
    const t = b.text.trim()
    // 数字 + 可选点号 + 空白 + 大写开头（"2.4.1. Title" 在点号后没有空白，不会命中）
    const m = /^\d{1,2}\.?\s+([A-Z].*)$/.exec(t)
    if (!m || /[。；，]|[\u4e00-\u9fff]/.test(t)) continue
    const rest = m[1]
    const words = (rest.match(/[A-Za-z]+/g) ?? []).length
    const bold = /<b>/.test(b.html ?? '')
    // 冒号后接的是句子（有小写词起头、成句收尾或 ≥12 个词）而不是题名的副标题
    // （"4 Use Case: Froth Flotation Predictive Model Using Hybrid Approach"）
    const afterColon = /:((?:\s+\S+){5,})/.exec(rest)?.[1] ?? ''
    const colonBody =
      afterColon.length > 0 &&
      /\s[a-z]{2,}/.test(afterColon.replace(/\([^)]*\)/g, '')) &&
      (/[.!?]$/.test(afterColon.trim()) || (afterColon.match(/[A-Za-z]+/g) ?? []).length >= 12)
    const sentenceLike =
      /[?;,.!]$/.test(rest) ||
      words > 12 ||
      /\.\s+[A-Z]|[a-z]\.[A-Z]/.test(rest) ||
      colonBody ||
      (/, /.test(rest) && !bold)
    if (!sentenceLike) continue
    b.kind = 'paragraph'
    b.level = undefined
    // 编号项自成一段（悬挂缩进），不并进上一段；LNCS 标题页的编号单位行归单位
    b.role =
      words <= 15 && /university|laborator|institute|department|school of|college|academy|research cent(?:er|re)/i.test(rest)
        ? 'affiliation'
        : 'list-item'
  }
}

/** 首页里位于论文标题之上的"标题"不是章节：Elsevier 的期刊名横幅
 *  （"Mechanical Systems and Signal Processing"，粗体、居中、字号与论文标题相当）归入元信息；
 *  标题之上的其他短文本行（"Data in Brief 48 (2023) 109049"、"Data Article"）同理。
 *  这些元信息按版面顺序排到最前面。"Journal Pre-proof" 封面字样也归元信息 */
function demoteHeadingsAboveTitle(blocks: ReflowBlock[]): void {
  const titleIdx = blocks.findIndex((b) => b.page === 1 && b.role === 'title')
  const title = titleIdx >= 0 ? blocks[titleIdx] : undefined
  if (title && title.top !== undefined) {
    const front: ReflowBlock[] = []
    for (let i = blocks.length - 1; i >= 0; i--) {
      const b = blocks[i]
      if (b.page !== 1 || b.top === undefined || b.top >= title.top - 2) continue
      const looseHeading = b.kind === 'heading' && !b.role
      const shortLine =
        b.kind === 'paragraph' &&
        !b.role &&
        b.text.trim().length <= 120 &&
        !/^(?:abstract|keywords|index terms)\b/i.test(b.text.trim())
      if (looseHeading || shortLine) {
        b.role = 'meta'
        b.kind = 'paragraph'
        b.level = undefined
      }
      if (b.role === 'meta') {
        front.unshift(b)
        blocks.splice(i, 1)
      }
    }
    if (front.length > 0) {
      const at = Math.max(0, blocks.indexOf(title))
      blocks.splice(at, 0, ...front.sort((a, b) => (a.top ?? 0) - (b.top ?? 0)))
    }
  }
  for (const b of blocks) {
    if (b.page === 1 && !b.role && /^journal pre-proof$/i.test(b.text.trim())) {
      b.role = 'meta'
      b.kind = 'paragraph'
      b.level = undefined
    }
  }
}

/** 孤立碎片块归并（块级后处理）：极短无标点行 / 含希腊符号且散文词≤3 的
 *  短段，与相邻块垂直间距 ≤20pt 时并入（优先前一块以保留公式类型） */
function mergeOrphanFragments(blocks: ReflowBlock[]): void {
  const isOrphan = (b: ReflowBlock): boolean => {
    if (b.kind !== 'paragraph' || b.role) return false
    const t = b.text.trim()
    if (t.length === 0 || t.length > 70) return false
    if (/^[A-Za-z]$/.test(t)) return true
    const prose = (t.match(/[A-Za-z]{4,}/g) ?? []).filter((w) => !MATH_WORD_RE.test(w))
    return /[\u0370-\u03FF=⊕∘∇]/.test(t) && prose.length <= 3
  }
  for (let i = blocks.length - 1; i >= 0; i--) {
    const b = blocks[i]
    if (!isOrphan(b)) continue
    const prev = blocks[i - 1]
    const next = blocks[i + 1]
    // 含运算符的碎片（公式残件）允许更大间距（段距级 ~45pt），
    // 纯单字母碎片仍用紧阈值（20pt）
    const hasOp = /[=←⊕∘∇]/.test(b.text)
    const limit = hasOp ? 45 : 20
    const closeTo = (x: ReflowBlock | undefined): boolean =>
      !!x &&
      x.page === b.page &&
      x.top !== undefined &&
      b.top !== undefined &&
      Math.abs(b.top - x.top) <= limit
    // 不并进图表题名：题名后面紧跟的短行是上一段在换栏处的尾行（"特征通道数日=3．"）
    const capLike = (x: ReflowBlock | undefined): boolean =>
      !!x && x.kind === 'paragraph' && isCaptionText(x.text)
    if (prev && prev.kind !== 'image' && !capLike(prev) && closeTo(prev)) {
      prev.text = `${prev.text} ${b.text}`.replace(/\s+/g, ' ').trim()
      if (b.html) prev.html = `${prev.html ?? ''} ${b.html}`.trim()
      blocks.splice(i, 1)
      continue
    }
    // 也不并进后一个标题：公式后面 "其中，ωF5 和 bF5 分别为权重参数和偏置参数." 这样的一行
    // 紧跟章节标题时，它自己是一段（汉字不算"散文词"，这种行会被当成希腊字母碎片）
    if (next && next.kind !== 'image' && next.kind !== 'heading' && closeTo(next)) {
      next.text = `${b.text} ${next.text}`.replace(/\s+/g, ' ').trim()
      if (b.html) next.html = `${b.html ?? ''} ${next.html ?? ''}`.trim()
      blocks.splice(i, 1)
    }
  }
}

/** 相邻公式碎片块聚类：同栏垂直间距 ≤18pt 的 formula 块/短碎片段
 *  归并为一个公式块（多行 display 公式被行聚类拆散的修复）。
 *  gap > 18pt 视为独立元素（段距/独立公式），不合并 */


export async function extractReflowBlocks(doc: PDFDocumentProxy): Promise<ReflowBlock[]> {
  const perPage: { lines: Line[]; height: number; width: number }[] = []
  for (let p = 1; p <= doc.numPages; p++) {
    const page = await doc.getPage(p)
    const vp = page.getViewport({ scale: 1 })
    const tc = await page.getTextContent()
    const styles = (tc.styles ?? {}) as unknown as FontStyles
    const frags: Frag[] = []
    for (const raw of tc.items as unknown[]) {
      const it = raw as RawTextItem
      if (typeof it.str !== 'string' || !it.str.trim() || !it.transform) continue
      const t = it.transform
      const fontSize = Math.hypot(t[2], t[3]) || Math.hypot(t[0], t[1]) || it.height || 10
      const fam = it.fontName ? styles[it.fontName]?.fontFamily : undefined
      frags.push({
        x: t[4],
        y: t[5],
        w: it.width || 0,
        fontSize,
        text: it.str,
        isMath: isMathFontFamily(fam) || looksLikeMathText(it.str)
      })
    }
    const lines = fragsToLines(frags, vp.height, p).filter(
      (l) => !COPYRIGHT_LINE_RE.test(l.text)
    )
    perPage.push({ lines, height: vp.height, width: vp.width })
  }

  const kept = dropRunningHeads(perPage)
  const bodySize = median(
    perPage
      .flatMap((p) => p.lines)
      .filter((l) => !l.image)
      .map((l) => l.fontSize)
      .sort((a, b) => a - b)
      .slice(0, Math.max(1, Math.floor(perPage.reduce((n, p) => n + p.lines.length, 0) / 2)))
  )

  const ordered: Line[] = []
  perPage.forEach((p, i) => {
    const ol = orderLines(kept[i], p.width, p.height)
    // 行间浮动公式碎片：挤在两正文行行距里的短数学行（display 公式
    // 前后有段距不触发），按 y 排序会插在上一行和下一行之间造成交错，
    // 延迟到下一正文行之后才符合阅读顺序
    for (let k = 0; k < ol.length - 1; k++) {
      const l = ol[k]
      const n = ol[k + 1]
      const isFloatMath =
        (l.mathRatio >= 0.4 || l.charMathRatio >= 0.25) && l.text.length < 60 && l.text.trim().length > 0
      const nextIsProse = n.mathRatio < 0.2 && n.charMathRatio < 0.12 && n.text.length > 30
      const tight = n.page === l.page && n.yTop >= l.yTop && n.yTop - l.yTop < Math.max(l.fontSize, 10) * 1.1
      if (isFloatMath && nextIsProse && tight) {
        ;[ol[k], ol[k + 1]] = [ol[k + 1], ol[k]]
        k++ // 跳过换过来的正文行
      }
    }
    ordered.push(...ol)
  })
  // 编号锚定的公式段收集：display 公式常被拆成主体行+编号行+散件行，
  // 编号 (N) 是强锚点——从编号行向上回溯收集紧邻的数学行。
  // IEEE 小型大写章节标题的编号（如 "1) xxx"）不匹配 (N) 模式，不受影响
  for (let i = 0; i < ordered.length; i++) {
    const l = ordered[i]
    const trimmed = l.text.trim()
    const standalone = EQ_NUM_ONLY_RE.test(trimmed)
    const tail = trimmed.match(EQ_NUM_TAIL_WITH_BODY_RE)
    if (!standalone && !(tail && tail[1].length <= 70 && l.charMathRatio >= 0.04 && l.fragCount >= 2)) continue
    l.eqCollect = true
    // 向上回溯：收集紧邻的数学碎片行
    let j = i - 1
    for (; j >= 0; j--) {
      const prev = ordered[j]
      if (prev.page !== l.page) break
      if (prev.eqCollect) continue
      const gapOk = prev.yTop >= l.yTop - bodySize * 6 && prev.yTop <= l.yTop
      if (!gapOk) break
      const mathy = prev.mathRatio >= 0.25 || prev.charMathRatio >= 0.1 || (prev.shortFragRatio >= 0.5 && prev.fragCount >= 4)
      if (!mathy) break
      // 行内数学句（"input to a BN layer x = (x(1),…)"）不是 display 公式：
      // 含 2 个以上普通英文词的上一行不吸收为公式主体
      const prose = (prev.text.match(/[A-Za-z]{4,}/g) ?? []).filter(
        (w) =>
          !/^(?:sigma|tanh|exp|max|min|log|arg|sample|softmax|sigmoid|relu|concat|softplus|where|and|then|follows|respectively)$/i.test(w) &&
          /[aeiou]/i.test(w)
      )
      if (prose.length >= 2) break
      prev.eqCollect = true
    }
    // 公式区（zone）：上下正文行之间 × 所在栏宽。LLM 裁图用完整区域，
    // 避免 rect 只含主体行导致裁图缺右半 → 识别出截断 LaTeX。
    // above/below 必须在编号行的视觉上/下方——双栏流里编号行后的下一行
    // 可能是另一栏顶部（yTop 更小），直接用会算出负高度
    const above = j >= 0 && ordered[j].page === l.page && ordered[j].yTop < l.yTop ? ordered[j] : null
    const belowRaw = ordered[i + 1]
    const below =
      belowRaw && belowRaw.page === l.page && belowRaw.yTop > l.yTop ? belowRaw : null
    const colX0 = Math.min(l.x0, above ? above.x0 : l.x0, below ? below.x0 : l.x0)
    const colX1 = Math.max(l.x1, above ? above.x1 : l.x1, below ? below.x1 : l.x1)
    const zone = {
      x0: Math.max(20, colX0 - 6),
      x1: Math.min(592, colX1 + 6),
      y0: above ? above.yTop + above.fontSize : Math.max(0, l.yTop - bodySize * 3),
      y1: below ? below.yTop : Math.min(792, l.yTop + bodySize * 4)
    }
    if (zone.y1 <= zone.y0) {
      zone.y0 = Math.max(0, l.yTop - 2)
      zone.y1 = Math.min(792, l.yTop + l.fontSize + 2)
    }
    l.eqZone = zone
  }

  reorderReferenceHeading(ordered)
  detectTableZones(ordered, bodySize)
  detectAlgorithms(ordered, bodySize)
  const blocks = linesToBlocks(ordered, bodySize)
  mergeFormulaLines(blocks, bodySize)
  mergeFormulaClusters(blocks, bodySize)
  demoteProseFormulas(blocks)
  mergeOrphanFragments(blocks)
  structureFirstPage(blocks)
  demoteFootnotes(blocks, bodySize)
  mergeFormulaDebris(blocks, bodySize)
  markFormulaContinuation(blocks)
  markCaptions(blocks)
  dropFigureAxisLabels(blocks, bodySize)
  mergeHeadingContinuation(blocks)
  splitHeadingBody(blocks)
  markReferences(blocks)
  return blocks
}

/** 相邻公式碎片块聚类：同栏垂直间距 ≤18pt 的 formula 块/短碎片段
 *  归并为一个公式块（多行 display 公式被行聚类拆散的修复）。
 *  gap > 18pt 视为独立元素（段距/独立公式），不合并 */
/** 含 2 个以上普通英文词的"公式"其实是行内数学句（"input to a BN layer
 *  x = (x(1),…)"）——降级为正文，避免整句被裁成公式图。 */
function demoteProseFormulas(blocks: ReflowBlock[]): void {
  const MATH_WORDS =
    /^(?:sigma|tanh|exp|max|min|log|arg|sample|softmax|sigmoid|relu|concat|softplus|where|and|then|follows|respectively)$/i
  for (const b of blocks) {
    if (b.kind !== 'formula') continue
    // 几何公式簇带有按逐字符几何数出的散文词数（proseWordsOf）：文本层里带下标的变量
    // 连读成的 "Lfinal"/"ctra" 不是词，按文本正则数会把补全的公式 (8) 整块降级成正文
    if (b.proseWords !== undefined) {
      if (b.proseWords >= 2) {
        b.kind = 'paragraph'
        delete b.rect
        delete b.geo
        delete b.textLines
      }
      delete b.proseWords
      continue
    }
    // 变量名带文字下标时文本层连读成一个"首字母大写的词"（L_final → "Lfinal"、
    // L_det → "Ldet"）。句中位置上的这种词是变量；句首的才是英文词
    // （"… . The loss …"）——只在句首（块的开头、句末标点之后）计入
    const words: string[] = []
    for (const m of b.text.matchAll(/[A-Za-z]{4,}/g)) {
      const w = m[0]
      if (MATH_WORDS.test(w) || !/[aeiou]/i.test(w)) continue
      // 首字母之外还有大写的"词"是带上下标的变量名连读（符号字体的文本层把 β 读成 b：
      // "VTAkgbg" = V^T_A k_g b_g），不是英文词
      if (/^.[\s\S]*\p{Lu}/u.test(w)) continue
      const before = b.text.slice(0, m.index).trimEnd()
      const sentenceStart = before === '' || /[.!?;:]$/.test(before)
      if (/^[A-Z][a-z]{2,}$/.test(w) && !sentenceStart) continue
      words.push(w)
    }
    if (words.length >= 2) {
      b.kind = 'paragraph'
      delete b.rect
      delete b.geo
      delete b.textLines
    }
  }
}

/** 同一基线的公式块被短碎片段隔开时（MDPI 的 (2)(3) 式：左半 / 碎片 / 右半 + 编号），
 *  跨过 ≤20 字符的无角色碎片把公式块并成一张裁图；编号块也并入。 */
/** 首页独立标签行（独占一行时出二级标题） */
const PAGE_ONE_LABEL_RE = /^(?:abstract|keywords|index terms|highlights|ccs concepts|摘要|关键词)$/i

function mergeFormulaLines(blocks: ReflowBlock[], bodySize: number): void {
  for (let i = 0; i < blocks.length; i++) {
    const a = blocks[i]
    if (a.kind !== 'formula' || !a.rect || a.top === undefined) continue
    let j = i + 1
    let guard = 0
    while (j < blocks.length && guard++ < 4) {
      const b = blocks[j]
      if (!b || b.page !== a.page || b.top === undefined) break
      const dy = b.top - a.top
      if (dy < -6 || dy > bodySize * 4) break
      if (b.kind === 'formula') {
        const unionW = b.rect
          ? Math.max(a.rect.x1, b.rect.x1) - Math.min(a.rect.x0, b.rect.x0)
          : 0
        if (unionW > 540) break
        // 上下相邻、各自带编号的两条公式（(45) 之后是 (46)）是两条，不并成一张裁图
        if (Math.abs(dy) > 3 && eqNumCount(a.text) > 0 && eqNumCount(b.text) > 0) break
        a.text = `${a.text} ${b.text}`.replace(/\s+/g, ' ').trim()
        mergeProseWords(a, b)
        if (b.html) a.html = `${a.html ?? ''} ${b.html}`.trim()
        if (b.rect) {
          a.rect = {
            x0: Math.min(a.rect.x0, b.rect.x0),
            x1: Math.max(a.rect.x1, b.rect.x1),
            y0: Math.min(a.rect.y0, b.rect.y0),
            y1: Math.max(a.rect.y1, b.rect.y1)
          }
        }
        blocks.splice(j, 1)
        continue
      }
      // 碎片段：短、无角色、与公式 y 重叠、x 在公式附近 → 仅扩 rect，不保留文本
      // 带级别的章节标题与独立标签（"Abstract"、"Keywords"）不是公式碎片，不能吸走；
      // 图表题名也不是（扫描件的图注紧跟在图内 OCR 乱码凑成的"公式"后面）
      if (
        (b.kind === 'paragraph' || b.kind === 'heading') &&
        !b.role &&
        b.text.trim().length <= 20 &&
        b.text.trim().length > 0 &&
        !isCaptionText(b.text) &&
        !(b.kind === 'heading' && (b.level !== undefined || PAGE_ONE_LABEL_RE.test(b.text.trim())))
      ) {
        const x: number = b.left ?? a.rect.x0
        const nearX = x >= a.rect.x0 - 24 && x <= a.rect.x1 + 120
        if (!nearX) break
        a.rect = {
          x0: Math.min(a.rect.x0, x),
          x1: Math.max(a.rect.x1, x + Math.max(12, b.text.trim().length * bodySize * 0.5)),
          y0: Math.min(a.rect.y0, (b.top ?? a.rect.y0) - 2),
          y1: Math.max(a.rect.y1, (b.top ?? a.rect.y1) + bodySize * 1.4)
        }
        blocks.splice(j, 1)
        continue
      }
      break
    }
  }
}

function mergeFormulaClusters(blocks: ReflowBlock[], bodySize: number): void {
  let i = 1
  while (i < blocks.length) {
    const a = blocks[i - 1]
    const b = blocks[i]
    if (a.top === undefined || b.top === undefined || a.page !== b.page) {
      i++
      continue
    }
    // gap >= 0：同一基线的拆分对（gap=0）与紧邻多行公式（gap≤18）都合并；
    // gap < 0 是阅读序回跳（换栏/换页），不合并。
    // 几何簇（geo）吸收相邻公式块时放宽到 32pt（多行公式的行距级）：
    // 簇可能只圈到括号/σ，细长的公式主体行需要并回来才是完整一张图
    const gap = b.top - a.top
    const maxGap = a.geo || b.geo ? 32 : 18
    if (gap < 0 || gap > maxGap) {
      i++
      continue
    }
    // 1) formula + formula（同行拆分/紧邻多行公式）→ 拼接
    if (a.kind === 'formula' && b.kind === 'formula') {
      // geo 块只与公式合并，且并集不得跨栏（>0.9 页宽即视为两栏内容）
      const unionW =
        a.rect && b.rect
          ? Math.max(a.rect.x1, b.rect.x1) - Math.min(a.rect.x0, b.rect.x0)
          : 0
      if ((a.geo || b.geo) && unionW > 540) {
        i++
        continue
      }
      // 各自带编号的两条公式（上下相邻的 (45) (46)）不并成一张裁图
      if (Math.abs(gap) > 3 && eqNumCount(a.text) > 0 && eqNumCount(b.text) > 0) {
        i++
        continue
      }
      a.text = `${a.text} ${b.text}`.replace(/\s+/g, ' ').trim()
      mergeProseWords(a, b)
      if (b.html) a.html = `${a.html ?? ''} ${b.html}`.trim()
      if (b.rect && a.rect) {
        a.rect = {
          x0: Math.min(a.rect.x0, b.rect.x0),
          x1: Math.max(a.rect.x1, b.rect.x1),
          y0: Math.min(a.rect.y0, b.rect.y0),
          y1: Math.max(a.rect.y1, b.rect.y1)
        }
      } else if (b.rect) a.rect = b.rect
      blocks.splice(i, 1)
      continue
    }
    // 2) formula + 短碎片段（≤40 字符、非正文、非编号行）→ 并入公式。
    //    排除章节标题（"R. Formulation of the MDP" 26 字符，曾被并入公式
    //    并把裁图拉宽到整页）与冒号结尾的引导句。
    //    geo 块不吸附段落：它的矩形已由聚类最终化
    if (
      a.kind === 'formula' &&
      !a.geo &&
      b.kind === 'paragraph' &&
      !b.role &&
      b.text.length <= 40 &&
      !isSectionHeadingText(b.text) &&
      !isCaptionText(b.text) &&
      !/[.!?:;]$/.test(b.text.trim())
    ) {
      a.text = `${a.text} ${b.text}`.replace(/\s+/g, ' ').trim()
      mergeProseWords(a, b)
      if (b.html) a.html = `${a.html ?? ''} ${b.html}`.trim()
      blocks.splice(i, 1)
      continue
    }
    i++
  }
}

/** 公式块合并后累加几何簇的散文词数（见 ReflowBlock.proseWords）；并入的块没有这个数时作废 */
function mergeProseWords(a: ReflowBlock, b: ReflowBlock): void {
  if (a.proseWords !== undefined && b.proseWords !== undefined) a.proseWords += b.proseWords
  else delete a.proseWords
}

/** display 公式块后的小字号下标散件段：并回公式块（字号 <0.85×正文为判据） */
function mergeFormulaDebris(blocks: ReflowBlock[], bodySize: number): void {
  const isDebrisPara = (n: ReflowBlock): boolean => {
    // 小字号的图注/表注（"Fig. 3. 1D spectral pooling (upper) & …"）紧跟在公式块后时，
    // 字号判据会把它当散件吸进公式（此时 markCaptions 还没给它打角色）
    if (isCaptionText(n.text.trim())) return false
    // 字号判据可能被断段合并洗掉（碎片与正文行合并后继承正文字号），
    // 用碎片词特征兜底：孤立单字母词（i i i a）占比高的短段是公式散件
    if ((n.firstFontSize ?? bodySize) < bodySize * 0.85) return true
    const words = n.text.split(/\s+/).filter(Boolean)
    const shortWords = words.filter((w) => w.length <= 1).length
    // 阈值收紧：正文里夹着行内公式时（"where epi is the number of episodes,
    // pti = log πθ(ai|si) is the…"）单字母词占比也会超过 0.2，把整段正文
    // 吸进公式裁图。要求更碎（≥0.3）且更短（≤10 词）
    return words.length <= 10 && words.length > 4 && shortWords / words.length >= 0.3
  }
  for (let i = blocks.length - 2; i >= 0; i--) {
    const f = blocks[i]
    if (f.kind !== 'formula' || f.geo) continue
    // 迭代吸收公式后的连续碎片段（可能多条）
    let j = i + 1
    let absorbed = 0
    while (j < blocks.length && blocks[j].kind === 'paragraph' && isDebrisPara(blocks[j])) {
      const n = blocks[j]
      f.text = `${f.text} ${n.text}`.replace(/\s+/g, ' ')
      if (n.html) f.html = `${f.html ?? ''} ${n.html}`
      if (n.rect && f.rect) {
        f.rect = {
          x0: Math.min(f.rect.x0, n.rect.x0),
          x1: Math.max(f.rect.x1, n.rect.x1),
          y0: Math.min(f.rect.y0, n.rect.y0),
          y1: Math.max(f.rect.y1, n.rect.y1)
        }
      }
      absorbed++
      j++
    }
    if (absorbed > 0) blocks.splice(i + 1, absorbed)
  }
  // 兜底：吸收后公式块内仍含孤立单字母词串（跨栏碎片残余），移除
  for (const b of blocks) {
    if (b.kind !== 'formula') continue
    const cleaned = b.text.replace(/(?:\b[a-z]\b\s*){2,}/gi, '')
    b.text = cleaned.replace(/\s+/g, ' ').trim()
  }
}

/** 首页脚注降级：左栏底部基金/作者/DOI 脚注（小字号+特征词）移到页尾，
 *  并合并被脚注隔断的跨栏段落（前块无句号结尾 + 后块小写开头） */
const FOOTNOTE_RE =
  /received\b.*accepted|date of (publication|current version)|this work was supported|corresponding author|\b(?:is|are) with\b|e-mail:|e-?mail address|digital object identifier|https?:\/\/doi\.org|^[\w.+-]+@[\w.-]+\.\w{2,}|©/i

function demoteFootnotes(blocks: ReflowBlock[], bodySize: number): void {
  // 以同页正文块的最大首行字号为基准（bodySize 会被首页小字行拉低，不可靠）
  let maxFfs = bodySize
  for (const b of blocks) {
    if (b.page === 1 && b.kind === 'paragraph' && !b.role && b.firstFontSize) {
      maxFfs = Math.max(maxFfs, b.firstFontSize)
    }
  }
  for (let i = blocks.length - 1; i >= 0; i--) {
    const b = blocks[i]
    if (
      b.kind !== 'paragraph' ||
      b.role ||
      b.page !== 1 ||
      (b.firstFontSize ?? maxFfs) >= maxFfs * 0.88 ||
      !FOOTNOTE_RE.test(b.text)
    ) {
      continue
    }
    b.role = 'meta'
    // 移到第 1 页块序列末尾
    blocks.splice(i, 1)
    let lastP1 = blocks.length
    for (let j = blocks.length - 1; j >= 0; j--) {
      if (blocks[j].page === 1) {
        lastP1 = j + 1
        break
      }
    }
    blocks.splice(lastP1, 0, b)
  }
  // 合并被脚注隔断的段落：前块不以句号结尾 + 后块小写开头 + 同页。
  // list-item 角色允许合并（列表项标题行 + 续行是一个逻辑段落）
  for (let i = blocks.length - 2; i >= 0; i--) {
    const a = blocks[i]
    const b = blocks[i + 1]
    if (
      a.kind === 'paragraph' &&
      b.kind === 'paragraph' &&
      (!a.role || a.role === 'list-item') &&
      !b.role &&
      a.page === b.page &&
      !/[.!?;:）)"']$/.test(a.text.trim()) &&
      // 公式续行（"+ I[format(ŷ)] − …"）不属于后面的 "where …" 段
      !isFormulaContinuationText(a.text) &&
      // 后一块是出版页脚的小字邮箱/doi 行，不是被隔断的段落续行
      // （"…in real-world diagnosis tasks. Chang" + "xuyuan@mail… https://doi.org…"）
      !/^(?:[\w.+-]+@[\w.-]+\.\w{2,}|https?:\/\/|doi\s*:)/i.test(b.text.trim()) &&
      // REFERENCES 标题是全大写，会被 all-caps 续行分支误并入前段尾部
      !REFERENCES_HEADING_RE.test(b.text.trim()) &&
      (/^[a-z(]/.test(b.text.trim()) ||
        (/^[A-Z]{2,}/.test(b.text.trim()) && !/^(?:abstract|keywords|index terms)$/i.test(b.text.trim())))
    ) {
      a.text = `${a.text} ${b.text}`.replace(/\s+/g, ' ')
      a.html = `${a.html ?? a.text} ${b.html ?? b.text}`
      blocks.splice(i + 1, 1)
    }
  }
}

/* ── 表格区域识别：表注（TABLE II / 表2，含罗马数字）之后的表格体行
 *    整体渲染为图片块，避免单元格文本被线性化成乱序段落 ── */

/** 图注/表注起始判据（大小写敏感的后半段：编号后不能直接跟小写词，
 *  "Figure 7 that…" 是正文续行，不是图注）。 */
function captionTailOk(restRaw: string): boolean {
  const rest = restRaw.trimStart()
  return rest === '' || /^[.:：\-‐‑‒–—|]/.test(rest) || /^[A-Z0-9(]/.test(rest)
}
/** 中文图注/表注（"图4故障诊断1D-CNN模型"、"表2故障状态标签"）编号后直接跟汉字，没有
 *  大小写可辨。正文里的图表引用（"图2给出了…"、"表1中…"）编号后是动词/方位词，
 *  且成句带逗号——题名两者都没有 */
const CJK_CAPTION_REF_RE =
  /^(?:所示|给出|显示|展示|描述|说明|列出|可见|可知|看出|直观|分别|对比|比较|对应|如|中|为|和|与|及|从|至|到|里|的|是|有|可)/
function cjkCaptionTailOk(text: string, afterNum: string): boolean {
  // 中文期刊的双语题名并成一块（"图7 轴承故障模拟实验台Fig．7 Bearing fault simulation
  // test bench"）：只看中文那一行。括号里的内容（"（XJTU，代表性结果）"）和句末的句号
  // 不是成句标点。题名里可以有顿号（"表3-1 各数据集规模、采样频率、用途摘要"），
  // 不能有成句的逗号/句号/分号
  const bare = text
    .split(/f[il]g[.．]?\s*\d/i)[0]
    .replace(/[（(][^（）()]*[）)]/g, '')
    .replace(/[。．]\s*$/, '')
  return (
    !CJK_CAPTION_REF_RE.test(afterNum) && !/[，,；;。]/.test(bare) && [...bare.trim()].length <= 60
  )
}
/** 插图/表格目录的条目（"Table 1.1 Overview of … …… 12"，带引导点）不是图注/表注。
 *  不带引导点的目录是几条并成一块（"Table 1.1 Caption 12 Table 1.2 Caption 13"）：
 *  上一条的页码后面紧跟下一条的编号。早先按"句点后空格 ≥4 处"判，把
 *  "Fig. 3. Approaches for partial domain adaptation. (a) … (b) … (c) …" 这类
 *  带子图说明的题名整批误判成目录条目（74 篇里 100 多条图注） */
function isLotEntry(text: string): boolean {
  if (/\.{4,}|…{2,}/.test(text)) return true
  const starts =
    text.match(/(?:^|\s)(?:fig(?:ure)?\.?|tab[a-z]{0,3}|图|表)\s*[A-Z]?\d{1,3}(?:[.．]\d{1,3})?\s*[.:：]?/gi) ?? []
  return starts.length >= 2 && /\s\d{1,4}\s*(?:fig(?:ure)?\.?|tab[a-z]{0,3}|图|表)\s*[A-Z]?\d/i.test(text)
}
/** 图/表编号：罗马数字、整数、"章-序号"（学位论文的 "表3-2"），或附录/补充材料里的
 *  "字母.序号"（MDPI 的 "Table A.1"、"Table B.1"、"Table S1"）。
 *  带字母的写法排在最前：否则 "Table C.1" 会被当成罗马数字 "C" 加上余文 */
const CAP_NUM_SRC =
  '(?:[A-Z]{1,2}\\.?\\d{1,3}(?:\\.\\d{1,3})?|[IVXLC]{1,6}|\\d+(?:[-‐‑–—]\\d+)?)'
// 点号兼容全角：中文期刊（及其 OCR 文字层）里写成 "Fig．2"、"Table．1"；扫描件的 OCR 会把
// "Fig" 认成 "Flg"、"F1g"（带点号时才认，免得误收普通词）
const FIG_CAP_RE = new RegExp(`^\\s*(?:fig(?:ure)?[.．]?|f[il1]g[.．]|图)\\s*${CAP_NUM_SRC}\\b`, 'i')
const TAB_CAP_RE = new RegExp(`^\\s*(?:table[.．]?|表)\\s*${CAP_NUM_SRC}\\b`, 'i')
/** 中文期刊双语题名的英文行（"Table 2 Structural parameter design"）；扫描件的 OCR 会把
 *  Table 认成 "Tablc"、"Tabie"，只要以 tab 起头、后接编号即可 */
const EN_TABLE_CAPTION_RE = new RegExp(`^\\s*tab[a-z]{0,3}[.．]?\\s*${CAP_NUM_SRC}(?![A-Za-z])`, 'i')
/** 编号后紧跟子图标号 "（g）"/"(g)" 时把标号摘掉再判题名：正文里的引用
 *  "图10(g)中，所提方法…" 摘掉后以方位词/动词起头且成句带逗号，不是图注；
 *  子图题名 "图10(g) 故障细节" 摘掉后是题名 */
function stripSubLabel(rest: string): string {
  return rest.replace(/^[（(][a-h][）)]\s*/, '')
}
export function isFigureCaptionStart(text: string): boolean {
  const m = FIG_CAP_RE.exec(text)
  if (!m || isLotEntry(text)) return false
  let rest = text.slice(m[0].length).trimStart()
  if (/^[（(][a-h][）)]/.test(rest) && /^[\u3400-\u9fff]/.test(stripSubLabel(rest))) rest = stripSubLabel(rest)
  return captionTailOk(rest) || (/^[\u3400-\u9fff]/.test(rest) && cjkCaptionTailOk(text, rest))
}
/** 这一块是不是图的题名：按文字认出的，或已经标了题名角色的（行级题名判定、双语题名
 *  合并会给块标上 caption，整块文字再过 isFigureCaptionStart 反而不过——中英两行加起来
 *  超过中文题名的长度上限） */
export function isFigureCaptionBlock(b: { text: string; role?: string }): boolean {
  return (
    isFigureCaptionStart(b.text) ||
    (b.role === 'caption' && /^\s*(?:fig(?:ure)?[.．]?\s*[A-Z]?\d|图\s*\d)/i.test(b.text))
  )
}
function isTableCaptionStart(text: string): boolean {
  const m = TAB_CAP_RE.exec(text)
  if (!m || isLotEntry(text)) return false
  let rest = text.slice(m[0].length).trimStart()
  if (/^[（(][a-h][）)]/.test(rest) && /^[\u3400-\u9fff]/.test(stripSubLabel(rest))) rest = stripSubLabel(rest)
  return captionTailOk(rest) || (/^[\u3400-\u9fff]/.test(rest) && cjkCaptionTailOk(text, rest))
}
function isAlgorithmCaptionStart(text: string): boolean {
  const m = /^\s*algorithm\s*(?:\d{1,3}|[IVXLC]{1,6})\b/i.exec(text)
  return !!m && captionTailOk(text.slice(m[0].length))
}
export function isCaptionText(text: string): boolean {
  return isFigureCaptionStart(text) || isTableCaptionStart(text) || isAlgorithmCaptionStart(text)
}
/** 整条行只有图表标签："Fig. 3"、"TABLE II"、"Fig．2"（全角点）、"Flg．3"（OCR 认错的
 *  "Fig"）、"图2" */
export function isBareCaptionLabel(text: string): boolean {
  return /^(?:table|tab[.．]?|fig[.．]?|f[il1]g[.．]|figure|algorithm|图|表)\s*(?:[IVXLC]{1,6}|\d{1,3})[.:：．]?$/i.test(
    text.trim()
  )
}

const TABLE_CAPTION_RE = TAB_CAP_RE

/** Elsevier 首页模板：按 y 带强制分类，避免通用启发式在报头/作者/
 *  关键词/摘要区误判（这些区域字号层次与正文差异大且混排）。 */
/** 首页并排的两个框（Eksp 的 Highlights|Abstract、Elsevier 的 Keywords|ABSTRACT）：标题、作者
 *  横跨整页，orderLines 把整页当一栏按 y 排，两个框里的行逐行交错，块里串栏、角色错位。
 *  找出这样的 y 区段——以某条竖线为界，两侧各有 ≥3 行、确有交错、区内没有横跨的行——
 *  每区先左框后右框。只动首页：正文页的两栏由 orderLines 负责 */
export function orderSideBySideBand(lines: Line[], bodySize: number): void {
  const idx: number[] = []
  lines.forEach((l, i) => {
    if (l.page === 1 && !l.skip && !l.image && !l.rot && l.text.trim() && !l.tableZone) idx.push(i)
  })
  if (idx.length < 8) return
  const ls = idx.map((i) => lines[i]).sort((a, b) => a.yTop - b.yTop)
  const overlap = (a: Line, b: Line): boolean =>
    a.yTop < b.yTop + Math.max(b.fontSize, 6) && b.yTop < a.yTop + Math.max(a.fontSize, 6)
  // 候选分界线：y 区间重叠、x 不相交的两行之间间隙的中点
  const cands = new Set<number>()
  for (let a = 0; a < ls.length; a++)
    for (let b = 0; b < ls.length; b++) {
      if (a === b || !overlap(ls[a], ls[b])) continue
      const gap = ls[b].x0 - ls[a].x1
      if (gap > 2 && gap <= bodySize * 4) cands.add(ls[a].x1 + gap / 2)
    }
  /** 一侧是不是文本框（而不是表格的列）：至少 3 行排到这一侧的右缘（两端对齐的文本），
   *  且相当一部分行是成句的文字（表格单元格多是短行；框里还混着 bullet 符号、栏目名、许可声明） */
  const textBox = (arr: Line[]): boolean => {
    const maxX1 = Math.max(...arr.map((l) => l.x1))
    const flush = arr.filter((l) => l.x1 >= maxX1 - 4).length
    // 按字母数算：两端对齐的短行会被拆成逐词片段，按词数算不上文字行；表格单元格多是数字
    const textLike = arr.filter((l) => (l.text.match(/[A-Za-z]/g) ?? []).length >= 10 || cjkCount(l.text) >= 8).length
    return flush >= 3 && textLike >= arr.length * 0.4
  }
  interface Band {
    left: Line[]
    right: Line[]
  }
  /** 一条分界线下的全部区段（被横跨的行隔开），只留两侧都是文本框的 */
  const bandsOf = (m: number): Band[] => {
    const out: Band[] = []
    let left: Line[] = []
    let right: Line[] = []
    const close = (): void => {
      if (left.length >= 3 && right.length >= 3 && textBox(left) && textBox(right)) {
        let pairs = 0
        for (const l of left) for (const r of right) if (overlap(l, r)) pairs++
        const leftW = Math.max(...left.map((l) => l.x1)) - Math.min(...left.map((l) => l.x0))
        if (pairs >= 3 && leftW >= bodySize * 4) out.push({ left, right })
      }
      left = []
      right = []
    }
    for (const l of ls) {
      if (l.x1 < m - 1) left.push(l)
      else if (l.x0 > m + 1) right.push(l)
      else close()
    }
    close()
    return out
  }
  // 各条分界线下的有效区段都收集起来，按行数从大到小贪心选互不重叠的：并排的框和其下的双栏正文
  // 栏沟不在同一位置（258|281 与 285|311），一条分界线覆盖不了
  const all: Band[] = []
  for (const m of cands) all.push(...bandsOf(m))
  all.sort((a, b) => b.left.length + b.right.length - (a.left.length + a.right.length))
  const taken = new Set<Line>()
  const best: Band[] = []
  for (const band of all) {
    // 与已选区段只共用一两行（夹在两条栏沟左侧的 "1. Introduction" 标题）：这一两行留给先选的区段
    const shared = [...band.left, ...band.right].filter((l) => taken.has(l))
    if (shared.length > 2) continue
    if (shared.length > 0) {
      band.left = band.left.filter((l) => !taken.has(l))
      band.right = band.right.filter((l) => !taken.has(l))
      if (band.left.length < 3 || band.right.length < 3) continue
    }
    band.left.forEach((l) => taken.add(l))
    band.right.forEach((l) => taken.add(l))
    best.push(band)
  }
  if (best.length === 0) return

  const byTop = (arr: Line[]): Line[] => [...arr].sort((a, b) => a.yTop - b.yTop)
  /** 一侧相邻两行之间 ≥1.6 字高的空白 */
  const gapsOf = (arr: Line[]): Array<[number, number]> => {
    const out: Array<[number, number]> = []
    for (let k = 0; k + 1 < arr.length; k++) {
      const from = arr[k].yTop + Math.max(arr[k].fontSize, 6)
      if (arr[k + 1].yTop - from >= bodySize * 1.6) out.push([from, arr[k + 1].yTop])
    }
    return out
  }
  for (const band of best) {
    const L = byTop(band.left)
    const R = byTop(band.right)
    // 区段内再分区（每区先左后右）：① 两侧在同一高度都有空白（Eksp：Highlights|Abstract 一区，
    // 其下的双栏正文一区——不分的话右框的 Abstract/Keywords 会排到左栏底部的正文之后）；
    // ② 一侧的空白之下另一侧已经没有行（框下方的 "1. Introduction"）：另一侧的剩余行归当前区，
    // 空白之下的行另起一区、排在后面
    const seps: Array<{ y: number; side: 'LR' | 'L' | 'R' }> = []
    for (const [a0, a1] of gapsOf(L))
      for (const [b0, b1] of gapsOf(R)) {
        if (Math.min(a1, b1) - Math.max(a0, b0) >= bodySize * 0.5) seps.push({ y: Math.min(a1, b1), side: 'LR' })
      }
    for (const [, a1] of gapsOf(L)) if (!R.some((r) => r.yTop >= a1 - bodySize * 0.5)) seps.push({ y: a0Of(L, a1), side: 'L' })
    for (const [, b1] of gapsOf(R)) if (!L.some((l) => l.yTop >= b1 - bodySize * 0.5)) seps.push({ y: a0Of(R, b1), side: 'R' })
    seps.sort((a, b) => a.y - b.y)
    const zoneL: Line[][] = []
    const zoneR: Line[][] = []
    let curL: Line[] = []
    let curR: Line[] = []
    let li = 0
    let ri = 0
    const closeZone = (): void => {
      zoneL.push(curL)
      zoneR.push(curR)
      curL = []
      curR = []
    }
    for (const sep of seps) {
      if (sep.side === 'LR') {
        while (li < L.length && L[li].yTop < sep.y) curL.push(L[li++])
        while (ri < R.length && R[ri].yTop < sep.y) curR.push(R[ri++])
      } else if (sep.side === 'L') {
        while (li < L.length && L[li].yTop < sep.y) curL.push(L[li++])
        while (ri < R.length) curR.push(R[ri++])
      } else {
        while (ri < R.length && R[ri].yTop < sep.y) curR.push(R[ri++])
        while (li < L.length) curL.push(L[li++])
      }
      closeZone()
    }
    while (li < L.length) curL.push(L[li++])
    while (ri < R.length) curR.push(R[ri++])
    closeZone()
    const ordered: Line[] = []
    zoneL.forEach((_, k) => ordered.push(...zoneL[k], ...zoneR[k]))
    // 区段内各行在数组里的位置（保持原相对次序），依次填入重排后的行
    const members = new Set(ordered)
    const slots = idx.filter((i) => members.has(lines[i]))
    if (slots.length !== ordered.length) continue
    slots.forEach((slot, k) => {
      lines[slot] = ordered[k]
    })
  }
}

/** 一侧的空白 [from, to]：按空白终点反查起点 */
function a0Of(arr: Line[], to: number): number {
  for (let k = 0; k + 1 < arr.length; k++) if (Math.abs(arr[k + 1].yTop - to) < 0.01) return arr[k].yTop + Math.max(arr[k].fontSize, 6)
  return to
}

export function applyElsevierFirstPageTemplate(lines: Line[]): void {
  const p1 = lines.filter((l) => l.page === 1)
  if (p1.length === 0) return
  const hasMast = p1.some((l) =>
    /ScienceDirect|A\s?R\s?T\s?I\s?C\s?L\s?E\s+I\s?N\s?F\s?O|journal homepage/i.test(l.text)
  )
  if (!hasMast) return
  const sorted = [...p1].sort((a, b) => a.yTop - b.yTop)
  const maxFs = Math.max(...sorted.map((l) => l.fontSize))
  const titleLine = sorted.find((l) => l.fontSize >= maxFs - 2 && l.x0 <= 70)
  const titleTop = titleLine?.yTop ?? 0
  const authorsLine = sorted.find(
    (l) =>
      l.yTop > titleTop + 4 &&
      l.fontSize >= maxFs * 0.5 &&
      l.fontSize <= maxFs * 0.92 &&
      (l.text.match(/,/g) ?? []).length >= 2 &&
      !/university|college|school of|institute/i.test(l.text)
  )
  const affLine = sorted.find((l) => /university|college|school of|institute|academy/i.test(l.text))
  const kwLine = sorted.find((l) => /^keywords\s*[:：]/i.test(l.text.trim()))
  const absLabel = sorted.find((l) => /^A\s*B\s*S\s*T\s*R\s*A\s*C\s*T\s*$/i.test(l.text.trim()))
  const introLine = sorted.find((l) => /^1\.\s+introduction/i.test(l.text.trim()))

  for (const l of sorted) {
    if (/ScienceDirect|journal homepage|Contents lists|Reliability Engineering|VOL\.?\s*\d+|ISSN|www\.elsevier/i.test(l.text)) {
      l.forceKind = 'meta'
    }
  }
  if (titleLine) {
    const end = authorsLine ? authorsLine.yTop - 1 : titleTop + maxFs * 4
    for (const l of sorted) {
      if (l.yTop >= titleTop - 1 && l.yTop < end) {
        l.forceKind = l.fontSize >= maxFs - 2 ? 'heading' : 'paragraph'
      }
    }
  }
  if (authorsLine) {
    const end = affLine ? affLine.yTop - 1 : authorsLine.yTop + authorsLine.fontSize * 2
    for (const l of sorted) {
      if (l.yTop >= authorsLine.yTop - 1 && l.yTop < end) l.forceKind = 'paragraph'
    }
  }
  if (kwLine) {
    const end = absLabel ? absLabel.yTop - 1 : kwLine.yTop + 60
    for (const l of sorted) {
      if (l.yTop >= kwLine.yTop - 1 && l.yTop <= end) l.forceKind = 'paragraph'
    }
  }
  if (absLabel) {
    const end = introLine ? introLine.yTop - 1 : sorted[sorted.length - 1].yTop + 1
    for (const l of sorted) {
      if (l.yTop >= absLabel.yTop - 1 && l.yTop < end) l.forceKind = 'paragraph'
    }
  }
  if (introLine) introLine.forceKind = 'heading'
}

/** 收集矩形内的文本行（坐标转为相对 rect 左上角的 pt），
 *  供原子块的可选中文字覆盖层使用（对标 Scholaread 的定位文字） */
function collectZoneText(
  lines: Line[],
  page: number,
  rect: { x0: number; x1: number; y0: number; y1: number }
): Array<{ x: number; y: number; fs: number; text: string }> {
  const out: Array<{ x: number; y: number; fs: number; text: string }> = []
  for (const l of lines) {
    if (l.page !== page) continue
    const cx = (l.x0 + l.x1) / 2
    const cy = l.yTop + Math.max(l.fontSize, 6) / 2
    if (cx < rect.x0 - 1 || cx > rect.x1 + 1 || cy < rect.y0 - 1 || cy > rect.y1 + 1) continue
    const text = l.text.trim()
    if (!text) continue
    out.push({
      x: Math.round((l.x0 - rect.x0) * 10) / 10,
      y: Math.round((l.yTop - rect.y0) * 10) / 10,
      fs: Math.round(Math.max(4, l.fontSize) * 10) / 10,
      text
    })
  }
  return out.sort((a, b) => a.y - b.y || a.x - b.x)
}

/** 整页横排的表格（综述论文里的宽表：整页顺时针转 90° 排版，表注在左缘竖排、行自下而上、
 *  列自左而右）。横排的行判据全部失效：表体的一行在页面上是一条竖行，行顶只落到首字附近，
 *  几十行表体被拆成上百条短段落、表注只剩一行。一页里有成片的旋转行、其中有 "Table N"
 *  表注时，整片旋转行收成一个表格区，裁图时转正（见 reader 的 attachTables） */
function detectRotatedTables(lines: Line[]): void {
  const byPage = new Map<number, Line[]>()
  for (const l of lines) {
    if (l.skip || !l.rot || !l.rotBox || l.image) continue
    if (!byPage.has(l.page)) byPage.set(l.page, [])
    byPage.get(l.page)!.push(l)
  }
  /** 已识别的横排表：表号 → 表注行（续页的 "(continued)" 沿用题名） */
  const titled = new Map<string, Line>()
  const numOf = (text: string): string =>
    /^\s*(?:table|表)\s*([IVXLC]{1,6}|\d+(?:[-‐‑–—]\d+)?)/i.exec(text)?.[1] ?? ''
  const consumed: Line[] = []
  for (const page of [...byPage.keys()].sort((a, b) => a - b)) {
    const rot = byPage.get(page)!
    if (rot.length < 4) continue
    const isCap = (l: Line): boolean => isTableCaptionStart(l.text.trim()) && l.text.trim().length < 400
    const caps = rot.filter(isCap)
    // 同一张表分成左右两片时表注会有两条：取字多的那条
    const cap = [...caps].sort((a, b) => b.text.length - a.text.length)[0]
    if (!cap) continue
    // 表注折行：旋转版式里的"下一行"在页面上是紧挨右侧的竖行（同一片 y 范围、行距一个字高）
    let last = cap
    let capText = cap.text.replace(/\s+/g, ' ').trim()
    let capHtml = cap.rich ?? cap.html
    const extra: Line[] = []
    for (let guard = 0; guard < 3; guard++) {
      const lb = last.rotBox!
      const next = rot.find((o) => {
        if (o === cap || caps.includes(o) || extra.includes(o)) return false
        const ob = o.rotBox!
        const ov = Math.min(ob.y1, lb.y1) - Math.max(ob.y0, lb.y0)
        return (
          ob.x0 >= lb.x1 - 1 &&
          ob.x0 - lb.x1 <= Math.max(cap.fontSize, 6) * 0.9 &&
          ov >= Math.min(ob.y1 - ob.y0, lb.y1 - lb.y0) * 0.6 &&
          /^[a-z(]/.test(o.text.trim())
        )
      })
      if (!next) break
      const t = next.text.trim()
      if (/[A-Za-z]{2,}[-\u2010]$/.test(capText) && /^[a-z]/.test(t)) {
        capText = `${capText.slice(0, -1)}${t}`
        capHtml = `${capHtml.replace(/[-\u2010](?=(?:<\/(?:b|i|u|em|strong|span)>)*$)/, '')}${next.rich ?? next.html}`
      } else {
        capText = `${capText} ${t}`
        capHtml = `${capHtml} ${next.rich ?? next.html}`
      }
      extra.push(next)
      last = next
    }
    // 续页的表注 "Table 4 (continued)"：沿用上一页的题名（linesToBlocks 的 tableContOf 规则）
    const num = numOf(cap.text)
    if (/^\s*tab[a-z]{0,3}\.?\s*[IVXLC\d]+[a-z]?\s*\((?:continued|cont\.?)\)\s*$/i.test(cap.text) && num) {
      const prev = titled.get(num)
      if (prev) cap.tableContOf = prev
    } else if (num) titled.set(num, cap)
    const z = { x0: Infinity, y0: Infinity, x1: -Infinity, y1: -Infinity }
    for (const l of rot) {
      const b = l.rotBox!
      z.x0 = Math.min(z.x0, b.x0)
      z.y0 = Math.min(z.y0, b.y0)
      z.x1 = Math.max(z.x1, b.x1)
      z.y1 = Math.max(z.y1, b.y1)
    }
    cap.tableZone = { x0: z.x0 - 3, y0: z.y0 - 3, x1: z.x1 + 3, y1: z.y1 + 3 }
    // 竖行的横排几何对不上：不建可选中文字覆盖层
    cap.zoneText = []
    cap.rotTable = cap.rotUp ? 90 : -90
    cap.text = capText
    cap.html = capHtml
    for (const l of rot) if (l !== cap) consumed.push(l)
  }
  if (consumed.length > 0) {
    const dead = new Set(consumed)
    for (let k = lines.length - 1; k >= 0; k--) if (dead.has(lines[k])) lines.splice(k, 1)
  }
}

export function detectTableZones(lines: Line[], bodySize: number): void {
  /** 整行几乎都是数字（"98.7 65.2 67.8 … 99.3 72.3"）：密排数据表里相邻单元格
   *  间隙小、被拼成一条长行，按词数上限会被拒收 → 表格从该行起整段丢失 */
  const numericRow = (l: Line): boolean => {
    const toks = l.text.trim().split(/\s+/)
    if (toks.length < 3) return false
    let n = 0
    for (const w of toks) if (/^\d[\d.,]*%?$/.test(w)) n++
    return n >= toks.length * 0.7
  }
  /** 表头/数据行被拼成一条长行（"MSE MAE MSE MAE …"、"ETTh1 ETTh2 0.353 0.387 …"）：
   *  词很多，但都是大写/数字开头的短记号，不是句子 */
  const tokenRow = (l: Line): boolean => {
    const toks = l.text.trim().split(/\s+/)
    return (
      toks.length >= 6 &&
      toks.every((w) => w.length <= 14) &&
      toks.filter((w) => /^[a-z]/.test(w)).length <= toks.length * 0.2
    )
  }
  /** 表格横线被 OCR 认成的字符串（"一————————————————"、"二————二__一"）：
   *  六成以上是横线/下划线类字符。开头的 "一/二" 是 OCR 把长横线认成了汉字 */
  const isRuleLine = (l: Line): boolean => {
    const t = l.text.replace(/\s/g, '')
    if (t.length < 3) return false
    const n = (t.match(/[—–―\-‐_=·…]+/g) ?? []).join('').length
    return n >= t.length * 0.6
  }
  const isTableRow = (l: Line): boolean => {
    const t = l.text.replace(/\s/g, '')
    // 长句不是表格行（MuPDF 路径 fragCount=词数，旧判据 fragCount>=3 会把
    // 普通正文全部误收 → 表格裁图吞掉大段正文/整页）
    if (l.wordCount > 12 && !numericRow(l) && !tokenRow(l)) return false
    if (l.text.length > 100 && !numericRow(l) && !tokenRow(l)) return false
    if (numericRow(l) || tokenRow(l)) return true // 数字数据行 / 记号表头行（已拼成一条长行）
    if (t.length <= 8) return true // 短单元格
    // 一两个词的表头单元格（"Precision" "Recall" "Traditional Zero-Shot"）：
    // 只看字符数会把它们漏掉，表格在表头处被截断
    if (l.wordCount <= 2 && t.length <= 24) return true
    if (l.wordCount >= 3 && l.text.length < 70) return true // 多列对齐行
    if (t.length < 32 && /\d|[/.]/.test(t)) return true // 数字/斜杠数据行
    // 参数格（扫描件 OCR："nltcr=64，stridc=(1，1)，砘r扎ef_(3，1)"）：三十多个字符、
    // 带等号/数字，空格分隔只有一两个词。成句的正文行（汉字计词）词数远多于此
    if (
      t.length >= 20 &&
      t.length < 44 &&
      l.text.trim().split(/\s+/).length <= 3 &&
      /\d/.test(t) &&
      (t.match(/[A-Za-z0-9=×x()（）]/g) ?? []).length >= t.length * 0.5
    )
      return true
    return false
  }
  const isProse = (l: Line): boolean => {
    if (isTableCaptionStart(l.text)) return false
    if (numericRow(l) || tokenRow(l)) return false
    if (l.text.length > 70 && l.wordCount >= 10) return true
    // 短行正文（窄栏/缩排段每行 50-70 字符）：大写单词（可带连字符）开头、8 词以上、
    // 无多位数字 → 句子而非表格单元格
    const t = l.text.trim()
    return l.wordCount >= 8 && /^[A-Z][A-Za-z-]+\s/.test(t) && !/\d{2,}/.test(t)
  }
  /** 页脚/页眉样式的行（"VOLUME 14, 2026"、页码、全大写卷期行）：
   *  表格排到版心底部时页脚紧跟其后，会被当成最后一行吞进裁图 */
  const isFooterLike = (l: Line): boolean => {
    const t = l.text.trim()
    if (/^(volume|vol\.?)\s+\d+/i.test(t)) return true
    // 纯数字行只有出现在页顶/页底才是页码；表格首列的 "1""2""3" 是单元格，
    // 不加位置限制会在第一行数据处把表格截断（M2FN 的 Table 3 只剩表注）
    if (/^\d{1,4}$/.test(t)) return l.yTop < 60 || l.yTop > 690
    // 全大写的卷期行（"IEEE TRANSACTIONS ON …, VOL. 72, 2023"）必须带大写字母：
    // 纯数字数据行（"2.03 0.32"、"98.3 77.2 72.5 96.1 74.5"）同样没有小写字母，
    // 不加这一条会在第一行数据处把表格截断
    if (
      t.length >= 8 &&
      !/[a-z]/.test(t) &&
      /\d/.test(t) &&
      (t.match(/[A-Z]/g) ?? []).length >= 3 &&
      /^[A-Z0-9 ,.&:()–-]+$/.test(t)
    )
      return true
    return false
  }
  /** 参考文献条目（"[1] D. Xiaobing…" / "REFERENCES"）：绝不属于表格体 */
  const isRefEntry = (l: Line): boolean =>
    /^\[\s*\d{1,3}\s*\]/.test(l.text.trim()) || /^(references?|bibliography|参考文献)(?![A-Za-z])/i.test(l.text.trim())
  // 栏界按页面真实文本范围计算（不同期刊栏宽/页边距差异很大：
  // 有的右栏从 297 起，写死 x>=306 会把表注判成"跨栏"→ 裁全页宽，
  // 把左栏正文一起框进表格裁图）
  const pageSpan = new Map<number, { minX: number; maxX: number; mid: number }>()
  for (const l of lines) {
    // 只统计正文带（排除页眉/页脚/页码，它们的极限 x 会把栏界算偏）
    if (l.yTop < 50 || l.yTop > 750) continue
    const cur = pageSpan.get(l.page)
    if (!cur) pageSpan.set(l.page, { minX: l.x0, maxX: l.x1, mid: 0 })
    else {
      cur.minX = Math.min(cur.minX, l.x0)
      cur.maxX = Math.max(cur.maxX, l.x1)
    }
  }
  for (const v of pageSpan.values()) v.mid = (v.minX + v.maxX) / 2
  // 判断页面是否实际单栏：右栏（x0≥mid）的行少于 3 → 表注/算法标题即使
  // 只占左半行，裁图也应取整页正文带宽度（MDPI 算法框曾只裁到 x=293）
  const singleCol = new Set<number>()
  for (const [pg, span] of pageSpan) {
    let right = 0
    for (const l of lines) {
      if (l.page !== pg || l.yTop < 50 || l.yTop > 750) continue
      // 只把宽正文行当右栏证据：图内标签/公式编号会误判页面为双栏
      if (
        l.x0 >= span.mid + 4 &&
        l.x1 - l.x0 > (span.maxX - span.minX) * 0.3 &&
        l.wordCount >= 6
      )
        right++
    }
    if (right < 3) singleCol.add(pg)
  }
  const colOf = (l: Line): { x0: number; x1: number } => {
    const span = pageSpan.get(l.page) ?? { minX: 20, maxX: 592, mid: 306 }
    if (singleCol.has(l.page)) return { x0: span.minX - 4, x1: span.maxX + 4 }
    if (l.x0 >= span.mid) return { x0: span.mid + 4, x1: span.maxX + 4 }
    if (l.x1 <= span.mid) return { x0: span.minX - 4, x1: span.mid - 4 }
    return { x0: span.minX - 4, x1: span.maxX + 4 }
  }
  /** 几何候选：同页、同栏、表注下方（直到版心底，长表可排满整页），按 y 升序。
   *  不能按阅读序收行 —— orderLines 会把公式碎片/算法体拆到别的"栏桶"，
   *  按序收会跨过整段正文（实测 TABLE II 因此吞掉两段正文） */
  const candidatesBelow = (cap: Line, band: { x0: number; x1: number }): Line[] =>
    lines
      .filter(
        (l) =>
          l !== cap &&
          !l.skip &&
          l.page === cap.page &&
          l.yTop > cap.yTop + 1 &&
          l.yTop < Math.min(cap.yTop + 720, docTextBottom + 30, 790) &&
          // 必须落在表注所在栏带内：±60pt 重叠会把邻栏正文放进候选
          // （实测左栏 "signals in the laboratory…" 被当成表格行）
          l.x0 >= band.x0 - 8 &&
          l.x1 <= band.x1 + 8
      )
      .sort((a, b) => a.yTop - b.yTop)

  const consumed = new Set<Line>()
  // 版心底：各页最靠下一条正文行（yTop 在 500–780 之间，更低的页脚不计）的行顶的最大值。
  // 表注排在页面底部、表体又不在文本层时，表格区延到这里
  let docTextBottom = 0
  {
    const perPageBottom = new Map<number, number>()
    for (const l of lines) {
      if (l.skip || l.yTop > 780 || l.yTop < 500 || l.image) continue
      perPageBottom.set(l.page, Math.max(perPageBottom.get(l.page) ?? 0, l.yTop))
    }
    for (const v of perPageBottom.values()) docTextBottom = Math.max(docTextBottom, v)
  }
  // 表格区下界：版心底再放一个行高（信纸版心约 740 → 752；A4 期刊约 778 → 790）
  const pageFloor = Math.min(docTextBottom + 12, 795)
  // 各表注在"表注在下方"默认假设下收下的表体行（版式改判时要放回行流）
  const capRows = new Map<Line, Line[]>()
  // 调试：globalThis.__plTable = 页码 时打印该页每个表注的判定过程
  const tdbgPage = (globalThis as { __plTable?: number }).__plTable
  const tdbg = (cap: Line, msg: string): void => {
    if (tdbgPage === cap.page) console.log(`[table p${cap.page} y=${cap.yTop.toFixed(0)}] "${cap.text.trim().slice(0, 40)}" → ${msg}`)
  }
  /** 表注续行：紧贴表注首行之下、同字号、左边界对齐，行距 ≤1.8 字高。
   *  表题字号小于正文时（绝大多数期刊），其后的表题附注（"Bold indicates…"）
   *  一并属于表题；表题与正文同字号时，只能按"未以句末标点收尾"续接。
   *  表题折行必须先并进表题——否则续行会被当成"表体首行"（CVPR 的
   *  "Table 2: … accu- / racy on MVTec-AD…" 只裁到表题，真正的表体全丢） */
  // 双语表题的英文题名行 → 所属的中文表题行（这些行不再当独立表注处理）
  const enCapOf = new Map<Line, Line>()
  const capRunOf = (cap: Line, band: { x0: number; x1: number }): Line[] => {
    const run = [cap]
    let last = cap
    let text = cap.text.trim()
    const smallCap = cap.fontSize < bodySize * 0.97
    const centered = cap.x0 > band.x0 + 20
    // 同一基线上的各段合起来的横向范围：OCR 文本层会把居中的表题折行拆成几段
    //（"dynaInic and static two—state fusion" + "011 perfbrmance"）
    const clusterOf = (l: Line): { x0: number; x1: number; n: number } => {
      const peers = lines.filter(
        (o) => o !== l && !o.skip && o.page === cap.page && Math.abs(o.yTop - l.yTop) <= 2 && o.x1 > band.x0 && o.x0 < band.x1
      )
      return {
        x0: Math.min(l.x0, ...peers.map((p) => p.x0)),
        x1: Math.max(l.x1, ...peers.map((p) => p.x1)),
        n: peers.length
      }
    }
    const aligned = (cl: { x0: number; x1: number }): boolean =>
      Math.abs(cl.x0 - cap.x0) <= 6 ||
      // 居中排的表题：每行各自居中，左边界不齐，按行中心对齐判断
      (centered && Math.abs((cl.x0 + cl.x1) / 2 - (cap.x0 + cap.x1) / 2) <= 30 && cl.x0 > band.x0 + 10)
    // 同一基线上还有别的文字 → 表格的一行（多个单元格）：表题至此为止，否则第一列的
    // 单元格会被逐行吞进表题。例外：各段合起来仍居中、不到栏宽的七成 → 还是表题的一行
    const capLineOk = (cl: { x0: number; x1: number; n: number }): boolean =>
      cl.n === 0 ||
      (centered && (cl.x1 - cl.x0) <= (band.x1 - band.x0) * 0.7 && Math.abs((cl.x0 + cl.x1) / 2 - (cap.x0 + cap.x1) / 2) <= 40)
    const nextCont = (from: Line): Line | undefined =>
      lines
        .filter((l) => {
          if (
            !l.skip &&
            l !== from &&
            l.page === cap.page &&
            l.yTop > from.yTop &&
            l.yTop - from.yTop <= Math.max(from.fontSize, 6) * 1.8 + 2 &&
            // MuPDF 行高随字形抖动 ±1pt（有无括号/升降部）：同字号行也会差 1
            Math.abs(l.fontSize - cap.fontSize) <= 1.15
          ) {
            const cl = clusterOf(l)
            return aligned(cl) && capLineOk(cl) && !isCaptionText(l.text) && !isSectionHeadingLine(l)
          }
          return false
        })
        .sort((a, b) => a.yTop - b.yTop)[0]
    for (;;) {
      const next = nextCont(last)
      if (!next) break
      if (baselinePeers(next, band) > 0) {
        for (const p of lines)
          if (
            p !== next && !p.skip && !run.includes(p) && p.page === cap.page && Math.abs(p.yTop - next.yTop) <= 2 &&
            p.x1 > band.x0 && p.x0 < band.x1
          )
            run.push(p)
      }
      // 表题与正文同字号：已以句号收尾、下一行另起大写句 → 是正文，不是表题
      if (!smallCap && /[.!?]$/.test(text) && /^[A-Z]/.test(next.text.trim())) {
        // 例外：CVPR 版式把表题附注（"Our method achieves the best … Bold and
        // underline represent optimal …"）排在表题与表体之间。往下试收同字号的
        // 整句行，其后紧贴的若是小字表格行，这些行就是附注，属于表题
        const ext: Line[] = []
        let e = last
        for (;;) {
          const c = nextCont(e)
          if (
            !c ||
            isTableCaptionStart(c.text.trim()) ||
            isFigureCaptionStart(c.text) ||
            isSectionHeadingLine(c)
          )
            break
          ext.push(c)
          e = c
          if (ext.length >= 6) break
        }
        const after = ext.length
          ? lines
              .filter(
                (l) =>
                  !l.skip &&
                  l.page === cap.page &&
                  l.yTop > e.yTop + 1 &&
                  l.x0 >= band.x0 - 8 &&
                  l.x1 <= band.x1 + 8
              )
              .sort((a, b) => a.yTop - b.yTop)[0]
          : undefined
        if (
          after &&
          after.yTop - e.yTop <= bodySize * 3.6 &&
          (after.fontSize < cap.fontSize * 0.97 || baselinePeers(after, band) > 0) &&
          isTableRow(after)
        )
          run.push(...ext)
        break
      }
      run.push(next)
      last = next
      text = next.text.trim()
    }
    // 中文期刊的双语表题："表N 中文题名"下一行是 "Table N 英文题名"（可折行；OCR 会把
    // "Table" 与编号拆成两段、把 Table 认成 "Tablc"）：英文题名属于同一条表题，表体从它
    // 之下开始。否则英文题名被当成"下一个表注"——中文表题之下收不到表体，英文题名自己
    // 又只收到折行的一两行（自动化学报的表 1/2/7/8 全部因此丢失或只剩一小条）
    const rowOf = (l: Line): Line[] =>
      lines
        .filter(
          (o) =>
            !o.skip &&
            o.page === cap.page &&
            Math.abs(o.yTop - l.yTop) <= 3.5 &&
            !run.includes(o) &&
            o.x1 > band.x0 &&
            o.x0 < band.x1
        )
        .sort((a, b) => a.x0 - b.x0)
    let enFs = 0
    let enCx = 0
    for (let guard = 0; guard < 4 && /^\s*表/.test(cap.text); guard++) {
      const first = lines
        .filter((l) => {
          if (l.skip || run.includes(l) || l.page !== cap.page) return false
          const dy = l.yTop - last.yTop
          if (dy <= 1 || dy > Math.max(last.fontSize, 6) * 1.8 + 4) return false
          // 英文题名紧贴在中文题名之下
          return l.yTop - cap.yTop <= Math.max(cap.fontSize, 6) * 6
        })
        .sort((a, b) => a.yTop - b.yTop || a.x0 - b.x0)[0]
      if (!first) break
      const row = [first, ...rowOf(first)].sort((a, b) => a.x0 - b.x0)
      const joined = row.map((l) => l.text.trim()).join(' ')
      const cx = (row.reduce((n, l) => n + l.x0, 0) / row.length + row.reduce((n, l) => n + l.x1, 0) / row.length) / 2
      if (guard === 0) {
        const en = EN_TABLE_CAPTION_RE.exec(joined)
        if (!en) break
        // 编号要对得上：紧挨着的另一张表的英文题名不属于本表
        const zhNum = /^\s*表\s*([IVXLC\d]+(?:[-‐‑–—]\d+)?)/.exec(cap.text)?.[1]?.replace(/\s/g, '')
        const enNum = en[0].replace(/^[^\dIVXLC]*/, '').replace(/\s/g, '')
        if (zhNum && enNum && zhNum !== enNum) break
      } else {
        // 英文题名的折行续行：同字号、行距紧、各自居中（行中心对齐）；再遇到一条题名就停
        if (EN_TABLE_CAPTION_RE.test(joined) || Math.abs(first.fontSize - enFs) > 1.15) break
        if (Math.abs(cx - enCx) > 45) break
      }
      run.push(...row)
      for (const l of row) enCapOf.set(l, cap)
      last = row.reduce((m, l) => (l.yTop > m.yTop ? l : m), first)
      if (guard === 0) {
        enFs = first.fontSize
        enCx = cx
      }
    }
    return run
  }
  /** 同一基线（±2pt）、同栏带内还有几条别的文字行。表题的每一行都独占一行；
   *  表格的一行常被拆成多个单元格，同基线上有多条 */
  const baselinePeers = (l: Line, band: { x0: number; x1: number }): number =>
    lines.filter(
      (o) =>
        o !== l &&
        !o.skip &&
        o.page === l.page &&
        Math.abs(o.yTop - l.yTop) <= 2 &&
        o.x1 > band.x0 &&
        o.x0 < band.x1
    ).length

  /** 向上找表体：表注排在表体下方的版式（CVPR/ICML："Table 3: …" 在表格之下）。
   *  返回表体行与矩形；上方不是"表格形态"时返回 null。 */
  const scanAbove = (
    cap: Line
  ): {
    rows: Line[]
    rect: { x0: number; x1: number; y0: number; y1: number }
    multi: number
    levels: number
    /** 收到的行顶上紧挨着另一条表注 */
    underCap: boolean
  } | null => {
    const band = colOf(cap)
    const above = lines
      .filter(
        (l) =>
          l !== cap &&
          !l.skip &&
          l.page === cap.page &&
          l.yTop > 55 &&
          l.yTop < cap.yTop - 1 &&
          l.yTop > cap.yTop - 420 &&
          l.x0 >= band.x0 - 8 &&
          l.x1 <= band.x1 + 8
      )
      .sort((a, b) => b.yTop - a.yTop)
    const rows: Line[] = []
    let prevY = cap.yTop
    // 收到的"表体"顶上紧挨着另一条表注：它是上一张表的表体（表注在上的版式里，
    // 两张表上下相邻），本表注的表体并不在上方
    let underCap = false
    for (const l of above) {
      // 表体末行与表注之间隔着表底横线 + 表题前距（LaTeX 约 2 行），
      // 第一行的间距放宽；表内各行之间仍然要求紧贴
      if (prevY - l.yTop > (rows.length === 0 ? bodySize * 3.6 : bodySize * 2.4)) break
      if (isRefEntry(l) || isSectionHeadingLine(l) || isFigureCaptionStart(l.text)) break
      if (isTableCaptionStart(l.text.trim())) {
        underCap = true
        break
      }
      if (l.fontSize > bodySize * 1.5) break
      // 表格上方的正文：成句的长行（单元格一般不以句末标点收尾）
      if (l.wordCount >= 13 && l.text.length >= 85 && /[.!?]["'”’)\]]*$/.test(l.text.trim()))
        break
      rows.push(l)
      prevY = l.yTop
    }
    if (rows.length < 2) {
      tdbg(cap, `向上找表体：只收到 ${rows.length} 行`)
      return null
    }
    // 上方必须是"表格形态"，三条满足其一：
    //  ① 多列表：同一基线上有 ≥2 个单元格，且这样的行占多数；
    //  ② 数据表：六成以上是短单元格（≤3 词）或带数字的行；
    //  ③ 文字型表格：整体字号小于正文。
    // 表注在上的期刊（Elsevier/IEEE）表体没被认出来时，上方是正文——每行一条、
    // 排满栏宽、正文字号——三条都不满足，不会把段落圈进表
    const levels = new Set(rows.map((r) => Math.round(r.yTop))).size
    const multi = [...new Set(rows.map((r) => Math.round(r.yTop)))].filter(
      (y) => rows.filter((r) => Math.round(r.yTop) === y).length >= 2
    ).length
    // 汉字行里的数字不代表"短数据格"：中文正文每行都常有编号/数值（扫描件双栏正文
    // 45 行曾被当成表体，表注在下方得到一票）
    const shortish = rows.filter((l) => l.wordCount <= 3 || (/\d/.test(l.text) && cjkCount(l.text) < 8)).length
    const smallFont = rows.every((l) => l.fontSize <= bodySize * 0.95)
    // 上方是两端对齐的正文（每行独占一条基线、顶到栏右缘）：扫描件正文字号参差，
    // 可能整体比"正文字号"小，但不是表体（表注上方的双栏正文曾被当成 45 行表体）
    const full = rows.filter((r) => r.x1 >= band.x1 - 10 && baselinePeers(r, band) === 0).length
    if (rows.length >= 3 && full >= rows.length * 0.6) {
      tdbg(cap, `向上找表体：上方是排满栏宽的正文行（${full}/${rows.length}），不是表体`)
      return null
    }
    // 上方是分栏正文（中文期刊扫描件：每栏一行、行内带逗号句号、几乎没有数字）：不是表体
    const proseLike = (t: string): boolean => {
      const s = t.replace(/\s+/g, '')
      const digits = (s.match(/\d/g) ?? []).length
      if (!s || digits > s.length * 0.12) return false
      if (cjkCount(s) >= 12) return /[，。；、：！？]/.test(s)
      return t.trim().split(/\s+/).length >= 10 || (s.length >= 60 && /[.,;:]/.test(s))
    }
    const proseN = rows.filter((r) => proseLike(r.text)).length
    if (rows.length >= 6 && proseN >= rows.length * 0.6) {
      tdbg(cap, `向上找表体：上方是成句的正文行（${proseN}/${rows.length}），不是表体`)
      return null
    }
    if (!(multi >= 2 && multi >= levels * 0.5) && shortish < rows.length * 0.6 && !smallFont) {
      tdbg(
        cap,
        `向上找表体：${rows.length} 行不像表格（多列行 ${multi}/${levels}，短/数字行 ${shortish}，小字 ${smallFont}）`
      )
      return null
    }
    return {
      rows,
      rect: {
        x0: Math.min(band.x0, Math.min(...rows.map((l) => l.x0))) - 2,
        x1: band.x1,
        y0: Math.min(...rows.map((l) => l.yTop)) - 3,
        y1: cap.yTop - 1
      },
      multi,
      levels,
      underCap
    }
  }

  /** 表注下方（跳过表题续行）紧贴的第一条内容行是否表格行 */
  const belowIsTable = (cap: Line): boolean => {
    const band = colOf(cap)
    const run = capRunOf(cap, band)
    const capEnd = run[run.length - 1]
    const capBottom = capEnd.yTop + Math.max(capEnd.fontSize, 6)
    const cands = candidatesBelow(cap, band).filter((l) => l.yTop >= capBottom - 1)
    const first = cands[0]
    if (!first) return false
    if (first.yTop - capEnd.yTop > bodySize * 3.6) return false
    if (isProse(first) || isSectionHeadingLine(first) || isFigureCaptionStart(first.text)) return false
    if (baselinePeers(first, band) > 0) return true
    // 独占基线的行：正文行（上一栏续过来的句子、粗体小标题起头的段落行）按词数/字符数
    // 判据同样是"表格行"（CVPR 的表注之下紧跟正文，曾因此投票失败、整张表丢失）。
    // 表体得有表格形态——头几行里有多单元格行，或 ≥2 行短格/数据行
    const head = cands.filter((l) => l.yTop - first.yTop <= bodySize * 4.5)
    if (head.some((o) => o !== first && baselinePeers(o, band) > 0 && !isProse(o))) return true
    return head.filter((o) => !isProse(o) && (numericRow(o) || tokenRow(o) || o.wordCount <= 3)).length >= 2
  }

  /** 表题之下是一大片空白（≥3 行高，直到下一段文字或版心底）：表体不在文本层
   * （整页是扫描图、或表格是图片），表体在下方。只在上方不像表体时才算数：
   * 表注排在表体下方的版式里，表注之下常是空的 */
  const blankBelow = (cap: Line): boolean => {
    const band = colOf(cap)
    const run = capRunOf(cap, band)
    const capEnd = run[run.length - 1]
    const capBottom = capEnd.yTop + Math.max(capEnd.fontSize, 6)
    const first = candidatesBelow(cap, band).find((l) => l.yTop >= capBottom - 1)
    if (first && first.yTop - capEnd.yTop <= bodySize * 3.6) return false
    const until = first ? first.yTop : docTextBottom
    return until - capBottom >= bodySize * 3
  }

  /** 表题之下是空白时，"表体在上方"只有上方确实是多列表才成立：否则上方是正文、
   * 图内文字（扫描件的图轴标签），表体是不在文本层的图片 */
  const tableAbove = (cap: Line, a: NonNullable<ReturnType<typeof scanAbove>>): boolean =>
    !blankBelow(cap) || (a.multi >= 2 && a.multi >= a.levels * 0.5)

  /** 正文句末的交叉引用折到了下一行（"… are shown in" / "Table 2."，或 "… as shown in" /
   *  "Table I. Early AI methods were primarily based on …" 接着往下写）：上一行是同一栏里
   *  没写完的正文句（正常行距、同字号、不以句末标点收尾）→ 这一行开头的 "Table N" 是引用，
   *  不是表注。带题名时还要求它就是该段的续行：左边缘对齐、非粗体标签 */
  const isRefTail = (cap: Line): boolean => {
    const afterNum = cap.text.trim().replace(TABLE_CAPTION_RE, '').trim()
    const bare = afterNum === '' || /^[.:：，,、\-—–]$/.test(afterNum)
    if (!bare && (cap.bold || cap.leadBold)) return false
    const band = colOf(cap)
    const prev = lines
      .filter(
        (o) =>
          o !== cap &&
          !o.skip &&
          o.page === cap.page &&
          o.x1 > band.x0 &&
          o.x0 < band.x1 &&
          o.yTop < cap.yTop - 1 &&
          cap.yTop - o.yTop <= Math.max(cap.fontSize, 6) * 2.2 &&
          Math.abs(o.fontSize - cap.fontSize) <= 0.6
      )
      .sort((a, b) => b.yTop - a.yTop)[0]
    if (!prev) return false
    if (!(prev.wordCount >= 8 && !/[.!?:;，,。！？；:]["'”’)\]）]*$/.test(prev.text.trim()))) return false
    if (bare) return true
    return (
      Math.abs(cap.x0 - prev.x0) <= 2 &&
      Math.abs(cap.fontSize - prev.fontSize) <= 0.5 &&
      cap.yTop - prev.yTop <= prev.fontSize * 1.45
    )
  }

  // 版式约定投票：表注在表体上方还是下方，是整篇文档的排版约定。
  // 单看一张表分不清——CVPR 里表注下方可能紧跟着下一张表。只在"上方像表、
  // 下方不像"（或反之）的表注上投票，两种版式都像的不投
  const aboveCands = new Map<Line, NonNullable<ReturnType<typeof scanAbove>>>()
  let voteBelow = 0
  let voteAbove = 0
  // 先把中文表题之下的英文题名行登记好：它们属于上一行表题，不是独立表注
  for (const cap of lines) {
    if (cap.skip || !/^\s*表/.test(cap.text) || !isTableCaptionStart(cap.text.trim())) continue
    capRunOf(cap, colOf(cap))
  }
  for (const cap of lines) {
    if (cap.skip || enCapOf.has(cap) || !isTableCaptionStart(cap.text.trim())) continue
    if (isRefTail(cap)) continue
    if (cap.rotTable) continue
    if (cap.text.trim().length > 500) continue
    const afterNum = cap.text.trim().replace(TABLE_CAPTION_RE, '').trim().replace(/^[.:：，,、\-—–]\s*/, '')
    if (/^[a-z]/.test(afterNum)) continue
    const a = scanAbove(cap)
    if (a) aboveCands.set(cap, a)
    const b = belowIsTable(cap) || (!a && blankBelow(cap))
    tdbg(cap, `版式投票：上方像表=${a ? `是（${a.rows.length} 行）` : '否'}，下方像表=${b ? '是' : '否'}`)
    if (a && !b) voteBelow++
    else if (b && !a) voteAbove++
  }
  const captionBelowDoc = voteBelow >= 2 && voteBelow > voteAbove
  if (tdbgPage)
    console.log(
      `[table] 版式投票：表注在下方 ${voteBelow}，在上方 ${voteAbove} → ${captionBelowDoc ? '表注在下方' : '表注在上方'}`
    )

  for (const cap of [...lines]) {
    if (cap.skip) continue
    if (enCapOf.has(cap)) continue
    if (cap.rotTable) continue
    if (!isTableCaptionStart(cap.text.trim())) continue
    if (isRefTail(cap)) {
      tdbg(cap, '正文句末的交叉引用折行（上一行没写完），不是表注')
      continue
    }
    // 插图/表格目录的条目（"表1-1 数字孪生对装备…的支撑方式 …… 23"，带引导点）不是表注
    if (isLotEntry(cap.text)) {
      tdbg(cap, '表格目录条目（引导点），跳过')
      continue
    }
    if (cap.text.trim().length > 500) {
      tdbg(cap, '表注过长，跳过')
      continue
    }
    // 行内散文提及 "Table V reports the 95% CI of…"：编号后紧跟小写词
    const afterNum = cap.text.trim().replace(TABLE_CAPTION_RE, '').trim().replace(/^[.:：，,、\-—–]\s*/, '')
    if (/^[a-z]/.test(afterNum)) {
      tdbg(cap, '正文提及（编号后是小写词），跳过')
      continue
    }
    let band = colOf(cap)
    let run = capRunOf(cap, band)
    let capEnd = run[run.length - 1]
    let capBottom = capEnd.yTop + Math.max(capEnd.fontSize, 6)
    // 跨栏通宽表（双栏期刊里排满页宽的表）：表注从左栏左缘起排、一行放得下时 colOf 给的是
    // 左栏带，右半张表的单元格全在带外——既收不全，也看不到下一张表的表注。
    // 按表注下方前几行在右半页有没有同基线的短单元格判定，是则改用整页宽的带
    const span = pageSpan.get(cap.page)
    // 表注本身排在右半页（右栏里的表）时，"右半页有同基线单元格"对每一行都成立，
    // 不能当通宽的证据：通宽表的表注一定从版心左缘起排
    // 左右两栏并排各排一张表时，两张表的表注顶部对齐、表体行行同基线，同样不是通宽
    const sideBySide = (l: Line): boolean =>
      lines.some(
        (o) =>
          !o.skip &&
          o !== l &&
          o.page === l.page &&
          o.x0 >= (pageSpan.get(l.page)?.mid ?? 0) &&
          isTableCaptionStart(o.text.trim()) &&
          Math.abs(o.yTop - l.yTop) <= 40
      )
    if (span && cap.x0 < span.mid && !sideBySide(cap) && band.x1 - band.x0 < (span.maxX - span.minX) * 0.9) {
      const firstRows = candidatesBelow(cap, band)
        .filter((l) => l.yTop >= capBottom - 1)
        .slice(0, 8)
      const levelYs = [...new Set(firstRows.map((l) => Math.round(l.yTop)))]
      const wideLevels = levelYs.filter((y) =>
        lines.some(
          (o) =>
            !o.skip &&
            o.page === cap.page &&
            o.x0 >= span.mid + 2 &&
            o.x1 <= span.maxX + 4 &&
            Math.abs(o.yTop - y) <= 2 &&
            isTableRow(o) &&
            o.x1 - o.x0 < (span.maxX - span.minX) * 0.4
        )
      ).length
      if (levelYs.length >= 2 && wideLevels >= 2 && wideLevels >= levelYs.length * 0.5) {
        tdbg(cap, `表体延伸到右半页（前 ${levelYs.length} 行里 ${wideLevels} 行在右半页有同基线单元格）→ 按通宽表处理`)
        band = { x0: span.minX - 4, x1: span.maxX + 4 }
        run = capRunOf(cap, band)
        capEnd = run[run.length - 1]
        capBottom = capEnd.yTop + Math.max(capEnd.fontSize, 6)
      }
    }
    const below = candidatesBelow(cap, band).filter((l) => l.yTop >= capBottom - 1)
    // IEEE 算法浮动体："TABLE N" 表注正下方是 "ALGORITHM M" → 交给算法检测
    if (below[0] && ALGO_CAPTION_RE.test(below[0].text.trim())) continue

    const rows: Line[] = []
    // 表内被跳过的装饰行（横线识别成的破折号串、OCR 乱码大字）：不是表格区的下界
    const junk = new Set<Line>()
    // 表体末尾混进来的表后正文（见 textResumeY）：不是表格行，也不参与"按行距"兜底
    const resumed = new Set<Line>()
    let prevY = capEnd.yTop
    let stopWhy = ''
    let stopLine: Line | null = null
    /** 本页正文栏的起点（双栏版面的左栏/右栏 x0）：正文字号、成句的行按 x0 聚类 */
    const bodyColStartsOf = (page: number): number[] => {
      const xs = lines
        .filter(
          (l) =>
            !l.skip &&
            l.page === page &&
            l.yTop > 50 &&
            l.yTop < 750 &&
            Math.abs(l.fontSize - bodySize) <= 0.6 &&
            (l.wordCount >= 8 || cjkCount(l.text) >= 20)
        )
        .map((l) => l.x0)
        .sort((a, b) => a - b)
      const out: number[] = []
      let cur: number[] = []
      for (const x of xs) {
        if (cur.length === 0 || x - cur[cur.length - 1] <= 3) cur.push(x)
        else {
          if (cur.length >= 5) out.push(cur[Math.floor(cur.length / 2)])
          cur = [x]
        }
      }
      if (cur.length >= 5) out.push(cur[Math.floor(cur.length / 2)])
      return out
    }
    /** 表体收行末尾是不是"表后恢复了排版的正文"：通宽表下方的两栏正文、窄栏正文每行
     * 只有几十个字符，按"多词短行"判据能逐行混进表体。正文的样子：连续 ≥3 个行层都是
     * 正文字号、每格 ≥3 词且占栏宽 ≥12%、行距 ≤1.7 字高；并且要么某一列的右边界一致
     * （两端对齐的正文栏），要么这些行层的格子起始于本页两个正文栏的起点（双栏正文）。
     * 返回第一个这样的行层的行顶，没有则 null */
    const textResumeY = (rs: Line[]): number | null => {
      const bandW = band.x1 - band.x0
      const levelYs: number[] = []
      for (const y of rs.map((r) => r.yTop).sort((a, b) => a - b)) {
        if (levelYs.length === 0 || y - levelYs[levelYs.length - 1] > 2) levelYs.push(y)
      }
      const colStarts = bodyColStartsOf(cap.page)
      const info = levelYs.map((y) => {
        const cells = rs.filter((r) => Math.abs(r.yTop - y) <= 2)
        let ok = cells.length > 0
        let wordy = false
        for (const c of cells) {
          if (Math.abs(c.fontSize - bodySize) > 0.7) ok = false
          if (c.x1 - c.x0 < bandW * 0.12 || c.wordCount < 3) ok = false
          if (c.wordCount >= 6 || cjkCount(c.text) >= 15) wordy = true
        }
        const starts = colStarts.filter((s) => cells.some((c) => Math.abs(c.x0 - s) <= 4)).length
        return { y, ok: ok && wordy, x1s: cells.map((c) => c.x1).sort((a, b) => a - b), twoCols: starts >= 2 }
      })
      for (let k = 0; k + 2 < info.length; k++) {
        const a = info[k]
        const b = info[k + 1]
        const c = info[k + 2]
        if (!(a.ok && b.ok && c.ok)) continue
        if (b.y - a.y > bodySize * 1.7 + 1 || c.y - b.y > bodySize * 1.7 + 1) continue
        const edges = [...a.x1s, ...b.x1s, ...c.x1s].sort((p, q) => p - q)
        const sameEdge = edges.some((e, i) => i + 2 < edges.length && edges[i + 2] - e <= 3)
        if (sameEdge || [a, b, c].filter((i) => i.twoCols).length >= 2) return a.y
      }
      return null
    }
    for (const l of below) {
      if (consumed.has(l)) continue
      stopLine = l
      // 表题与表体之间隔着表题后距 + 表顶横线（Springer 约 2.5 行），第一行
      // 放宽；表内各行之间按实测行距判定：行距中位数的 1.9 倍，夹在 2.4–3.4 行高之间
      //（折行文字格的表行距可达 2.6 行高：Elsevier 综述的 "Objects | References |
      // Methodologies" 表行距 31pt、正文 12pt；而单行表后紧跟的正文首行离末行也只有
      // 3 行高，固定的 3.4 倍上限会把它收进来——通宽表下方的两栏正文因此整段进裁图）。
      // 放宽只对表格行生效：下面第一行必须通过 isTableRow，正文行不会进来
      let maxGap = bodySize * 3.6
      if (rows.length > 0) {
        const levelYs: number[] = []
        for (const y of rows.map((r) => r.yTop).sort((a, b) => a - b)) {
          if (levelYs.length === 0 || y - levelYs[levelYs.length - 1] > 2) levelYs.push(y)
        }
        if (levelYs.length >= 2) {
          const ds: number[] = []
          for (let k = 1; k < levelYs.length; k++) ds.push(levelYs[k] - levelYs[k - 1])
          ds.sort((a, b) => a - b)
          maxGap = Math.min(bodySize * 3.4, Math.max(bodySize * 2.4, ds[Math.floor(ds.length / 2)] * 1.9))
        } else {
          // 只有表头一层：表体首行与表头之间是折行单元格的大行距
          maxGap = new Set(rows.map((r) => Math.round(r.yTop))).size < rows.length ? bodySize * 3.4 : bodySize * 2.4
        }
      }
      if (l.yTop - prevY > maxGap) {
        // 行距很宽的表（预印本模板里表行按双倍行距排：行距 26pt、字号 10pt）：本行同基线上
        // ≥2 格、各格与已收下的格子同列（左缘或列中心对齐）且同字号、其中带数字的短格 →
        // 仍是表体行
        const lvl = below.filter(
          (o) => !consumed.has(o) && Math.abs(o.yTop - l.yTop) <= 2 && o.x1 > band.x0 && o.x0 < band.x1
        )
        const sameCol = (c: Line): boolean =>
          rows.some(
            (r) =>
              Math.abs(r.fontSize - c.fontSize) <= 0.8 &&
              (Math.abs(r.x0 - c.x0) <= 4 || Math.abs((r.x0 + r.x1) / 2 - (c.x0 + c.x1) / 2) <= 9)
          )
        const wideSpaced =
          rows.length >= 2 &&
          l.yTop - prevY <= bodySize * 4 &&
          lvl.length >= 2 &&
          lvl.every(sameCol) &&
          lvl.some((c) => /\d/.test(c.text) && c.wordCount <= 4) &&
          !isProse(l) &&
          !isSectionHeadingLine(l)
        if (!wideSpaced) {
          stopWhy = `间距 ${(l.yTop - prevY).toFixed(0)}pt 超限`
          break
        }
      }
      // 折行单元格（Elsevier 无线三线表、附录里的提示词表：某一列是整段文字，按栏宽折行）。
      // 判据都锚定在**已收下的表格行**上，字号须与所对齐/相邻的格子一致（±0.8pt）：
      //   ① 非首列的行：左边界对齐表内某个非首列格子的列起点，且右边界离栏右缘 ≥1.5 字高
      //      （两端对齐的正文行会顶到栏右缘）或字号明显小于正文；
      //   ② 同一基线上紧邻着已收下的格子（同一行的另一格）。
      // 不能拿"同基线上有个短片段"当证据：通宽表下方的正文行会与邻栏的短行、行内引用
      // 同基线，整段正文被当成表体吞进裁图（71d2a8ab 的 References 标题因此丢失）
      if (rows.length >= 1 && l.fontSize <= bodySize * 1.05) {
        const tableLeft = Math.min(...rows.map((r) => r.x0))
        const sameFs = (r: Line): boolean => Math.abs(r.fontSize - l.fontSize) <= 0.8
        const cont =
          l.x0 >= tableLeft + 6 &&
          (l.x1 <= band.x1 - bodySize * 1.5 || l.fontSize <= bodySize * 0.96) &&
          rows.some((r) => r.x0 >= tableLeft + 6 && Math.abs(r.x0 - l.x0) <= 3 && sameFs(r))
        const peerCell = rows.some(
          (r) => sameFs(r) && Math.abs(r.yTop - l.yTop) <= 2 && (r.x1 <= l.x0 + 1 || r.x0 >= l.x1 - 1)
        )
        const cellLike =
          l.x0 >= tableLeft + 6
            ? cont || peerCell
            : // 首列的长文字行：同一基线右侧还有已收下的格子，且表内已有起始于其右侧的列
              rows.some((r) => sameFs(r) && Math.abs(r.yTop - l.yTop) <= 2 && r.x0 >= l.x1 - 1) &&
              rows.some((r) => r.x0 >= l.x1 + 2)
        if (cellLike) {
          if (l.yTop + Math.max(l.fontSize, 6) - cap.yTop > 700) {
            stopWhy = '超出 700pt'
            break
          }
          rows.push(l)
          prevY = l.yTop
          stopLine = null
          continue
        }
      }
      // 综述长表的列标题 "References" 是表格单元格，不是文献标题。它必须真是表里的一格：
      // 要么是表的第一行（其后各行的格子按它的列起点排），要么同基线的邻格对得上已收下的列
      //（通宽表之后的 "References" 章节标题与右栏的文献条目同基线，邻格和表的列对不上）
      const refHeaderPeers =
        /^(?:references?|bibliography)$/i.test(l.text.trim())
          ? lines.filter(
              (o) =>
                !o.skip &&
                o !== l &&
                o.page === l.page &&
                Math.abs(o.yTop - l.yTop) <= 2 &&
                o.x1 > band.x0 &&
                o.x0 < band.x1
            )
          : []
      const refsHeaderCell =
        refHeaderPeers.length > 0 &&
        (rows.length === 0 ||
          refHeaderPeers.some(
            (p) =>
              !rows.includes(p) && rows.some((r) => Math.abs(r.x0 - p.x0) <= 3 && Math.abs(r.fontSize - p.fontSize) <= 1.5)
          ))
      // 表内的变体名长得像章节号（NeurIPS 附录表 "A.1 Llama (Default; 32)"）：字号不比
      // 已收下的表格行大就不是标题
      const maxRowFs = rows.length > 0 ? Math.max(...rows.map((r) => r.fontSize)) : 0
      const headingStop = isSectionHeadingLine(l) && (rows.length === 0 || l.fontSize > maxRowFs + 0.7)
      // 表体各行同字号；比表体大 1.2pt 以上的行是表后的正文（中文论文的表格用五号字、
      // 正文小四字，正文行按"多词短行"判据能通过 isTableRow）
      const sizeStop = rows.length >= 2 && l.fontSize > maxRowFs + 1.2
      // 表后的编号小标题（"2.4.3 与后续章节的对应关系"：编号粗体、字号同正文）与表内的
      // 编号格（"2.4.1 实例化"：常规字重、同基线还有别的格子）同形：粗体编号且独占一行 → 标题
      const boldNumbered =
        rows.length >= 2 &&
        (l.bold || l.leadBold) &&
        /^\d{1,2}(?:\.\d{1,2}){1,3}\.?\s+\S/.test(l.text.trim()) &&
        baselinePeers(l, band) === 0 &&
        l.fontSize >= maxRowFs - 0.7
      // OCR 文本层里个别单元格的字框被撑大（扫描件的乱码表头 "堑笙生型茎!一" 报 10pt，表体
      // 5–6pt）：短行、下面紧跟着字号正常的表格行 → 是表内的乱码格，跳过不收，不当成表后的正文
      if (sizeStop && l.text.trim().length <= 30) {
        const k = below.indexOf(l)
        // 向下找第一条"正常字号"的行（横线、别的乱码大字都跳过），它得是表格行
        const next = below
          .slice(k + 1, k + 8)
          .find(
            (o) =>
              !consumed.has(o) &&
              o.yTop > l.yTop + 1 &&
              o.yTop - l.yTop <= Math.max(24, maxRowFs * 4) &&
              !isRuleLine(o) &&
              o.fontSize <= maxRowFs + 1.5
          )
        if (next && isTableRow(next) && !isTableCaptionStart(next.text.trim())) {
          junk.add(l)
          continue
        }
      }
      // 表头各格被并成了一条长行（"Number of pairs Number of rules Number of triples Number of
      // relationships"：格间距小，视觉行合并时接到了一起，按词数像正文）：其后紧跟着 ≥2 层
      // 多单元格的表格行 → 是表头
      if (
        rows.length === 0 &&
        !isRefEntry(l) &&
        !isSectionHeadingLine(l) &&
        !isFooterLike(l) &&
        !isTableCaptionStart(l.text.trim()) &&
        l.fontSize <= bodySize + 0.7 &&
        !/[.!?:;]["'”’)\]）]*$/.test(l.text.trim()) &&
        l.wordCount >= 6 &&
        !numericRow(l)
      ) {
        const k = below.indexOf(l)
        const n1 = below
          .slice(k + 1, k + 10)
          .filter((o) => !consumed.has(o) && o.yTop > l.yTop + 1 && o.yTop - l.yTop <= Math.max(l.fontSize, 6) * 4.6 && !isRuleLine(o))
        const levels = [...new Set(n1.map((o) => Math.round(o.yTop)))]
        const multi = levels.filter((y) => n1.filter((o) => Math.abs(o.yTop - y) <= 2).length >= 2).length
        // 或：表头的各个词正好对上下一层单元格的列起点（"Number of pairs | Number of rules | …"）
        let aligned = false
        if (multi < 2 && n1.length > 0 && l.chars) {
          const firstY = Math.min(...n1.map((o) => o.yTop))
          const cells = n1.filter((o) => o.yTop - firstY <= 2)
          const starts: number[] = []
          let sp = true
          for (const c of l.chars) {
            if (c.c === ' ') sp = true
            else {
              if (sp) starts.push(c.x)
              sp = false
            }
          }
          aligned =
            cells.length >= 2 && starts.filter((x) => cells.some((c) => Math.abs(c.x0 - x) <= 3.5)).length >= 2
        }
        if (multi >= 2 || aligned) {
          rows.push(l)
          prevY = l.yTop
          stopLine = null
          continue
        }
      }
      // 文字型表格（整表字号小于正文：LLM 应答表 "Q5: … / Response: …"、综述里的对比表）：
      // 每一格都是整段文字，按句子判据全像正文。已收下的表格行都是小字、本行与表体同字号、
      // 左边界不越过表体左缘、行距与表体一致 → 是表内的折行格子。文献条目/文献标题、表注
      // （Note/†/Source）另起，不在表内
      {
        const smallFs = rows.length > 0 ? Math.max(...rows.map((r) => r.fontSize)) : 0
        const tl = rows.length > 0 ? Math.min(...rows.map((r) => r.x0)) : 0
        if (
          rows.length >= 2 &&
          smallFs <= bodySize * 0.95 &&
          // 带引号/大括号的格子行主字号偏高 1pt 左右（‘‘Instruction’’: … {equip_info}）；
          // 但不能到正文字号：表后的正文（五号表 + 小四正文）比表体大 1.5pt
          l.fontSize >= smallFs - 0.6 &&
          l.fontSize <= smallFs * 1.25 + 0.3 &&
          l.fontSize <= bodySize * 0.98 &&
          l.x0 >= tl - 2 &&
          l.x1 <= band.x1 + 2 &&
          l.yTop - prevY <= smallFs * 2.2 &&
          // 文献条目/文献标题不在表内；单独成格的引用标记（"[7]"）是表里的 References 列
          (!isRefEntry(l) || /^\[\s*\d{1,3}\s*\]$/.test(l.text.trim())) &&
          !isSectionHeadingLine(l) &&
          !isTableCaptionStart(l.text.trim()) &&
          !isFigureCaptionStart(l.text) &&
          !/^(?:note|notes|source|n\.b\.|†|‡|\*|§|¶)/i.test(l.text.trim())
        ) {
          if (l.yTop + Math.max(l.fontSize, 6) - cap.yTop > 700) {
            stopWhy = '超出 700pt'
            break
          }
          rows.push(l)
          prevY = l.yTop
          stopLine = null
          continue
        }
      }
      // 表内的分组行（"Supervised: Those models with extra data are under supervised training."：
      // 独占一行、斜体/粗体、句子形态，可折行，上下都是表格行）不是表后的正文：
      // 其后（最多隔 3 行同组文字）紧跟着的仍是表格行就一并收下
      if (
        rows.length >= 2 &&
        (isProse(l) || !isTableRow(l)) &&
        !isRefEntry(l) &&
        l.x0 >= Math.min(...rows.map((r) => r.x0)) - 2 &&
        l.x1 <= band.x1 + 2 &&
        !/^(?:note|notes|source|n\.b\.|†|‡|\*|§)/i.test(l.text.trim()) &&
        !isTableCaptionStart(l.text.trim()) &&
        !isFigureCaptionStart(l.text) &&
        !isSectionHeadingLine(l) &&
        ((l.chars ?? []).filter((c) => c.c !== ' ' && c.italic).length >=
          Math.max(1, (l.chars ?? []).filter((c) => c.c !== ' ').length * 0.6) ||
          l.bold ||
          l.leadBold ||
          /:$/.test(l.text.trim()))
      ) {
        const grp = [l]
        let lastG = l
        let after: Line | undefined
        for (let g = 0; g < 4; g++) {
          const o = below
            .slice(below.indexOf(lastG) + 1, below.indexOf(lastG) + 8)
            .find((x) => !consumed.has(x) && x.yTop > lastG.yTop + 1 && !isRuleLine(x))
          if (!o || o.yTop - lastG.yTop > Math.max(16, l.fontSize * 2.4)) break
          if (isProse(o) || !isTableRow(o)) {
            if (isSectionHeadingLine(o) || isTableCaptionStart(o.text.trim()) || isFigureCaptionStart(o.text)) break
            grp.push(o)
            lastG = o
            continue
          }
          after = o
          break
        }
        if (after && (baselinePeers(after, band) > 0 || isTableRow(after))) {
          rows.push(...grp)
          prevY = lastG.yTop
          stopLine = null
          continue
        }
      }
      if (
        (isRefEntry(l) && !refsHeaderCell) ||
        isFooterLike(l) ||
        isProse(l) ||
        headingStop ||
        sizeStop ||
        boldNumbered
      ) {
        stopWhy = `像文献条目/页脚/正文/标题（${isRefEntry(l) && !refsHeaderCell ? 'ref ' : ''}${isFooterLike(l) ? 'footer ' : ''}${isProse(l) ? 'prose ' : ''}${headingStop ? 'heading' : ''}${sizeStop ? ' size' : ''}${boldNumbered ? ' bold-numbered' : ''}）`
        break
      }
      // 下一个表注（同页连续排版的 TABLE N / 表N）→ 当前表结束
      if (isTableCaptionStart(l.text.trim())) {
        stopWhy = '遇到下一个表注'
        break
      }
      // 图注绝不可能是表格行（MDPI Table 3 后面紧跟 Figure 9，曾被吞进裁图）
      if (isFigureCaptionStart(l.text)) {
        stopWhy = '遇到图注'
        break
      }
      if (l.fontSize > bodySize * 1.5) {
        // OCR 文本层的表头常是乱码大字（"塑垫墅坐——————一"，19pt）：短行、且同一基线或
        // 表内已有别的单元格 → 是表格的一部分，跳过不收（裁图里本来就有）
        const ocrJunk =
          l.text.trim().length < 30 && l.text.trim().length > 0 && (rows.length > 0 || baselinePeers(l, band) > 0)
        if (!ocrJunk) {
          stopWhy = '字号过大'
          break
        }
        junk.add(l)
        continue
      }
      // OCR 文本层把表格横线识别成一串破折号（"一——————————————————"）：跳过
      if (/^[\s\-—–―_‐=·•.]+$/.test(l.text) || isRuleLine(l)) {
        junk.add(l)
        continue
      }
      if (!isTableRow(l)) {
        stopWhy = `不像表格行（${l.wordCount} 词，${l.text.length} 字符）`
        break
      }
      // 表体高度上限：单栏排版的综述长表/附录提示词表可占满一页（版心底 752）
      if (l.yTop + Math.max(l.fontSize, 6) - cap.yTop > 700) {
        stopWhy = '超出 700pt'
        break
      }
      rows.push(l)
      prevY = l.yTop
      stopLine = null
    }
    // 表尾混进来的文献条目：表格之后就是 "References" 标题（通宽表排到页宽，文献紧接着排），
    // 文献首条与表末行只隔一个稍大的空隙，OCR 文本层里又没有 [n] 标记。行距规整的表之后
    // 隔着 >1.5 倍行距的空隙出现的、带"占栏宽 ≥35% 的多词长行"的行层 → 从表体去掉。
    // 只在表后紧邻 References 标题时修剪，表中间的大间距（分组行、带分式的行）不动
    if (
      rows.length >= 3 &&
      stopLine &&
      /^(?:references?|bibliography|参考文献)$/i.test(stopLine.text.trim()) &&
      stopLine.yTop - Math.max(...rows.map((r) => r.yTop)) < bodySize * 4
    ) {
      const ys = [...new Set(rows.map((r) => r.yTop))].sort((a, b) => a - b)
      const fsMax = Math.max(...rows.map((r) => r.fontSize))
      const levelStarts: number[] = []
      let levelMax = Number.NEGATIVE_INFINITY
      for (const y of ys) {
        if (y - levelMax > fsMax * 0.8) levelStarts.push(y)
        levelMax = Math.max(levelMax, y)
      }
      const gaps: number[] = []
      for (let k = 1; k < levelStarts.length; k++) gaps.push(levelStarts[k] - levelStarts[k - 1])
      if (gaps.length >= 1) {
        const bandW = band.x1 - band.x0
        const levelOf = (r: Line): number => {
          let k = 0
          for (let i = 1; i < levelStarts.length; i++) if (r.yTop >= levelStarts[i] - 0.5) k = i
          return k
        }
        // 行层里有多格数字/短格（表体末行）→ 是表格行，绝不当成表后内容
        const strongLevel = (k: number): boolean => {
          const cells = rows.filter((r) => levelOf(r) === k)
          return (
            cells.length >= 3 &&
            cells.filter((c) => c.wordCount <= 3 || numericRow(c)).length >= cells.length * 0.6
          )
        }
        const weakAny = (k: number): boolean =>
          rows
            .filter((r) => levelOf(r) === k)
            .some((r) => r.x1 - r.x0 >= bandW * 0.35 && r.wordCount >= 6)
        // 截断点：它之前的行距规整，它之前隔着 >1.3 倍行距的空隙，且它之后各层都没有
        // 多格数字行、至少有一层是宽的多词长行。原先的判据只看空隙大小：表后文献的
        // 编号行离表末行只隔 2pt、离上一行却有 25pt，带空隙的那一层被算成了表末行，
        // 最后一行数据被一起剪掉（自动化学报 表8 的 "CH指数" 行）
        // gaps[j] 是行层 j+1 之前的空隙
        let cut = -1
        for (let m = 1; m < levelStarts.length; m++) {
          const before = gaps.slice(0, m - 1).sort((a, b) => a - b)
          const med = before.length > 0 ? before[Math.floor(before.length / 2)] : bodySize * 2.4
          const gap = gaps[m - 1]
          if (!(gap > med * 1.3 && gap < bodySize * 12)) continue
          let ok = false
          for (let q = m; q < levelStarts.length; q++) {
            if (strongLevel(q)) {
              ok = false
              break
            }
            if (weakAny(q)) ok = true
          }
          if (ok) {
            cut = m
            break
          }
        }
        if (cut > 0) {
          const tail = rows.filter((r) => levelOf(r) >= cut)
          for (const r of tail) {
            resumed.add(r)
            rows.splice(rows.indexOf(r), 1)
          }
          stopWhy = '表尾混入表后内容'
          stopLine = [...tail].sort((a, b) => a.yTop - b.yTop)[0]
        }
      }
    }
    // 表体末尾混进的表后正文：从第一个正文行层起全部放回行流
    if (rows.length >= 2) {
      const cutY = textResumeY(rows)
      if (cutY !== null) {
        for (let k = rows.length - 1; k >= 0; k--)
          if (rows[k].yTop >= cutY - 1) {
            resumed.add(rows[k])
            rows.splice(k, 1)
          }
        stopWhy = '表后是恢复排版的正文'
        stopLine = [...resumed].sort((a, b) => a.yTop - b.yTop)[0]
      }
    }
    // 收到的行整体必须是"表格形态"（三条满足其一：多列行占多数 / 六成以上是短单元格
    // 或数字行 / 整体小字）。isTableRow 的"≥3 词且 <70 字符"会把窄栏正文逐行收下——
    // 表后正文与表注的间距一旦小于首行间距阈值（3.6 字高），整段正文被吞进裁图
    let shapeWhy = ''
    if (rows.length >= 2) {
      // 行层：yTop 相差 ≤2pt 的单元格归为同一行（行 bbox 顶随字形抖 ±1pt，
      // 四舍五入会把同一行的首列与数据列劈成两层）
      const levelYs: number[] = []
      for (const y of [...new Set(rows.map((r) => r.yTop))].sort((a, b) => a - b)) {
        if (levelYs.length === 0 || y - levelYs[levelYs.length - 1] > 2) levelYs.push(y)
      }
      const levelOf = (r: Line): number => {
        let bestK = 0
        for (let k = 1; k < levelYs.length; k++) if (Math.abs(r.yTop - levelYs[k]) < Math.abs(r.yTop - levelYs[bestK])) bestK = k
        return bestK
      }
      const levels = levelYs.length
      // "多列行"：同一基线上 ≥3 个单元格，或 2 个短单元格。正文行里的行内公式/
      // 引用也会把一行拆成 2 条长片段，不算
      const multi = levelYs.filter((_, k) => {
        const cells = rows.filter((r) => levelOf(r) === k)
        return (
          cells.length >= 3 ||
          (cells.length === 2 && cells.every((c) => c.text.length < 40) && cells.reduce((n, c) => n + c.text.length, 0) < 80)
        )
      }).length
      const shortish = rows.filter((l) => l.wordCount <= 3 || numericRow(l)).length
      const smallFont = rows.every((l) => l.fontSize <= bodySize * 0.95)
      // ④ 折行单元格表（文字型三线表）：某个非首列的列起点上有 ≥2 行（整段文字折行
      //    排在一格里），且 ≥2 行是多单元格行
      const left0 = Math.min(...rows.map((r) => r.x0))
      const starts: number[] = []
      for (const x of [...new Set(rows.map((r) => Math.round(r.x0)))].sort((a, b) => a - b)) {
        if (starts.length === 0 || x - starts[starts.length - 1] > 3) starts.push(x)
      }
      const wrappedCols = starts.filter(
        (x) => x >= left0 + 6 && rows.filter((r) => Math.abs(r.x0 - x) <= 3).length >= 2
      ).length
      const wrappedShape = wrappedCols >= 1 && multi >= 2 && levels >= 3
      if (!(multi >= 2 && multi >= levels * 0.5) && shortish < rows.length * 0.6 && !smallFont && !wrappedShape) {
        shapeWhy = `；但不像表格（多列行 ${multi}/${levels}，短/数字行 ${shortish}，小字 ${smallFont}，折行列 ${wrappedCols}），不收`
        rows.length = 0
      } else shapeWhy = `（多列行 ${multi}/${levels}，短/数字行 ${shortish}，小字 ${smallFont}，折行列 ${wrappedCols}）`
    }
    const boundary = below.find((l) => !rows.includes(l) && !junk.has(l)) ?? null
    tdbg(
      cap,
      `向下收到 ${rows.length} 行` +
        (rows.length
          ? `（首行 y=${rows[0].yTop.toFixed(0)} "${rows[0].text.slice(0, 24)}"）`
          : '') +
        (stopWhy && stopLine
          ? `；停在 y=${stopLine.yTop.toFixed(0)} x=${stopLine.x0.toFixed(0)}..${stopLine.x1.toFixed(0)} "${stopLine.text.slice(0, 24)}"：${stopWhy}`
          : '') +
        shapeWhy
    )
    if ((globalThis as { __plTableRows?: boolean }).__plTableRows)
      for (const r of rows)
        console.log(`   row y=${r.yTop.toFixed(1)} x=${r.x0.toFixed(0)}..${r.x1.toFixed(0)} fs=${r.fontSize.toFixed(1)} ${r.text.slice(0, 30)}`)

    if (rows.length < 2) {
      // 表体未被 isTableRow 收下（多列短单元格/矢量表）：按"行间空隙"
      // 收集紧接表注的连续行，直到出现 >2.4 行高的空隙或章节标题。
      // 表体文本保留在 zoneText 覆盖层，视觉裁图完整，不会只剩表注 26pt。
      const bandRows: Line[] = []
      let prev = capEnd
      // 表体结束判据：表格行通常横跨大半栏宽；图表的刻度/图例标签很短。
      // 连续 3 条窄行出现即认为进入图区，y1 取最后一条"宽行"的底部。
      const bandW = band.x1 - band.x0
      let lastWide: Line | null = null
      let narrowRun = 0
      for (const l of below) {
        if (resumed.has(l)) break
        // 表体与下方正文之间（LaTeX 的 \intextsep、期刊排版的表后间距）
        // 至少空出大半行，而表内行距稳定。收够 3 行后用实测行距判定：
        // 行距 10–11pt 的密排表，固定的 2.4×字号（≈21pt）会把表后第一行正文
        // 也收进来
        let maxGap = bodySize * 2.4
        if (bandRows.length >= 3) {
          const ds: number[] = []
          for (let k = 1; k < bandRows.length; k++) {
            const d = bandRows[k].yTop - bandRows[k - 1].yTop
            if (d > 0) ds.push(d)
          }
          ds.sort((a, b) => a - b)
          const pitch = ds[Math.floor(ds.length / 2)]
          maxGap = Math.min(maxGap, pitch * 1.65 + 2)
        }
        if (l.yTop - prev.yTop > maxGap) break
        if (isRefEntry(l) || isFooterLike(l) || isSectionHeadingLine(l)) break
        // 下一张图注开始 → 表格结束（MDPI Table 3 后紧跟 Figure 9 图注）
        if (/^\s*(?:fig(?:ure)?\.?)\s*\d+/i.test(l.text.trim())) break
        // 下一张表的表注（表格目录里连续的条目、同页紧排的两张表）→ 本表结束
        if (isTableCaptionStart(l.text.trim())) break
        if (l.yTop - cap.yTop > 400) break
        bandRows.push(l)
        prev = l
        if (l.x1 - l.x0 > bandW * 0.35) {
          lastWide = l
          narrowRun = 0
        } else if (++narrowRun >= 3) break
      }
      const last = lastWide ?? bandRows[bandRows.length - 1]
      // 表体不在文本层（整页是扫描图、或表格是矢量图/文字已转曲：万方的中文期刊 PDF）：
      // 表题之下是一大片没有文字行的空白，直到下一段文字。空白 ≥2.2 行高即表体。
      // 表注排在页面底部时下方没有文字行，表格区延到版心底
      const afterRaw = below.find((l) => !bandRows.includes(l))
      const after = afterRaw && afterRaw.yTop <= docTextBottom + 2 ? afterRaw : undefined
      let y1 = last ? Math.min(last.yTop + Math.max(last.fontSize, 6) + 4, pageFloor) : capBottom
      if (after && after.yTop - y1 >= bodySize * 2.2 && after.yTop - capBottom >= bodySize * 3) {
        y1 = after.yTop - Math.max(4, Math.min(16, (after.yTop - y1) * 0.2))
        tdbg(cap, `表题下 ${bandRows.length} 行文字之后到 y=${after.yTop.toFixed(0)} 没有文字行：表体不在文本层，表格区延到 y=${y1.toFixed(0)}`)
      } else if (!after && y1 < docTextBottom - bodySize * 2.2 && capBottom < docTextBottom - bodySize * 3) {
        y1 = docTextBottom + 6
        tdbg(cap, `表题下只有 ${bandRows.length} 行文字、直到版心底 y=${y1.toFixed(0)} 没有文字行：表体不在文本层，表格区延到版心底`)
      }
      if (!last && !(y1 > capBottom + bodySize * 2)) {
        tdbg(cap, '表题下方没有紧贴的行，不算表')
        continue
      }
      if (y1 - capBottom < bodySize * 2) {
        tdbg(
          cap,
          `按行距只收到 y=${y1.toFixed(0)}（表题下只有 ${(y1 - capBottom).toFixed(0)}pt），不算表`
        )
        continue // 下方紧挨正文 → 不算表格
      }
      tdbg(cap, `按行距收成表格区 y=${(capBottom + 1).toFixed(0)}..${y1.toFixed(0)}，${bandRows.length} 行`)
      cap.tableZone = {
        x0: band.x0,
        x1: band.x1,
        y0: capBottom + 1,
        y1
      }
      cap.zoneText = collectZoneText(lines, cap.page, cap.tableZone)
      continue
    }
    const all = [cap, ...rows]
    const bodyTop = rows.length > 0 ? Math.min(...rows.map((l) => l.yTop)) : cap.yTop + Math.max(cap.fontSize, 6) + 1
    // 下界：表体末行之下留 4pt；表后紧贴着一行文字时至少让出 7pt——阅读器按"块顶在
    // 表格区 ±6pt 内"隐藏表格区里的文字块，区底贴到下一行会把表后的段落一起隐藏
    //（中文论文表后间距只有十几pt）。但不切进末行
    const bodyBottom = Math.max(...all.map((l) => l.yTop + Math.max(l.fontSize, 6)))
    cap.tableZone = {
      x0: Math.min(band.x0, Math.min(...all.map((l) => l.x0)) - 2),
      x1: band.x1,
      y0: bodyTop - 2,
      y1: Math.min(
        pageFloor,
        Math.max(bodyBottom, boundary ? Math.min(bodyBottom + 4, boundary.yTop - 7) : bodyBottom + 4)
      )
    }
    cap.zoneText = collectZoneText(lines, cap.page, cap.tableZone)
    for (const r of rows) consumed.add(r)
    capRows.set(cap, rows)
    tdbg(cap, `按行判据收成表格区 y=${cap.tableZone.y0.toFixed(0)}..${cap.tableZone.y1.toFixed(0)}`)
  }

  /** 表注下方的行被"表注在上方"的默认假设收成表体、从行流里删除了；版式投票
   *  改判"表体在上方"或区域被清除时，这些行是正文，必须放回 */
  const releaseBelow = (cap: Line): void => {
    for (const r of capRows.get(cap) ?? []) consumed.delete(r)
    capRows.delete(cap)
  }

  // 表注在表体下方的版式：按文档级投票结果应用"向上找表体"的候选
  if (captionBelowDoc) {
    for (const cap of lines) {
      if (cap.skip || cap.tableAlgo || cap.rotTable) continue
      if (!isTableCaptionStart(cap.text.trim())) continue
      const a = aboveCands.get(cap)
      if (a && tableAbove(cap, a)) {
        cap.tableZone = a.rect
        cap.zoneText = collectZoneText(lines, cap.page, a.rect)
        cap.tableCapBelow = true
        releaseBelow(cap)
        tdbg(cap, `表注在下方：向上收成表格区 y=${a.rect.y0.toFixed(0)}..${a.rect.y1.toFixed(0)}，${a.rows.length} 行`)
      } else if (cap.tableZone) {
        // 表注在下方时，表注之下紧贴的"表体"只可能是下一张表或正文：
        // 按"表注在上方"收出来的区域是错的（表体在上一页，或没认出来）
        tdbg(cap, '表注在下方：本页上方没有表体（跨页表），清除按表注在上方收出的区域')
        cap.tableZone = undefined
        cap.zoneText = undefined
        releaseBelow(cap)
      }
    }
  } else {
    // 表注在上方为主，但个别表注上方才是表体（版式混排）：只对"下方不像表"
    // 的表注补用向上找到的表体
    for (const [cap, a] of aboveCands) {
      if (cap.skip || cap.tableAlgo || belowIsTable(cap) || !tableAbove(cap, a) || a.underCap) continue
      if (cap.tableZone) {
        cap.tableZone = undefined
        cap.zoneText = undefined
      }
      cap.tableZone = a.rect
      cap.zoneText = collectZoneText(lines, cap.page, a.rect)
      cap.tableCapBelow = true
      releaseBelow(cap)
      tdbg(cap, `表注在下方（混排）：向上收成表格区 y=${a.rect.y0.toFixed(0)}..${a.rect.y1.toFixed(0)}，${a.rows.length} 行`)
    }
  }

  // 表注在下方的大表里并排/叠放的多块子表（CVPR：(a)(b) 左右并排、(c)(d) 再一行，各带居中的
  // 子题名，主表注在最下）：每块子表连同自己的子题名是一张表（子题名就是它的表注），
  // 主表注只是文字。不切的话四块子表连子题名一起裁进一张图，子题名文字也没了
  for (const cap of lines) {
    if (cap.skip || cap.rotTable || !cap.tableCapBelow || !cap.tableZone) continue
    const a = aboveCands.get(cap)
    if (!a) continue
    const subs = a.rows.filter(
      (r) =>
        /^\([a-z]\)\s+\S/.test(r.text.trim()) &&
        r.text.trim().length < 100 &&
        !isProse(r) &&
        r.x0 > a.rect.x0 + 10
    )
    if (subs.length < 2) continue
    const mid = (a.rect.x0 + a.rect.x1) / 2
    const cx = (r: Line): number => (r.x0 + r.x1) / 2
    const twoCols = subs.some((s) => cx(s) < mid - 20) && subs.some((s) => cx(s) > mid + 20)
    const side = (r: Line): number => (cx(r) < mid ? 0 : 1)
    const parts: Array<{ s: Line; rect: { x0: number; x1: number; y0: number; y1: number } }> = []
    for (const s of subs) {
      const k = twoCols ? side(s) : 0
      const prevSub = subs
        .filter((o) => o !== s && side(o) === k && o.yTop < s.yTop - 1)
        .sort((p, q) => q.yTop - p.yTop)[0]
      const y0 = prevSub ? prevSub.yTop + Math.max(prevSub.fontSize, 6) : a.rect.y0
      const rs = a.rows.filter(
        (r) =>
          r !== s &&
          !subs.includes(r) &&
          (!twoCols || side(r) === k) &&
          r.yTop >= y0 - 1 &&
          r.yTop < s.yTop - 1
      )
      if (rs.length < 2) {
        parts.length = 0
        break
      }
      parts.push({
        s,
        rect: {
          x0: twoCols && k === 1 ? mid - 8 : a.rect.x0,
          x1: twoCols && k === 0 ? mid + 8 : a.rect.x1,
          y0: Math.min(...rs.map((r) => r.yTop)) - 3,
          y1: s.yTop - 1
        }
      })
    }
    if (parts.length < 2) continue
    for (const { s, rect } of parts) {
      s.tableZone = rect
      s.zoneText = collectZoneText(lines, s.page, rect)
      s.tableCapBelow = true
      tdbg(s, `子表：收成表格区 y=${rect.y0.toFixed(0)}..${rect.y1.toFixed(0)}`)
    }
    cap.tableZone = undefined
    cap.zoneText = undefined
    cap.tableCapBelow = false
    releaseBelow(cap)
    tdbg(cap, '主表注下是并排的子表：主表注只留文字')
  }

  // 表题的折行续行/附注标记为该表注的续行：linesToBlocks 建表块时并入表题
  // （否则续行成为表上方的孤立段落：CVPR "Table 2: … accu-" / "racy on MVTec-AD…"）
  for (const cap of lines) {
    if (cap.skip || cap.rotTable || !cap.tableZone || !isTableCaptionStart(cap.text.trim())) continue
    for (const r of capRunOf(cap, colOf(cap)).slice(1)) r.capCont = cap
  }
  for (const l of lines) if (l.capCont && !l.capCont.tableZone) l.capCont = undefined

  // 表格与下方图共处一区时（MDPI p13 Table3 + Figure9），把表格下界收到
  // 最后一条"贴栏边"的表格行：图表刻度/图例从 x≈131 开始，不贴栏左缘。
  for (const cap of lines) {
    if (!cap.tableZone || cap.rotTable) continue
    const z = cap.tableZone
    if (z.y1 - z.y0 < 180) continue
    const figCap = lines.find(
      (l) =>
        l.page === cap.page &&
        l.yTop > z.y0 &&
        l.yTop < z.y1 + 460 &&
        /^\s*(?:fig(?:ure)?\.?)\s*\d+/i.test(l.text.trim())
    )
    if (!figCap) continue
    const rows = lines.filter(
      (l) =>
        l.page === cap.page &&
        l !== cap &&
        l.yTop > cap.yTop + 2 &&
        l.yTop < figCap.yTop - 2 &&
        l.x1 > z.x0 &&
        l.x0 < z.x1 &&
        (l.x0 <= z.x0 + 40 || l.x1 >= z.x1 - 40)
    )
    const last = rows.sort((a, b) => b.yTop - a.yTop)[0]
    if (last) z.y1 = Math.min(z.y1, last.yTop + Math.max(last.fontSize, 6) + 30)
  }

  // 过短的表格 zone（caption-only）不生成空裁图：保留图注为普通段落，
  // 表体文字按正文块渲染，避免 12-26pt 的空框
  for (const l of lines) {
    if (l.capCont && !l.capCont.tableZone) l.capCont = undefined
    if (l.tableZone && l.tableZone.y1 - l.tableZone.y0 < 32) {
      l.tableZone = undefined
      l.tableAlgo = false
      l.zoneText = undefined
      for (const c of lines) if (c.capCont === l) c.capCont = undefined
    }
  }

  // 重叠表格区校正：同一页两个表注的 zone 互相覆盖时（双栏页按阅读序
  // 会把邻栏表格行收进同一 zone），上方的表格截到下方 zone 起点；
  // 完全包含的小 zone 直接清除，避免两张裁图内容重复。
  const zones = lines
    .filter((l) => l.tableZone && !l.tableAlgo)
    .sort((a, b) => a.page - b.page || a.tableZone!.y0 - b.tableZone!.y0)
  for (let i = 0; i < zones.length; i++) {
    for (let j = i + 1; j < zones.length; j++) {
      const a = zones[i]
      const b = zones[j]
      if (a.page !== b.page) break
      const za = a.tableZone!
      const zb = b.tableZone!
      const iy = Math.min(za.y1, zb.y1) - Math.max(za.y0, zb.y0)
      const ix = Math.min(za.x1, zb.x1) - Math.max(za.x0, zb.x0)
      if (iy <= 0 || ix <= 0) continue
      const minArea = Math.min((za.x1 - za.x0) * (za.y1 - za.y0), (zb.x1 - zb.x0) * (zb.y1 - zb.y0))
      if (minArea <= 0 || (iy * ix) / minArea < 0.3) continue
      // 下方的表永远保留（每个 zone 来自各自的表注）；上方表截到下方表注顶部。
      // 之前"完全包含就删除下方 zone"会把 ICLR p8 Table 5 整张裁图丢掉。
      if (zb.y0 > za.y0 + 10) za.y1 = Math.max(za.y0 + 20, zb.y0 - 2)
    }
  }

  // 跨页续表：表格区顶到本页版心底，下一页版心顶部（第一条正文/标题之前）的行与该表的
  // 列起点对齐（综述长表排满整页后余下几行，续页顶部没有表注）。
  // Scholaread 把续页部分算作单独的表格区
  {
    const byPage = new Map<number, Line[]>()
    const freeByPage = new Map<number, Line[]>()
    // 已有表格区里的行（表注自己收下的表体）不算续页候选
    const zoneLinesAll = lines.filter((l) => l.tableZone && !l.tableAlgo)
    for (const l of lines) {
      if (l.skip || l.image) continue
      const push = (map: Map<number, Line[]>) => {
        const arr = map.get(l.page)
        if (arr) arr.push(l)
        else map.set(l.page, [l])
      }
      push(byPage)
      if (l.tableZone || consumed.has(l)) continue
      const z = zoneLinesAll.find(
        (c) => c.page === l.page && l.yTop >= c.tableZone!.y0 - 1 && l.yTop <= c.tableZone!.y1 + 1 && l.x1 > c.tableZone!.x0 && l.x0 < c.tableZone!.x1
      )
      if (!z) push(freeByPage)
    }
    for (const arr of byPage.values()) arr.sort((a, b) => a.yTop - b.yTop)
    for (const arr of freeByPage.values()) arr.sort((a, b) => a.yTop - b.yTop)
    const carriers: Line[] = []
    for (const cap of lines) {
      const z = cap.tableZone
      if (!z || cap.tableAlgo || cap.skip || cap.rotTable) continue
      const pl = byPage.get(cap.page)
      if (!pl) continue
      // 本页版心底（最靠下一条正文行的行顶）
      const pageBottom = Math.max(...pl.filter((l) => l.yTop < 760).map((l) => l.yTop))
      if (z.y1 < pageBottom - 8) continue
      const zoneLines = pl.filter((l) => l.yTop >= z.y0 - 1 && l.yTop <= z.y1 + 1 && l.x1 > z.x0 && l.x0 < z.x1)
      if (zoneLines.length < 3) continue
      const tableLeft = Math.min(...zoneLines.map((l) => l.x0))
      const starts: number[] = []
      for (const x of zoneLines.map((l) => l.x0).sort((a, b) => a - b)) {
        if (starts.length === 0 || x - starts[starts.length - 1] > 4) starts.push(x)
      }
      // 行距：不同基线层之间的间距（中位数）
      const levelYs: number[] = []
      for (const y of zoneLines.map((l) => l.yTop).sort((a, b) => a - b)) {
        if (levelYs.length === 0 || y - levelYs[levelYs.length - 1] > 2) levelYs.push(y)
      }
      const ds: number[] = []
      for (let k = 1; k < levelYs.length; k++) ds.push(levelYs[k] - levelYs[k - 1])
      ds.sort((a, b) => a - b)
      const pitch = ds.length ? ds[Math.floor(ds.length / 2)] : bodySize * 1.3
      const nl = freeByPage.get(cap.page + 1)
      if (!nl) continue
      const rows2: Line[] = []
      let prevY = Number.NEGATIVE_INFINITY
      for (const l of nl) {
        if (consumed.has(l)) break
        if (l.yTop < 40 || l.x1 <= z.x0 - 8 || l.x0 >= z.x1 + 8) {
          if (rows2.length > 0) break
          continue
        }
        if (isRefEntry(l) || isFooterLike(l) || isFigureCaptionStart(l.text) || isTableCaptionStart(l.text)) break
        const matchX = starts.some((s) => Math.abs(s - l.x0) <= 4)
        const matchInner = starts.some((s) => s >= tableLeft + 6 && Math.abs(s - l.x0) <= 4)
        // 章节标题（除非是表内非首列的短单元格）与成句的长行（除非对齐在折行列上）都说明
        // 上一页的表已经结束，下一页顶部是正文
        if (isSectionHeadingLine(l) && !matchInner) break
        if (isProse(l) && !matchInner) break
        const peer = rows2.some((r) => Math.abs(r.yTop - l.yTop) <= 2 && (r.x1 <= l.x0 + 1 || r.x0 >= l.x1 - 1))
        if (!(matchX || peer)) break
        if (rows2.length > 0 && l.yTop - prevY > pitch * 1.9 + 3) break
        rows2.push(l)
        prevY = l.yTop
      }
      if (rows2.length < 3) continue
      // 必须是表格形态：≥2 个多单元格行，或六成是短/数据行，或（上一页的表有折行文字格时）
      // ≥2 行对齐在该表出现过多行的折行列上。通宽表的非首列落在右半页，右栏正文恰好对得上，
      // 单看"非首列"会把续页顶部的正文当成表
      const lv2: number[] = []
      for (const y of rows2.map((l) => l.yTop).sort((a, b) => a - b)) {
        if (lv2.length === 0 || y - lv2[lv2.length - 1] > 2) lv2.push(y)
      }
      const multi = lv2.filter((y) => rows2.filter((l) => Math.abs(l.yTop - y) <= 2).length >= 2).length
      const shortish = rows2.filter((l) => l.wordCount <= 3 || numericRow(l) || tokenRow(l)).length
      const prevWrapped = zoneLines.filter((l) => isProse(l)).length >= 2
      const wrappedCols = starts.filter(
        (s) => s >= tableLeft + 6 && zoneLines.filter((l) => Math.abs(l.x0 - s) <= 3).length >= 2
      )
      const innerMatched = prevWrapped ? rows2.filter((l) => wrappedCols.some((s) => Math.abs(s - l.x0) <= 4)).length : 0
      if (multi < 2 && shortish < rows2.length * 0.6 && innerMatched < 2) continue
      const last2 = rows2[rows2.length - 1]
      const rect = {
        x0: z.x0,
        x1: z.x1,
        y0: rows2[0].yTop - 3,
        y1: Math.min(last2.yTop + Math.max(last2.fontSize, 6) + 4, pageFloor)
      }
      if (rect.y1 - rect.y0 < 30) continue
      const carrier = rows2[0]
      carrier.tableZone = rect
      carrier.tableContOf = cap
      carrier.zoneText = collectZoneText(lines, carrier.page, rect)
      for (const r of rows2.slice(1)) consumed.add(r)
      carriers.push(carrier)
      tdbg(cap, `续表：下一页顶部 ${rows2.length} 行收成表格区 y=${rect.y0.toFixed(0)}..${rect.y1.toFixed(0)}`)
    }
    // 载体行自己不能被别的续表收走
    for (const c of carriers) consumed.delete(c)
  }

  // 表格区的横向范围收到表体文字的实际范围（两侧各留 6pt）。栏带按页面中线切分，左栏表格
  // 的区右缘离右栏文字的起点不到 12pt——阅读器按"块左边在表格区 ±12pt 内"隐藏区内的
  // 文字块，邻栏的段落/标题会被一起隐藏。表体不到带宽一半的不收（表体可能不在文本层）
  for (const cap of lines) {
    const z = cap.tableZone
    if (!z || cap.tableAlgo || cap.rotTable) continue
    const inside = lines.filter(
      (l) =>
        !l.skip &&
        l.page === cap.page &&
        l.yTop >= z.y0 - 1 &&
        l.yTop <= z.y1 + 1 &&
        l.x0 >= z.x0 - 1 &&
        l.x1 <= z.x1 + 1
    )
    if (inside.length < 2) continue
    const x0 = Math.min(...inside.map((l) => l.x0))
    const x1 = Math.max(...inside.map((l) => l.x1))
    if (x1 - x0 < (z.x1 - z.x0) * 0.5) continue
    const nx0 = Math.max(z.x0, x0 - 6)
    const nx1 = Math.min(z.x1, x1 + 6)
    if (nx0 === z.x0 && nx1 === z.x1) continue
    z.x0 = nx0
    z.x1 = nx1
    cap.zoneText = collectZoneText(lines, cap.page, z)
  }

  // 表格区内的所有文字行都由裁图呈现（可选中文字用 zoneText 覆盖层），不再进入行流：
  // "按行距"收成的区、跳过的乱码表头、没被 isTableRow 收下的折行单元格都留在行流里过，
  // 随后落成短段落并被并进邻栏正文。表注本身及其续行（capCont）不在区内，不受影响
  {
    const zs = lines.filter((l) => l.tableZone && !l.tableAlgo).map((l) => ({ page: l.page, z: l.tableZone! }))
    if (zs.length > 0) {
      for (const l of lines) {
        if (l.skip || l.tableZone || consumed.has(l) || l.image) continue
        const inside = zs.some(
          ({ page, z }) =>
            l.page === page &&
            (l.x0 + l.x1) / 2 >= z.x0 - 1 &&
            (l.x0 + l.x1) / 2 <= z.x1 + 1 &&
            l.yTop >= z.y0 - 1 &&
            l.yTop <= z.y1 + 1
        )
        if (!inside) continue
        // 表题的折行续行/附注（capCont 指向有效表注）要并进表题
        if (l.capCont && l.capCont.tableZone) continue
        consumed.add(l)
      }
    }
  }
  if (consumed.size > 0) {
    if ((globalThis as { __plDbg?: boolean }).__plDbg)
      for (const l of consumed) if (l.page === 4 && l.yTop > 330) console.log('[tbl-eat]', JSON.stringify(l.text.slice(0, 22)), 'y=' + l.yTop.toFixed(0))
    for (let k = lines.length - 1; k >= 0; k--) if (consumed.has(lines[k])) lines.splice(k, 1)
  }
}

/* ── 算法框原子化（对标 Scholaread no-reflow-code-i）：
 *    "Algorithm N" 表题 + 伪代码体（编号步骤/Input/Output/数学行）整体
 *    裁图渲染。伪代码的缩进层级与符号排版无法文本重建，线性化只会得到
 *    乱序残句；原子块是唯一保真解 ── */

const ALGO_CAPTION_RE = /^\s*algorithm\s*(?:\d{1,3}|[IVXLC]{1,6})\s*[:.·\-—–]?\s*/i

function isAlgoBodyLine(l: Line): boolean {
  const t = l.text.trim()
  if (!t || t.length > 95) return false
  // 长句是正文（"The reward function in the environment can then be
  // calculated as" 曾被当作伪代码行 → 算法框裁图吞掉后文与下一个公式）
  if (l.wordCount > 12) return false
  if (ALGO_CAPTION_RE.test(t)) return false // 下一个算法框
  if (isCaptionText(t)) return false // 图/表注
  if (/^\s*\d{1,2}\s*[:.)\-]/.test(t)) return true // 编号步骤 "1:" "2)"
  if (
    /^(input|output|requires?|ensures?|given|initialize[ds]?|procedure|return|repeat|while|until|end)\b/i.test(
      t
    ) &&
    t.length < 70
  )
    return true
  if (/[=←→⊕∘∇]/.test(t)) return true
  // 希腊字母行需同时是短行/数学占比高，纯正文里的 "π" 提及不算
  if (/[\u0370-\u03FF]/.test(t) && (l.charMathRatio >= 0.06 || t.length < 40)) return true
  if (l.charMathRatio >= 0.1) return true
  // 伪代码短行（"Sample the pseudo-label"）。不能再放宽到"任意 60 字符行"——
  // 算法框后的正文 "The reward function in the environment can then…"
  // 会被吞进裁图
  return t.length < 50 && l.wordCount <= 10
}

export function detectAlgorithms(lines: Line[], bodySize: number): void {
  // 栏界按页面真实文本范围计算（见 detectTableZones 同名逻辑）
  const pageSpan = new Map<number, { minX: number; maxX: number; mid: number }>()
  for (const l of lines) {
    // 只统计正文带（排除页眉/页脚/页码，它们的极限 x 会把栏界算偏）
    if (l.yTop < 50 || l.yTop > 750) continue
    const cur = pageSpan.get(l.page)
    if (!cur) pageSpan.set(l.page, { minX: l.x0, maxX: l.x1, mid: 0 })
    else {
      cur.minX = Math.min(cur.minX, l.x0)
      cur.maxX = Math.max(cur.maxX, l.x1)
    }
  }
  for (const v of pageSpan.values()) v.mid = (v.minX + v.maxX) / 2
  // 判断页面是否实际单栏：右栏（x0≥mid）的行少于 3 → 表注/算法标题即使
  // 只占左半行，裁图也应取整页正文带宽度（MDPI 算法框曾只裁到 x=293）
  const singleCol = new Set<number>()
  for (const [pg, span] of pageSpan) {
    let right = 0
    for (const l of lines) {
      if (l.page !== pg || l.yTop < 50 || l.yTop > 750) continue
      // 只把宽正文行当右栏证据：图内标签/公式编号会误判页面为双栏
      if (
        l.x0 >= span.mid + 4 &&
        l.x1 - l.x0 > (span.maxX - span.minX) * 0.3 &&
        l.wordCount >= 6
      )
        right++
    }
    if (right < 3) singleCol.add(pg)
  }
  const colOf = (l: Line): { x0: number; x1: number } => {
    const span = pageSpan.get(l.page) ?? { minX: 20, maxX: 592, mid: 306 }
    if (singleCol.has(l.page)) return { x0: span.minX - 4, x1: span.maxX + 4 }
    if (l.x0 >= span.mid) return { x0: span.mid + 4, x1: span.maxX + 4 }
    if (l.x1 <= span.mid) return { x0: span.minX - 4, x1: span.mid - 4 }
    return { x0: span.minX - 4, x1: span.maxX + 4 }
  }
  /** 几何候选（同表格：不能按阅读序，算法体常被 orderLines 归到别的栏桶） */
  const candidatesBelow = (cap: Line, band: { x0: number; x1: number }): Line[] =>
    lines
      .filter(
        (l) =>
          l !== cap &&
          !l.skip &&
          l.page === cap.page &&
          l.yTop > cap.yTop + 1 &&
          l.yTop < cap.yTop + 480 &&
          l.x0 >= band.x0 - 8 &&
          l.x1 <= band.x1 + 8
      )
      .sort((a, b) => a.yTop - b.yTop)
  const consumed = new Set<Line>()

  for (const cap of [...lines]) {
    if (cap.skip || cap.eqCollect) continue
    if (!ALGO_CAPTION_RE.test(cap.text.trim())) continue
    if (cap.text.trim().length > 100) continue
    // 行内散文提及 "Algorithm 1 shows that…"：编号后紧跟小写词即拒绝。题名以小写标识符
    // 起头的（"Algorithm 2: singleMatchRewriter(M, sub, GP, ur)"）编号后面有分隔符，仍是题名
    const afterNum = cap.text.trim().replace(ALGO_CAPTION_RE, '').trim().replace(/^[.:：，,、\-—–]\s*/, '')
    const sepAfterNum = /^\s*algorithm\s*(?:\d{1,3}|[IVXLC]{1,6})\s*[:.·\-—–]/i.test(cap.text.trim())
    if (/^[a-z]/.test(afterNum) && !sepAfterNum) continue

    const band = colOf(cap)
    const below = candidatesBelow(cap, band)
    const rows: Line[] = []
    const gaps: number[] = []
    let prevY = cap.yTop
    for (const l of below) {
      if (consumed.has(l)) continue
      if (l.yTop - prevY > bodySize * 3) break // 框级空隙
      // 行距突变 → 伪代码框结束（框后正文的首行间距更大）
      if (rows.length >= 3) {
        const sorted = [...gaps].sort((a, b) => a - b)
        const med = sorted[Math.floor(sorted.length / 2)] || 0
        if (med > 0 && l.yTop - prevY > med * 1.45 + 1) break
      }
      if (isSectionHeadingLine(l)) break
      if (/^(volume|vol\.?)\s+\d+/i.test(l.text.trim()) || /^\d{1,4}$/.test(l.text.trim())) break
      if (!isAlgoBodyLine(l)) break
      if (l.yTop + Math.max(l.fontSize, 8) - cap.yTop > 300) break
      gaps.push(l.yTop - prevY)
      rows.push(l)
      prevY = l.yTop
    }
    const boundary = below.find((l) => !rows.includes(l)) ?? null

    // IEEE 风格：表注 "TABLE N" 紧贴算法标题上方 → 一并纳入裁图区
    const prevLine = lines
      .filter(
        (l) =>
          l !== cap &&
          !l.skip &&
          l.page === cap.page &&
          l.yTop < cap.yTop &&
          cap.yTop - l.yTop < bodySize * 2 &&
          !(l.x1 < cap.x0 - 60 || l.x0 > cap.x1 + 60)
      )
      .sort((a, b) => b.yTop - a.yTop)[0]
    const prevTbl = !!(
      prevLine &&
      !prevLine.tableZone &&
      isTableCaptionStart(prevLine.text.trim()) &&
      cap.yTop - (prevLine.yTop + Math.max(prevLine.fontSize, 6)) < bodySize * 1.5
    )

    if (rows.length < 2) {
      // 伪代码体未被 isAlgoBodyLine 收下（MDPI 的 Input:/For/End for 混排）：
      // 同样按行间空隙收集连续行，裁完整算法框
      const bandRows: Line[] = []
      let prev = cap
      for (const l of below) {
        if (l.yTop - prev.yTop > bodySize * 3) break
        if (isSectionHeadingLine(l)) break
        if (l.yTop - cap.yTop > 360) break
        bandRows.push(l)
        prev = l
      }
      const last = bandRows[bandRows.length - 1]
      if (!last) continue
      cap.tableZone = {
        x0: prevTbl && prevLine ? Math.min(band.x0, prevLine.x0) - 2 : band.x0,
        x1: band.x1,
        y0: prevTbl && prevLine
          ? prevLine.yTop - 2
          : cap.yTop + Math.max(cap.fontSize, 6) + 1,
        y1: Math.min(last.yTop + Math.max(last.fontSize, 6) + 4, 752)
      }
      cap.tableAlgo = true
      cap.zoneText = collectZoneText(lines, cap.page, cap.tableZone)
      if (prevTbl && prevLine) consumed.add(prevLine)
      continue
    }

    const all: Line[] = prevTbl && prevLine ? [prevLine, cap, ...rows] : [cap, ...rows]
    const bodyTop = rows.length > 0 ? Math.min(...rows.map((l) => l.yTop)) : cap.yTop + Math.max(cap.fontSize, 6) + 1
    cap.tableZone = {
      x0: Math.min(band.x0, Math.min(...all.map((l) => l.x0)) - 2),
      x1: band.x1,
      y0: bodyTop - 2,
      y1: Math.min(
        boundary ? boundary.yTop - 2 : Number.POSITIVE_INFINITY,
        Math.max(...all.map((l) => l.yTop + Math.max(l.fontSize, 6))) + 4,
        752
      )
    }
    cap.tableAlgo = true
    cap.zoneText = collectZoneText(lines, cap.page, cap.tableZone)
    for (const r of rows) consumed.add(r)
    if (prevTbl && prevLine) consumed.add(prevLine)
  }

  // ── 无标题的代码清单 ──
  // ① 等宽字体的连续行（源代码、提示词模板、伪代码），字号比正文小；② 行首带连续行号的
  // 清单（SQL、Alloy："1 abstract sig Component {…"，字体未必等宽）。Scholaread 一律裁成
  // algorithm 区；留在正文里时行号会粘进句子（"9 p in this.ports [] 10 and p. connectors []…"）。
  // 等宽与否先看字体名，再看字形步进是否一致（有些名字里没有 mono/typewriter 字样）；
  // 夹着数学字体的行（"pow(x ∈Z, n ∈N) : Z INFIX"）步进不一致，只认字体名
  {
    const isMonoLine = (l: Line): boolean => {
      if (l.fontKind === 'mono') return true
      if (l.chars && l.chars.length >= 6) {
        const advs: number[] = []
        let letters = 0
        for (const c of l.chars) {
          if (!/[A-Za-z0-9]/.test(c.c)) continue
          advs.push(c.adv)
          if (/[A-Za-z]/.test(c.c)) letters++
        }
        // 数字本身多为等宽，至少要有 4 个字母
        if (advs.length >= 6 && letters >= 4) return Math.max(...advs) - Math.min(...advs) < 0.15
      }
      return false
    }
    const vis = (l: Line): number => l.text.replace(/\s/g, '').length
    const rowText = (row: Line[]): string =>
      [...row]
        .sort((a, b) => a.x0 - b.x0)
        .map((l) => l.text)
        .join(' ')
        .trim()
    const pages = new Map<number, Line[]>()
    let allChars = 0
    let monoChars = 0
    // 已经成了表格/算法区的行（载体行及其区内的行）不再参与
    const zones = lines.filter((l) => l.tableZone).map((l) => ({ page: l.page, z: l.tableZone! }))
    const inZone = (l: Line): boolean => {
      const cx = (l.x0 + l.x1) / 2
      const cy = l.yTop + Math.max(l.fontSize, 6) / 2
      return zones.some(
        ({ page, z }) => page === l.page && cx >= z.x0 - 2 && cx <= z.x1 + 2 && cy >= z.y0 - 2 && cy <= z.y1 + 2
      )
    }
    for (const l of lines) {
      if (l.skip || l.image || l.tableZone || l.rot || l.eqCollect || consumed.has(l) || inZone(l)) continue
      const n = vis(l)
      allChars += n
      if (isMonoLine(l)) monoChars += n
      if (!pages.has(l.page)) pages.set(l.page, [])
      pages.get(l.page)!.push(l)
    }
    // 整篇都是等宽字体（打字机稿）：没有"代码比正文小一号"这回事，不判
    if (allChars > 0 && monoChars / allChars <= 0.4) {
      const CODE_PUNCT = /[{};=\[\]<>#|]/
      /** 行号：行首单独的数字片段，或并进了行文本的 "12 " 前缀。脚注序号也是这样
       *  （"3 https://…"），但它抬高了基线；清单行号即使字号更小也与代码同基线 */
      const numAt = (row: Line[]): number => {
        const xs = [...row].sort((a, b) => a.x0 - b.x0)
        const first = xs[0]
        const t = rowText(row)
        if (/https?:\/\/|www\./i.test(t)) return Number.NaN
        const raised = (numChars: CharInfo[], textChar: CharInfo | undefined): boolean => {
          if (!numChars.length || !textChar) return false
          const nb = numChars.reduce((s, c) => s + c.base, 0) / numChars.length
          return nb < textChar.base - 1.2
        }
        if (xs.length > 1) {
          const m = /^(\d{1,4})$/.exec(first.text.trim())
          if (m) {
            const body = xs.slice(1).sort((a, b) => (b.x1 - b.x0) - (a.x1 - a.x0))[0]
            if (body && first.base !== undefined && body.base !== undefined && Math.abs(first.base - body.base) > 1.2)
              return Number.NaN
            return Number(m[1])
          }
        }
        const m2 = /^(\d{1,4})\s+\S/.exec(t)
        if (!m2) return Number.NaN
        if (first.chars && first.chars.length > 4)
          if (
            raised(
              first.chars.filter((c) => /^\d$/.test(c.c)).slice(0, 4),
              first.chars.find((c) => /[A-Za-z<(]/.test(c.c))
            )
          )
            return Number.NaN
        return Number(m2[1])
      }
      /** 去掉行号后还有 ≥3 列（列间隔 ≥1.6 字号）：带行号的表格，不是清单 */
      const tabular = (row: Line[], fs: number, num: number): boolean => {
        const xs = row.filter((l) => Number.isNaN(num) || !/^\d{1,4}$/.test(l.text.trim())).sort((a, b) => a.x0 - b.x0)
        let cells = 1
        for (let k = 1; k < xs.length; k++) if (xs[k].x0 - xs[k - 1].x1 >= fs * 1.6) cells++
        return cells >= 3
      }
      const dbgPg = (globalThis as { __plList?: number }).__plList
      for (const [pg, ls] of pages) {
        const span = pageSpan.get(pg)
        // 按栏各判各的：同基线上左栏代码、右栏正文互不影响
        const groups: Line[][] = !span || singleCol.has(pg)
          ? [ls]
          : [
              ls.filter((l) => l.x1 <= span.mid),
              ls.filter((l) => l.x0 >= span.mid),
              ls.filter((l) => l.x0 < span.mid && l.x1 > span.mid)
            ]
        for (const g of groups) {
          if (g.length < 3) continue
          g.sort((a, b) => a.yTop - b.yTop || a.x0 - b.x0)
          const rows: Line[][] = []
          for (const l of g) {
            const last = rows[rows.length - 1]
            if (last && Math.abs(l.yTop - last[0].yTop) <= 3) last.push(l)
            else rows.push([l])
          }
          const info = rows.map((row) => {
            const fs = Math.max(...row.map((l) => l.fontSize))
            const text = rowText(row)
            const num = numAt(row)
            return {
              row,
              y: row[0].yTop,
              fs,
              n: row.reduce((s, l) => s + vis(l), 0),
              num,
              mono: row.reduce((s, l) => s + (isMonoLine(l) ? vis(l) : 0), 0),
              named: row.reduce((s, l) => s + (l.fontKind === 'mono' ? vis(l) : 0), 0),
              cjk: (text.match(/[\u4e00-\u9fff\u3000-\u303f\uff00-\uffef]/g) ?? []).length,
              text,
              // 带行号的行（"1 WITH RECURSIVE edges …"）与章节标题同形，不算标题；
              // 邮箱/ORCID/收稿日期这些页脚行带 "@" "["，别当代码
              banned:
                (!Number.isNaN(num) ? false : isSectionHeadingLine(row[0])) ||
                /@|https?:\/\/|www\.|orcid|e-?mail\s*[:：]|corresponding author|doi\s*:\s*10/i.test(text) ||
                /^(?:\d{1,4}\s+)?(?:received|accepted|revised|published|available online)\b/i.test(text) ||
                /^(?:fig(?:ure)?\.?|tab[a-z]{0,3}|algorithm|listing)\s*[A-Z]?\d/i.test(text),
              // 参考文献条目："29 Qaid H A A M, Zhang B, Li D, et al. FD-LLM: …" 的条目号
              // 逐行递增，形态与带行号的清单一模一样——条目特征（作者表、et al.、年份、
              // In: Proceedings）不算行号
              ref:
                /^.{0,70}\bet al\b/i.test(text) ||
                /^\d{1,3}\s+[A-Z][A-Za-z.'’-]+(?:\s+[A-Z]{1,3}){1,5}[,.]/.test(text) ||
                /\b(?:19|20)\d{2}[,.:)]|\bdoi:|arXiv|proceedings|\bin:\s/i.test(text)
            }
          })
          // 本栏正文字号（按字符数取众数）：全篇统计值会被大量 9pt 的图注/代码拉偏
          const fsHist = new Map<number, number>()
          for (const r of info) {
            if (r.banned || r.n < 20) continue
            const k = Math.round(r.fs * 2) / 2
            fsHist.set(k, (fsHist.get(k) ?? 0) + r.n)
          }
          let bodyPg = 0
          for (const [k, n] of fsHist) if (n > (fsHist.get(bodyPg) ?? 0)) bodyPg = k
          const smaller = (fs: number): boolean => fs <= bodySize * 0.92 || (bodyPg > 0 && fs <= bodyPg * 0.95)
          // ② 连续行号：≥3 行、逐行递增（等间隔），字号比正文小；或者与正文同字号、
          // 过半的行带代码符号（伪代码 "18 𝐶𝑖,𝑐 ←refined core classes using cos(…) Eq. 5;"）
          const numbered = new Set<number>()
          for (let i = 0; i + 2 < info.length; i++) {
            const step = info[i + 1].num - info[i].num
            if (!(step >= 1 && step <= 10) || info[i + 2].num - info[i + 1].num !== step) continue
            const seq: number[] = []
            for (let j = i; j < info.length && info[j].num - (j > i ? info[j - 1].num : info[j].num - step) === step; j++) seq.push(j)
            const punctSeq = seq.filter((k) => CODE_PUNCT.test(info[k].text)).length
            const codeLike = punctSeq * 2 >= seq.length && seq.every((k) => info[k].fs <= info[i].fs + 0.3)
            const listingSize = (fs: number): boolean => smaller(fs) || codeLike
            if (
              seq.some((k) => info[k].banned || info[k].ref || !listingSize(info[k].fs)) ||
              seq.filter((k) => tabular(info[k].row, info[k].fs, info[k].num)).length * 2 >= seq.length
            ) {
              i = Math.max(i, seq[seq.length - 1])
              continue
            }
            let j = seq[seq.length - 1] + 1
            for (const k of seq) numbered.add(k)
            // 每隔几行才编号的清单：不带行号、同字号的后续行并入
            while (
              j < info.length &&
              !info[j].banned &&
              !info[j].ref &&
              listingSize(info[j].fs) &&
              info[j].y - info[j - 1].y <= info[j].fs * 2.2 &&
              Number.isNaN(info[j].num)
            ) {
              numbered.add(j)
              j++
            }
            i = j - 1
          }
          const close = (run: Line[][]): void => {
            if (run.length < 3) return
            const flat = run.flat()
            const chars = flat.reduce((n, l) => n + vis(l), 0)
            const punct = run.filter((r) => CODE_PUNCT.test(rowText(r))).length
            const maxFs = Math.max(...flat.map((l) => l.fontSize))
            const named = run.filter((r) => {
              const k = rows.indexOf(r)
              return k >= 0 && info[k].named >= info[k].n * 0.6
            }).length
            const hasNum = run.some((r) => numbered.has(rows.indexOf(r)))
            // 字体名就是等宽、带行号、或过半的行带代码符号且几乎全是西文才算代码
            // （等宽字体的小字脚注、网址行、宋体排的中文文献不算）。正文字号的等宽块要求更高
            const ok =
              chars >= 30 &&
              (hasNum ||
                named >= run.length * 0.6 ||
                (maxFs <= bodySize * 0.92
                  ? punct >= run.length * 0.5 && run.every((r) => info[rows.indexOf(r)].cjk <= info[rows.indexOf(r)].n * 0.1)
                  : punct >= run.length * 0.6))
            if (dbgPg === pg)
              console.log(
                `[list-dbg] p${pg} close rows=${run.length} chars=${chars} punct=${punct} named=${named} maxFs=${maxFs.toFixed(1)} ok=${ok} y=${run[0][0].yTop.toFixed(0)}-${run[run.length - 1][0].yTop.toFixed(0)}`
              )
            if (!ok) return
            const first = run[0][0]
            const lastRow = run[run.length - 1]
            const bottom = lastRow.reduce((a, l) => (l.fontSize > a.fontSize ? l : a), lastRow[0])
            const zone = {
              x0: Math.min(...flat.map((l) => l.x0)) - 3,
              x1: Math.max(...flat.map((l) => l.x1)) + 3,
              y0: first.yTop - 2,
              y1: Math.min(bottom.yTop + bottom.fontSize + 3, 752)
            }
            // 紧贴在一个只有题名的算法区下方（"Algorithm 2: Training of DSTAN." 的伪代码体
            // 没被上面的规则收下）：并进那个区，别另起一个没有题名的块
            const above = lines.find(
              (c) =>
                c.page === pg &&
                !!c.tableZone &&
                c.tableAlgo &&
                c.tableZone.y1 <= zone.y0 + 5 &&
                c.tableZone.y1 >= zone.y0 - 9 &&
                Math.min(c.tableZone.x1, zone.x1) - Math.max(c.tableZone.x0, zone.x0) > (zone.x1 - zone.x0) * 0.5
            )
            if (above) {
              const z = above.tableZone!
              above.tableZone = { x0: z.x0, x1: z.x1, y0: z.y0, y1: zone.y1 }
              above.zoneText = collectZoneText(lines, pg, above.tableZone)
              for (const l of flat) consumed.add(l)
              return
            }
            first.tableZone = zone
            first.tableAlgo = true
            first.zoneText = collectZoneText(lines, pg, zone)
            // 清单没有题名：载体行（代码首行）的文字不显示为题名
            first.capHidden = true
            for (const l of flat) if (l !== first) consumed.add(l)
          }
          let run: Line[][] = []
          let pending: Line[][] = []
          let prevY = Number.NaN
          info.forEach((r, idx) => {
            const isNumbered = numbered.has(idx)
            // 只凭字形步进判成等宽的行（字体名不是等宽）必须以西文为主：中文宋体类的
            // 西文字母本身是等宽的，整篇中文正文都会"等宽"
            const isCode =
              !r.banned &&
              r.n > 0 &&
              (isNumbered || (r.mono / r.n >= 0.6 && r.fs <= bodySize * 1.05 && (r.named / r.n >= 0.6 || r.cjk <= r.n * 0.3)))
            if (dbgPg === pg)
              console.log(
                `[list-dbg] p${pg} y=${r.y.toFixed(0)} fs=${r.fs.toFixed(1)} n=${r.n} mono=${r.mono} num=${r.num} code=${isCode ? 1 : 0} | ${r.text.slice(0, 60)}`
              )
            // 代码块里的空行占位（"..."）和超过 2.6 行的空隙（小字号时至少 22pt：6pt 代码
            // 的空行加段距就有 16pt）
            if (run.length > 0 && r.y - prevY > Math.max(r.fs * 2.6, 22)) {
              close(run)
              run = []
              pending = []
            }
            if (isCode) {
              run.push(...pending, r.row)
              pending = []
              prevY = r.y
            } else if (run.length > 0 && !r.banned && r.n <= 6) pending.push(r.row)
            else {
              close(run)
              run = []
              pending = []
            }
          })
          close(run)
        }
      }
    }
  }
  if (consumed.size > 0) {
    for (let k = lines.length - 1; k >= 0; k--) if (consumed.has(lines[k])) lines.splice(k, 1)
  }
}

/** 公式后的续接句（"where W denotes…"）不打段前空隙，视觉上延续前段 */
const CONT_SENT_RE = /^(where|here|and|but|so|thus|then|such|in which|其中|式中|其中，)\b|[a-z]/i
function markFormulaContinuation(blocks: ReflowBlock[]): void {
  for (let i = 2; i < blocks.length; i++) {
    const a = blocks[i - 2]
    const f = blocks[i - 1]
    const b = blocks[i]
    if (
      a.kind === 'paragraph' &&
      f.kind === 'formula' &&
      b.kind === 'paragraph' &&
      !b.role &&
      CONT_SENT_RE.test(b.text.trim()) &&
      b.page === a.page
    ) {
      b.role = 'para-cont'
    }
  }
}

/** 图内坐标轴标题（"Time(ms/signal)"、"Accuracy"）常被文本层单独提出，
 *  字号大、无句子结构；附近有图注时删除（裁图里已包含）。 */
function dropFigureAxisLabels(blocks: ReflowBlock[], bodySize: number): void {
  const caps = blocks.filter(
    (b) => b.role === 'caption' && b.top !== undefined && isFigureCaptionStart(b.text)
  )
  if (caps.length === 0) return
  for (let i = blocks.length - 1; i >= 0; i--) {
    const b = blocks[i]
    if (b.role || b.kind === 'formula' || b.kind === 'table' || b.kind === 'image') continue
    if (b.top === undefined) continue
    const t = b.text.trim()
    const nearCap = caps.some((c) => c.page === b.page && Math.abs((c.top ?? 0) - b.top!) < 420)
    if (!nearCap) continue
    const axis =
      t.length <= 40 &&
      (b.firstFontSize ?? 0) >= bodySize * 1.4 &&
      /^[A-Za-z][A-Za-z0-9 .\/_-]*(?:\([^)]*\))?$/.test(t)
    const nums = (t.match(/\d+(?:\.\d+)?/g) ?? []).length
    const digits = (t.match(/\d/g) ?? []).length
    // 图下方的数据条（"Accuracy(%) 82.07 88.80 … time(ms)"）：裁图已包含，
    // 文本层留着会插进段落中间把句子切断
    const numericRow = nums >= 6 && digits / Math.max(1, t.length) > 0.25
    // 离散的坐标轴刻度（"1.000"、"0.000"）或一整行 x 轴刻度
    // （"90 120 300 900 …"）单独成块：紧邻图注，纯数字
    const numericOnly =
      nums >= 1 && t.length <= 80 && /^[\d\s.,%+\-−–]+$/.test(t)
    // 图例数据行的首段（"Accuracy(%) 82.07"）：带单位、数值占比高，
    // 裁图里已有，文本层不能再送进正文/图注之间
    const unitRow = t.length <= 40 && nums >= 1 && /%|\((?:ms|db|hz|s)\)/i.test(t)
    if (!axis && !numericRow && !numericOnly && !unitRow) continue
    // 被数据条隔断的句子：前段无句末标点时与后段拼回。
    // 只拼"正文→小写续句"：图内数字块之间、以及数字块与图注之间
    // 不能拼接（否则 Figure 7 图注会被吸进图例数字块后丢掉）。
    const prev = blocks[i - 1]
    const next = blocks[i + 1]
    if (
      prev &&
      next &&
      prev.page === b.page &&
      next.page === b.page &&
      prev.kind === 'paragraph' &&
      next.kind === 'paragraph' &&
      !prev.role &&
      !next.role &&
      /[a-z]{3,}/.test(prev.text) &&
      /^[a-z(,]/.test(next.text.trim()) &&
      !/[.!?;:]$/.test(prev.text.trim())
    ) {
      prev.text = `${prev.text.trim()} ${next.text.trim()}`.replace(/\s+/g, ' ').trim()
      prev.html = `${prev.html ?? prev.text} ${next.html ?? next.text}`
      blocks.splice(i + 1, 1)
    }
    blocks.splice(i, 1)
  }
}

function markCaptions(blocks: ReflowBlock[]): void {
  let hits = 0
  for (const b of blocks) {
    const m = isCaptionText(b.text)
    if (m && b.kind === 'paragraph' && !b.role && b.text.length < 350) {
      b.role = 'caption'
      hits++
    } else if (m && (b.kind !== 'paragraph' || b.role)) {
    }
  }
  mergeBilingualCaptions(blocks)
}

const CJK_CAP_NUM_RE = /^\s*(图|表)\s*(\d{1,3})(?:[-‐–—]\d{1,3})?/
const LAT_CAP_NUM_RE = /^\s*(fig(?:ure)?[.．]?|f[il1]g[.．]|table[.．]?)\s*(\d{1,3})(?:[-‐–—]\d{1,3})?/i
/** 中文期刊的双语图注/表注（"图1 多源域到单目标域的域泛化" 下一行 "Fig.1 Domain
 *  generalization…"）是一段题名的中英两行，并成一块。表注在表格块上时（表格块自带
 *  英文表题），把上方单独成段的中文表题并进表格块的题名。条件：同页、上下紧邻、同号、
 *  横向同轴（居中轴或左边界一致）、两块都只有题名（没有别的角色） */
function mergeBilingualCaptions(blocks: ReflowBlock[]): void {
  for (let i = 0; i + 1 < blocks.length; i++) {
    const a = blocks[i]
    const b = blocks[i + 1]
    if (a.kind !== 'paragraph' || (b.kind !== 'paragraph' && b.kind !== 'table')) continue
    const ma = CJK_CAP_NUM_RE.exec(a.text)
    const mb = LAT_CAP_NUM_RE.exec(b.text)
    if (!ma || !mb || !isCaptionText(a.text) || !isCaptionText(b.text)) continue
    if (a.role && a.role !== 'caption') continue
    if (b.kind === 'paragraph' && b.role && b.role !== 'caption') continue
    if (a.page !== b.page || a.top === undefined || b.top === undefined) continue
    const aIsFig = ma[1] === '图'
    const bIsFig = /^f[il1]g/i.test(mb[1])
    if (aIsFig !== bIsFig || Number(ma[2]) !== Number(mb[2])) continue
    // b 是不是 a 的下一行：a 的底到 b 的顶 ≤1.6 个题名字高
    const fs = Math.max(a.firstFontSize ?? 8, b.firstFontSize ?? 8, 6)
    const aBottom = a.bottom ?? a.top + fs
    if (b.top < a.top + fs * 0.8 || b.top - aBottom > fs * 1.6 + 4) continue
    // 横向同轴：两条题名各自居中于同一轴，或左边界一致
    const ca = ((a.left ?? 0) + (a.right ?? 0)) / 2
    const cb = ((b.left ?? 0) + (b.right ?? 0)) / 2
    if (Math.abs(ca - cb) > 45 && Math.abs((a.left ?? 0) - (b.left ?? 0)) > 6) continue
    if (b.kind === 'table') {
      b.text = `${a.text.trimEnd()} ${b.text.trimStart()}`
      b.html = `${a.html ?? a.text} ${b.html ?? b.text}`
      blocks.splice(i, 1)
      i--
      continue
    }
    a.text = `${a.text.trimEnd()} ${b.text.trimStart()}`
    a.html = `${a.html ?? a.text} ${b.html ?? b.text}`
    a.role = 'caption'
    if (a.bottom !== undefined && b.bottom !== undefined) a.bottom = Math.max(a.bottom, b.bottom)
    if (a.right !== undefined && b.right !== undefined) a.right = Math.max(a.right, b.right)
    blocks.splice(i + 1, 1)
    i--
  }
}

/* ── 参考文献区（对标 Scholaread pdf_reference_content / no_trans）：
 *    References 标题之后的条目段打 ref-entry 角色——条目串（作者列表 +
 *    期刊卷期页码 + DOI）文本重建本就残缺，送 LLM 翻译只产出垃圾且
 *    烧配额；排版上缩小字号弱化视觉权重。遇附录/致谢标题即止。
 *    实测标题常与首条目合并为一段（"REFERENCES [1] D. Xiaobing…"），
 *    段首匹配 + 含 "[1]" 即认定 ── */

const REFERENCES_HEADING_RE = /^\s*(references?|bibliography|参考文献|文献)\s*:?\s*$/i
const REFERENCES_START_RE = /^(references?|bibliography|参考文献)\b/i
const REFS_END_HEADING_RE = /^\s*(appendix|appendices|supplementary|acknowledge?ments?|附录|致谢)\b/i
/** 版面固定栏目名（Elsevier/IEEE 封底的 CRediT 作者贡献、利益冲突声明、数据可用性、致谢、附录，
 *  中文论文的 引言/参考文献/目录）：整行只有这个名字（可带冒号）时是章节标题。这些标题的字体
 *  常没有粗体标志位（与 Science China 的 "References" 同一问题），字号又与正文相同，
 *  只靠粗体/字号抓不到 */
const STRUCTURAL_HEADING_RE =
  /^\s*(?:(?:abstract|introduction|conclusions?|discussion|results|methods|related work|methodology|evaluation|background|acknowledge?ments?|funding(?: (?:information|statement))?|ethics (?:statements?|approval)|(?:declaration of )?(?:competing interests?|conflicts? of interest)(?: statement)?|data availability(?: statement)?|availability of (?:data|data and materials?)|credit authorship contribution statement|author contributions?|declaration of generative ai.{0,80}|abbreviations?|nomenclature|keywords|index terms|highlights|contents|supplementary (?:data|information|materials?)|appendix(?: [A-Z0-9]+)?[.:]?(?: \S.{0,70})?)\s*:?|摘要|引言|绪论|结论|结束语|总结与展望|总结|致谢|参考文献|附录|目 ?录|图表清单|注释表|缩略语表|符号说明)\s*[:：]?\s*$/i
/** 行是附录标题（文献区的结束标志）："Appendix A …"、"D.2 Short-term Forecasting"、
 *  粗体的字母编号标题（ICML/ACL "A Experimental Details"、"B.1 Who&When Protocol Baselines"）。
 *  字母编号 + 标题的形态与作者-年份式条目（"A. Kumar, …"）同形，必须整行短且整行粗体 */
function isAppendixHeadingLine(l: Line): boolean {
  const t = l.text.trim()
  if (REFS_END_HEADING_RE.test(t) || /^[A-Z]\.\d/.test(t)) return true
  if (!l.bold || t.length > 70) return false
  return (
    /^[A-Z]\.?\s+[A-Z][A-Za-z&-]+(?:\s+[A-Za-z0-9&-]+){0,6}$/.test(t) ||
    /^[A-Z]\.\s+[A-Z][A-Z\s-]{6,}$/.test(t)
  )
}

/** 参考文献标题回位：居中排版的 REFERENCES（x0 偏离栏锚）会被列锚评分
 *  排到栏尾，落进文献条目流中间。移回几何位置——同栏、yTop 在其下方的
 *  第一条文本行之前；并打 isRefStart 标记让 linesToBlocks 强制起新块。 */
export function reorderReferenceHeading(lines: Line[]): void {

  for (let i = 0; i < lines.length; i++) {
    const l = lines[i]
    if (!REFERENCES_HEADING_RE.test(l.text.trim())) continue
    if (l.text.trim().length > 20) continue
    l.isRefStart = true
    // 几何上的下一条同栏行（文献首条目）。同栏 = 该行的横向范围包住标题
    //（Elsevier 左栏正文行右缘 296 与右栏 "References" 左缘 306 只隔 10pt，
    // 按重叠余量判会把它当成"标题下方的第一条行"，标题被移到左栏正文中间，
    // 文献区起点丢失）
    let target = -1
    for (let j = 0; j < lines.length; j++) {
      const x = lines[j]
      if (j === i || x.page !== l.page || x.skip) continue
      if (x.yTop <= l.yTop + 1) continue
      if (x.x0 > l.x0 + 6 || x.x1 < l.x1 - 6) continue // 异栏行不算
      if (target === -1 || x.yTop < lines[target].yTop) target = j
    }
    if (target > -1 && target < i) {
      lines.splice(i, 1)
      lines.splice(target, 0, l)
    }
  }
}

/** 段内连排的编号列举（"1) The current input representation is limited to …
 *  2) The reasoning quality depends on … 3) …"）：Scholaread 逐项成段，此前整段一块。
 *  只在编号从 1 起逐项 +1、且每个编号位于段首或句末标点之后时才拆 */
function splitInlineEnumerations(blocks: ReflowBlock[]): void {
  const out: ReflowBlock[] = []
  for (const b of blocks) {
    if (b.kind !== 'paragraph' || (b.role && b.role !== 'list-item')) {
      out.push(b)
      continue
    }
    const text = b.text.trim()
    // 候选切点：段首的 "1)"，以及句末标点之后的 " N) 大写词"
    const starts: Array<{ at: number; n: number }> = []
    const lead = /^([1-9])\)\s+(?=[A-Z])/.exec(text)
    if (lead) starts.push({ at: 0, n: Number(lead[1]) })
    for (const m of text.matchAll(/\s([1-9])\)\s+(?=[A-Z])/g)) {
      if (!/[.!?;:]/.test(text[m.index - 1] ?? '')) continue
      starts.push({ at: m.index + 1, n: Number(m[1]) })
    }
    // 丢弃段首那个之后，编号必须从 1 起连续（或段首就是 1）
    const firstN = starts[0]?.n
    const seq = firstN === 1 ? starts : starts.filter((s) => s.at > 0)
    const ok = seq.length >= 2 && seq[0].n === 1 && seq.every((s, k) => s.n === k + 1)
    if (!ok) {
      out.push(b)
      continue
    }
    const html = b.html ?? ''
    const bounds = [...seq.map((s) => s.at), text.length]
    for (let k = 0; k + 1 < bounds.length; k++) {
      const part = text.slice(bounds[k], bounds[k + 1]).trim()
      if (!part) continue
      // 富文本按同样的文字片段定位切点，切点处的未闭合标签一并去掉；定位不到退回纯文本
      let partHtml = part.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c] as string))
      if (html) {
        const i = html.indexOf(part.slice(0, Math.min(14, part.length)))
        const nextKey = k + 2 < bounds.length ? text.slice(bounds[k + 1], bounds[k + 1] + 14).trim() : ''
        const j = nextKey ? html.indexOf(nextKey, i + 1) : -1
        if (i >= 0) {
          partHtml = (j > i ? html.slice(i, j) : html.slice(i))
            .replace(/^\s*(?:<\/(?:b|i|u|em|strong|sub|sup)>)+/, '')
            .replace(/(?:<(?:b|i|u|em|strong|sub|sup)>)*\s*$/, (tail) => tail)
          // 切点落在标签内部（粗体跨项）时标签不配对：退回纯文本
          const opens = (partHtml.match(/<(?:b|i|u|em|strong|sub|sup)>/g) ?? []).length
          const closes = (partHtml.match(/<\/(?:b|i|u|em|strong|sub|sup)>/g) ?? []).length
          if (opens !== closes)
            partHtml = part.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c] as string))
        }
      }
      out.push({ ...b, text: part, html: partHtml, role: undefined })
    }
  }
  blocks.length = 0
  blocks.push(...out)
}
export function markReferences(blocks: ReflowBlock[]): void {
  /** html 从第 n 个可见字符起的部分（跳过标签；再跳过紧随其后的闭合标签） */
  const htmlAfter = (html: string, n: number): string => {
    let count = 0
    let i = 0
    while (i < html.length && count < n) {
      if (html[i] === '<') {
        const j = html.indexOf('>', i)
        if (j < 0) break
        i = j + 1
        continue
      }
      count++
      i++
    }
    return html.slice(i).replace(/^(?:<\/[a-z]+>\s*)+/i, '').trimStart()
  }
  let inRefs = false
  /** 条目正文字号（判断文献区内的短块是不是更大的附录标题） */
  let refFs = 0
  /** 区内最近一条条目的编号（拆连排条目时校验"编号 = 上一条 + 1"） */
  let lastRefNum = 0
  /** 本区条目风格：首条带数字编号则为 'num' */
  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i]
    const t = b.text.trim()
    if (!inRefs) {
      // 触发形态①：标题独立成块（heading 或 fs=正文的短行 paragraph）。
      // 同一视觉行上还有别的块起始 → 是表格的列标题单元格（综述长表的 "References" 列）
      if (
        (b.kind === 'heading' || b.kind === 'paragraph') &&
        !refCellBlocks.has(b) &&
        REFERENCES_HEADING_RE.test(t) &&
        t.length <= 20
      ) {
        inRefs = true
        refFs = 0
        lastRefNum = 0
        continue
      }
      // 触发形态②：标题与首条目合并为一段（"REFERENCES [1] D. Xiaobing…"
      // 或 tiny-skip 丢掉 [N] 标记后的 "REFERENCES S. Lu, J. Lu…"——
      // 靠条目内的期刊标记（引号/卷期/页码）或作者表形态（"Chen H, Liu Z,"）认定，
      // 散文 "References are listed…" 无这些标记天然免疫）
      const m = /^(references?|bibliography)\s+/i.exec(t)
      if (b.kind === 'paragraph' && !b.role && m) {
        const rest = t.slice(m[0].length)
        const entryLike =
          /["“]|\[\s*\d|vol\.|pp\.|doi:/i.test(rest) ||
          /^\d{1,3}\.?\s+[A-Z]/.test(rest) ||
          /^[A-Z][a-z.'-]+ [A-Z]{1,3}[,.]/.test(rest)
        if (entryLike) {
          // 标题与首条目拆开：标题独立成二级标题，其余作为第一条条目
          blocks.splice(i, 0, {
            kind: 'heading',
            level: 2,
            page: b.page,
            text: m[1].replace(/^./, (c) => c.toUpperCase()),
            top: b.top,
            left: b.left,
            firstFontSize: b.firstFontSize
          })
          b.text = rest
          if (b.html) {
            const h = htmlAfter(b.html, m[0].length)
            if (h) b.html = h
          }
          b.role = 'ref-entry'
          if (!refFs && b.firstFontSize) refFs = b.firstFontSize
          inRefs = true
        }
      }
      continue
    }
    // 附录标题 "A Experimental Details"（ICML/ACL：字母编号 + 标题，粗体、无点号）：
    // 文献区内不判标题，它落成了短段落——结束文献区并升为二级标题
    if (
      /^[A-Z]\.?\s+[A-Z][A-Za-z&-]+(?:\s+[A-Za-z&-]+){0,6}$/.test(t) &&
      t.split(/\s+/).length <= 8 &&
      (b.bold || !refFs || (b.firstFontSize ?? 0) > refFs * 1.03)
    ) {
      b.kind = 'heading'
      b.level = 2
      inRefs = false
      continue
    }
    // 附录标题常被归成 paragraph（"D.2 SHORT-TERM FORECASTING"）：
    // 结束文献区不能只看 heading，否则附录全文被标成 ref-entry。
    // 不 break：综述里表格的列标题 "References" 可能先开过一次文献区，
    // 后面真正的 References 标题还要能再开
    if (
      REFS_END_HEADING_RE.test(t) ||
      /^[A-Z]\.\d/.test(t) ||
      /^[A-Z]\.\s+[A-Z][A-Z\s-]{6,}$/.test(t)
    ) {
      inRefs = false
      continue
    }
    // 条目段（含被章节编号模式误判成 heading 的——作者缩写 "H. Ahmad" 与
    // "A. Section" 撞车）：条目特征（et al./卷期/引号/[N]）降级回段落
    if (b.kind === 'heading' && /et al\.|vol\.|pp\.|["“]|\[\s*\d|doi:|arXiv:/i.test(t)) {
      b.kind = 'paragraph'
      b.role = 'ref-entry'
      continue
    }
    // 文献区里的标题块 = 文献区已结束（行级遇到附录标题会解除文献区，之后的标题
    // 恢复正常判定）。例外：又是一个 References 标题——页眉与章节标题同名
    // （学位论文每一章的 "参考文献" 页，页眉也是 "参考文献"），文献区重新开始而不是结束
    if (b.kind === 'heading') {
      if (REFERENCES_HEADING_RE.test(t) && t.length <= 20 && !refCellBlocks.has(b)) {
        inRefs = true
        lastRefNum = 0
        continue
      }
      // 文献区里与条目同字号、不带编号的短"标题"是夹排在条目之间的图内标签
      // （"IQR"、"Calculation"、"Overview"）：不是章节，降回文字，文献区不在这里结束
      const numbered =
        SECTION_HEADING_RE.test(normalizeHeadingNum(t)) ||
        STRUCTURAL_HEADING_RE.test(t) ||
        REFS_END_HEADING_RE.test(t)
      const bigger = !!refFs && (b.firstFontSize ?? 0) > refFs * 1.05
      if (!numbered && !bigger && t.split(/\s+/).length <= 4) {
        b.kind = 'paragraph'
        b.level = undefined
        b.role = 'para-cont'
        continue
      }
      inRefs = false
      continue
    }
    // 表格题、表格块：文献列表里不会有表格，遇到即文献区结束（综述里文献表后面
    // 紧跟着大表，此前整张表的单元格都被标成文献条目）。图注不算——双栏页的另一栏
    // 可以有插图，图注在阅读序里本来就夹在条目之间
    if (
      b.kind === 'table' ||
      (b.kind === 'paragraph' && isTableCaptionStart(b.text.trim()) && b.role !== 'ref-entry')
    ) {
      inRefs = false
      continue
    }
    // 条目段：文献区在标题/附录标题处结束（见上），区内的普通段落即条目
    if (b.kind === 'paragraph' && (!b.role || b.role === 'list-item')) {
      b.role = 'ref-entry'
      if (!refFs && b.firstFontSize) refFs = b.firstFontSize
      // 同一段里连排的下一条（Elsevier MSSP：条目之间不另起一行，
      // "…(Accessed 8 September 2021). [2] Y. Lei, B. Yang, …"）：按"编号 = 上一条 + 1"拆开
      const lead = /^\[(\d{1,3})\]\s|(?<!\S)(\d{1,3})\.\s/.exec(t)
      if (lead) lastRefNum = Number(lead[1] ?? lead[2])
      const styleRe = lead?.[1] !== undefined ? /\s\[(\d{1,3})\]\s(?=[A-Z])/g : /\s(\d{1,3})\.\s(?=[A-Z])/g
      const parts: string[] = []
      let text = t
      for (;;) {
        let hit: RegExpExecArray | null = null
        styleRe.lastIndex = 0
        for (let m = styleRe.exec(text); m; m = styleRe.exec(text)) {
          if (Number(m[1]) === lastRefNum + 1) {
            hit = m
            break
          }
        }
        if (!hit || hit.index < 20) break
        parts.push(text.slice(hit.index + 1))
        lastRefNum = Number(hit[1])
        text = text.slice(0, hit.index)
      }
      if (parts.length > 0) {
        b.text = text
        b.html = undefined // 文本被切开，原富文本不再对应；退回纯文本
        const extra: ReflowBlock[] = []
        for (const p of parts.reverse()) extra.push({ ...b, text: p, html: undefined, role: 'ref-entry' })
        blocks.splice(i + 1, 0, ...extra)
        i += extra.length
      }
    }
  }
}
