/**
 * 时间线排序：只按时间升序；时间相同则保持推入顺序（ES2019 起 Array.prototype.sort 是稳定的）。
 * 推入顺序是 messages → session-events，因此同一毫秒内的用户消息、回复和会话事件不会互相穿插。
 */
export function sortTimeline<T extends { at: string }>(items: T[]): T[] {
  return items.slice().sort((a, b) => new Date(a.at).getTime() - new Date(b.at).getTime())
}
