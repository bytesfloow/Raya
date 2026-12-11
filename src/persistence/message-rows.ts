/**
 * 消息行的读写细节：工具记录与有序输出块的解析、序列化。
 * 系统管家 / 幕僚长会话与成员会话共用，保证两边落库与恢复行为一致。
 */
import type { ChatMessage, ChatMessagePart, ChatToolCall } from '../shared/chat'
import type { MessageRow } from './rows'

/** 从库里恢复出来的待填卡片已经失去运行时挂起请求，必须标成失效而不是继续可提交。 */
function expireStaleRequestCards(parts: ChatMessagePart[]): ChatMessagePart[] {
  const staleMessage = 'Raya 已重启，这张卡片已失效，没有保存任何内容。'
  let changed = false
  const next = parts.map((part) => {
    if (part.kind === 'vault-request' && part.request.state === 'pending') {
      changed = true
      return {
        ...part,
        request: { ...part.request, state: 'expired' as const, error: staleMessage }
      }
    }
    if (part.kind === 'provider-key-request' && part.request.state === 'pending') {
      changed = true
      return {
        ...part,
        request: { ...part.request, state: 'expired' as const, error: staleMessage }
      }
    }
    return part
  })
  return changed ? next : parts
}

/** 工具调用记录已脱敏限长；解析失败按「没有记录」处理，绝不让坏数据打断会话恢复。 */
function parseToolsJson(raw: string | null | undefined): ChatToolCall[] | undefined {
  if (!raw) return undefined
  try {
    const value = JSON.parse(raw) as unknown
    return Array.isArray(value) && value.length > 0 ? (value as ChatToolCall[]) : undefined
  } catch {
    return undefined
  }
}

/**
 * 有序输出块。思考、正文、工具按原来的相对顺序一起恢复。
 * 空数组是有效值（表示这条消息只有被过滤掉的卡片），用来和「旧数据没有该列」区分。
 */
function parsePartsJson(raw: string | null | undefined): ChatMessagePart[] | undefined {
  if (raw === null || raw === undefined || raw === '') return undefined
  try {
    const value = JSON.parse(raw) as unknown
    if (!Array.isArray(value)) return undefined
    const parts: ChatMessagePart[] = []
    for (const item of value) {
      if (!item || typeof item !== 'object') continue
      const part = item as ChatMessagePart
      if (typeof part.id !== 'string') continue
      if (part.kind === 'tool') {
        const tool = (part as { tool?: ChatToolCall }).tool
        if (tool && typeof tool.id === 'string') {
          parts.push({ ...part, status: 'complete', tool: { ...tool } })
        }
        continue
      }
      if (part.kind === 'text' && typeof part.text === 'string') {
        parts.push({ ...part, status: 'complete' })
        continue
      }
      if (part.kind === 'reasoning' && typeof part.text === 'string') {
        parts.push({ ...part, status: 'complete' })
      }
    }
    return parts
  } catch {
    return undefined
  }
}

/**
 * parts 落库：思考段也保留。
 *
 * 成员会话的只读窗口要靠它回放「当时在想什么」，删掉就只剩正文。
 * 落库的是展示用文本，不会回到模型上下文；代价是 assistant 行会变大。
 */
function serializeParts(parts: ChatMessagePart[] | undefined): string | null {
  if (!parts) return null
  const persisted = parts
    .map((part) =>
      part.kind === 'tool'
        ? { ...part, status: 'complete' as const, tool: { ...part.tool } }
        : { ...part, status: 'complete' as const }
    )
  return JSON.stringify(persisted)
}

export function rowToMessage(row: MessageRow): ChatMessage {
  const message: ChatMessage = {
    id: row.id,
    role: row.role,
    text: row.text,
    status: row.status,
    createdAt: row.created_at
  }
  const tools = parseToolsJson(row.tools_json)
  if (tools) message.tools = tools
  const parts = parsePartsJson(row.parts_json)
  if (parts) message.parts = expireStaleRequestCards(parts)
  return message
}

export function messageColumns(message: ChatMessage): {
  text: string
  status: ChatMessage['status']
  toolsJson: string | null
  partsJson: string | null
} {
  return {
    text: message.text,
    status: message.status,
    toolsJson: message.tools && message.tools.length > 0 ? JSON.stringify(message.tools) : null,
    partsJson: serializeParts(message.parts)
  }
}
