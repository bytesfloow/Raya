/**
 * 文本截断的单一实现。max 是保留的字符数，超出时补省略号。
 * compact 会把连续空白压成一个空格，用于单行展示的错误摘要。
 */
export function truncate(
  text: string,
  max: number,
  opts: { compact?: boolean } = {}
): string {
  const flat = opts.compact === true ? text.replace(/\s+/g, ' ').trim() : text.trim()
  return flat.length <= max ? flat : `${flat.slice(0, max)}…`
}