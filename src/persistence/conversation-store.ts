import type { DatabaseSync } from 'node:sqlite'
import type { ChatMessage, ChatMessagePart, ChatToolCall } from '../shared/chat'
import { nowIso } from './db'
import type { UpsertConversationInput } from './repository'
import { rowToConversation } from './rows'
import type { ConversationRecord, ConversationRow, TaskMessageRow } from './rows'

export function getConversation(
  db: DatabaseSync,
  conversationId: string
): ConversationRecord | null {
  const row = db.prepare('SELECT * FROM conversations WHERE id = ?').get(conversationId) as
    | ConversationRow
    | undefined
  return row ? rowToConversation(row) : null
}

export function upsertConversation(
  db: DatabaseSync,
  input: UpsertConversationInput
): ConversationRecord {
  const now = nowIso()
  const existing = getConversation(db, input.id)
  if (existing) {
    if (existing.kind !== input.kind) {
      throw new Error('会话类型与已有记录不一致，无法更新。')
    }
    db.prepare('UPDATE conversations SET updated_at = ? WHERE id = ?').run(now, input.id)
    const updated = getConversation(db, input.id)
    if (!updated) throw new Error('更新会话记录失败。')
    return updated
  }
  db.prepare(
    `INSERT INTO conversations (id, kind, organization_id, session_file, created_at, updated_at)
     VALUES (?, ?, ?, NULL, ?, ?)`
  ).run(input.id, input.kind, input.organizationId, now, now)
  const created = getConversation(db, input.id)
  if (!created) throw new Error('创建会话记录失败。')
  return created
}

export function setConversationSessionFile(
  db: DatabaseSync,
  conversationId: string,
  sessionFile: string | null
): void {
  const existing = getConversation(db, conversationId)
  if (!existing) throw new Error('会话不存在，无法写入会话文件路径。')
  db.prepare('UPDATE conversations SET session_file = ?, updated_at = ? WHERE id = ?').run(
    sessionFile,
    nowIso(),
    conversationId
  )
}

export function listConversationMessages(db: DatabaseSync, conversationId: string): ChatMessage[] {
  const rows = db
    .prepare(
      `SELECT * FROM conversation_messages
       WHERE conversation_id = ?
       ORDER BY created_at ASC, rowid ASC`
    )
    .all(conversationId) as unknown as TaskMessageRow[]
  return rows.map((row) => {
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
  })
}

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
 * 有序输出块。思考段刻意不落库，恢复时只保留正文 / 工具的相对顺序。
 * 空数组是有效值（表示这条消息只有思考），用来和「旧数据没有该列」区分。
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
      }
    }
    return parts
  } catch {
    return undefined
  }
}

function serializeParts(parts: ChatMessagePart[] | undefined): string | null {
  if (!parts) return null
  const persisted = parts
    .filter((part) => part.kind !== 'reasoning')
    .map((part) =>
      part.kind === 'tool'
        ? { ...part, status: 'complete' as const, tool: { ...part.tool } }
        : { ...part, status: 'complete' as const }
    )
  return JSON.stringify(persisted)
}

/** 侧栏预览：只取最后一条可展示的消息，不加载整段历史。 */
export function lastConversationPreviewMessage(
  db: DatabaseSync,
  conversationId: string
): ChatMessage | null {
  const row = db
    .prepare(
      `SELECT * FROM conversation_messages
       WHERE conversation_id = ? AND role <> 'system' AND status <> 'streaming' AND TRIM(text) <> ''
       ORDER BY created_at DESC, rowid DESC LIMIT 1`
    )
    .get(conversationId) as unknown as TaskMessageRow | undefined
  if (!row) return null
  return {
    id: row.id,
    role: row.role,
    text: row.text,
    status: row.status,
    createdAt: row.created_at
  }
}

export function upsertConversationMessage(
  db: DatabaseSync,
  conversationId: string,
  message: ChatMessage
): void {
  if (message.status === 'streaming') return
  if (!getConversation(db, conversationId)) {
    throw new Error('会话不存在，无法写入消息。')
  }
  db.prepare(
    `INSERT INTO conversation_messages (id, conversation_id, role, text, status, tools_json, parts_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       text = excluded.text,
       status = excluded.status,
       tools_json = excluded.tools_json,
       parts_json = excluded.parts_json,
       created_at = excluded.created_at`
  ).run(
    message.id,
    conversationId,
    message.role,
    message.text,
    message.status,
    message.tools && message.tools.length > 0 ? JSON.stringify(message.tools) : null,
    serializeParts(message.parts),
    message.createdAt
  )
}

export function clearConversationMessages(db: DatabaseSync, conversationId: string): void {
  db.prepare('DELETE FROM conversation_messages WHERE conversation_id = ?').run(conversationId)
  const existing = getConversation(db, conversationId)
  if (existing) {
    db.prepare('UPDATE conversations SET updated_at = ? WHERE id = ?').run(
      nowIso(),
      conversationId
    )
  }
}

export function deleteConversationRecord(db: DatabaseSync, conversationId: string): void {
  db.prepare('DELETE FROM conversations WHERE id = ?').run(conversationId)
}