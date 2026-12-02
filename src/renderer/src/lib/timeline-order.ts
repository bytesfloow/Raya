/**
 * 时间线排序：只按时间升序；时间相同则保持推入顺序（ES2019 起 Array.prototype.sort 是稳定的）。
 * 推入顺序是 messages → proposals → task-events，因此同一毫秒内用户消息、它的回复、
 * 确认卡片和任务事件不会互相穿插，回复也不会跑到问题上面。
 */
export function sortTimeline<T extends { at: string }>(items: T[]): T[] {
  return items.slice().sort((a, b) => new Date(a.at).getTime() - new Date(b.at).getTime())
}

/**
 * 确认卡片只在它所属的会话窗口里出现。侧栏没有任何跨会话的审批入口，
 * 所以这条过滤就是卡片“可见”的唯一来源：窗口切到哪条会话，就只看到哪条会话的卡。
 */
export function proposalsForConversation<T extends { conversationId: string }>(
  proposals: readonly T[],
  conversationId: string
): T[] {
  return proposals.filter((proposal) => proposal.conversationId === conversationId)
}