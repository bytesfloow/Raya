/**
 * 上次生成被强杀（断电 / 结束进程）时，已落库的用户消息后面永远不会有助手回复。
 *
 * 加载会话时给这种“尾部孤立的用户消息”补一条可见的系统提示，并且只补一次：
 * 补过的提示 id 带固定前缀，下次加载看到它就知道这一轮已经标注过。
 * 只检查尾部连续的那一轮，正常的“每句用户消息 + 助手回复”不会被误判。
 */
import type { ChatMessage } from '../../shared/chat'

export const INTERRUPTED_TURN_NOTICE_ID_PREFIX = 'system-interrupted-'

export const INTERRUPTED_TURN_NOTICE_TEXT =
  '上次生成被中断：这条提问还没有收到回复。可以重新发送，或继续对话。'

/**
 * 返回需要补的系统提示；不需要补时返回 null。
 *
 * 从尾部往前看：遇到助手回复 → 这一轮已收口；遇到中断提示 → 已经标注过；
 * 中间夹着的其它系统提示（例如任务汇报回执）跳过；遇到用户消息 → 需要补提示。
 */
export function interruptedTurnNotice(messages: ChatMessage[]): ChatMessage | null {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]
    if (!message) continue
    if (message.role === 'assistant') return null
    if (message.role === 'system') {
      if (message.id.startsWith(INTERRUPTED_TURN_NOTICE_ID_PREFIX)) return null
      continue
    }
    return {
      id: `${INTERRUPTED_TURN_NOTICE_ID_PREFIX}${message.id}`,
      role: 'system',
      text: INTERRUPTED_TURN_NOTICE_TEXT,
      status: 'complete',
      createdAt: new Date().toISOString()
    }
  }
  return null
}