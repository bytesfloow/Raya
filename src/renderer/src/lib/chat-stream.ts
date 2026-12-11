import {
  applyMessageChunk,
  applyMessagePart,
  applyMessageTool,
  type ChatEvent,
  type ChatSessionState
} from '@shared/chat'

/**
 * 把一条聊天事件归并进会话状态。
 *
 * - state 事件由调用方整体替换（这里原样返回，避免误用）；
 * - delta / reasoning / tool / part 按 conversationId 与 messageId 幂等归并。
 *
 * 幕僚长窗口与成员只读弹窗共用这一份实现，避免两边的流式行为各走一套。
 */
export function applyChatEvent<T extends ChatSessionState>(current: T, event: ChatEvent): T {
  if (event.type === 'state' || event.conversationId !== current.conversationId) return current
  const index = current.messages.findIndex((message) => message.id === event.messageId)
  if (index === -1) return current
  const messages = current.messages.slice()
  const message = messages[index]
  let next = message
  if (event.type === 'delta') {
    next = applyMessageChunk(message, event.partId, 'text', event.delta)
  } else if (event.type === 'reasoning') {
    next = applyMessageChunk(message, event.partId, 'reasoning', event.delta)
  } else if (event.type === 'tool') {
    next = applyMessageTool(message, event.partId, event.tool)
  } else {
    next = applyMessagePart(message, event.part)
  }
  if (next === message) return current
  messages[index] = next
  return { ...current, messages, updatedAt: new Date().toISOString() }
}
