/**
 * 从命令行里取第一个词，用于判断这次调用是哪个应用发起的。
 *
 * 只处理常见的直接调用形态：允许一个前置的 `&`、引号、`.\` 与空白。
 * 复合命令（管道、分号、重定向、子表达式）不做猜测：返回 null，
 * 桥会据此拒绝变更请求，并提示把命令单独执行。
 */
const COMPOUND_MARKERS = /[|;&><`\n]/

export function firstCommandWord(command: string): string | null {
  let text = command.trim()
  if (!text || text.startsWith('&&')) return null
  if (text.startsWith('&')) text = text.slice(1).trim()
  if (!text || COMPOUND_MARKERS.test(text)) return null
  const match = /^["']?(?<word>[^"'\s]+)["']?/.exec(text)
  const word = match?.groups?.word
  if (!word) return null
  const normalized = word.replace(/^\.\\/, '').replace(/\.(cmd|exe|bat)$/i, '')
  return normalized || null
}
