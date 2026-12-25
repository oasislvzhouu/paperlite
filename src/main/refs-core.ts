/** 参考文献条目解析的纯函数（不依赖 Electron，可单测） */

const DOI_RE = /\b(10\.\d{4,9}\/[^\s"'<>\]）)】，。；;]+)/i

/** 一条参考文献里出现的 DOI（去掉末尾的标点） */
export function extractDoi(text: string): string | null {
  const m = DOI_RE.exec(text ?? '')
  if (!m) return null
  const doi = (m[1] ?? '').replace(/[.,;:]+$/, '')
  return /^10\.\d{4,9}\/\S+$/.test(doi) ? doi : null
}

/** 从参考文献的文本里猜题名：先找引号里的；不是的话找 [J]/[C]/[D] 这些标识前面那一段（GB/T 7714 写法） */
export function guessRefTitle(text: string): string | null {
  const t = (text ?? '').replace(/\s+/g, ' ').trim()
  if (!t) return null
  const quoted = /[“"]([^”"]{8,300})[”"]/.exec(t)
  if (quoted?.[1]) {
    const title = quoted[1].replace(/[.,;:]$/, '').trim()
    if (title.length >= 8) return title
  }
  const gbt = /[.．。]\s*([^。]{6,300}?)\s*\[(?:J|C|D|M|R|A|N|P|S|Z|CP|EB\/OL|DB\/OL|J\/OL|M\/OL)(?:\/OL)?\]/.exec(t)
  if (gbt?.[1]) {
    const title = gbt[1].replace(/^[\[（(].*?[\]）)]\s*/, '').trim()
    if (title.length >= 6) return title
  }
  return null
}
