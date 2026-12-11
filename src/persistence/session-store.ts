import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { ChatMessage } from '../shared/chat'
import type { ArchiveRecord, SessionEventView, SessionRecord } from '../shared/organization'
import { deleteConversationRecord } from './conversation-store'
import { nowIso, optionalText, requireText } from './db'
import { messageColumns, rowToMessage } from './message-rows'
import { requireBot, requireOrganization } from './organization-store'
import type {
  CreateArchiveRecordInput,
  CreateSessionEventInput,
  CreateSessionRecordInput,
  SessionRecordPatch
} from './repository'
import { rowToArchive, rowToSession, rowToSessionEvent } from './rows'
import type { ArchiveRow, MessageRow, SessionEventRow, SessionRow } from './rows'

export function listSessions(db: DatabaseSync): SessionRecord[] {
  const rows = db
    .prepare('SELECT * FROM sessions ORDER BY created_at DESC')
    .all() as unknown as SessionRow[]
  return rows.map(rowToSession)
}

export function getSession(db: DatabaseSync, sessionId: string): SessionRecord | null {
  const row = db.prepare('SELECT * FROM sessions WHERE id = ?').get(sessionId) as
    | SessionRow
    | undefined
  return row ? rowToSession(row) : null
}

export function requireSession(db: DatabaseSync, sessionId: string): SessionRecord {
  const session = getSession(db, sessionId)
  if (!session) throw new Error('指定的会话不存在。')
  return session
}

export function getSessionByConversation(
  db: DatabaseSync,
  conversationId: string
): SessionRecord | null {
  const row = db
    .prepare('SELECT * FROM sessions WHERE conversation_id = ?')
    .get(conversationId) as SessionRow | undefined
  return row ? rowToSession(row) : null
}

export function createSessionRecord(
  db: DatabaseSync,
  input: CreateSessionRecordInput
): SessionRecord {
  const organization = requireOrganization(db, input.organizationId)
  const chief = requireBot(db, input.chiefBotId)
  const member = requireBot(db, input.memberBotId)
  if (chief.organizationId !== organization.id) {
    throw new Error('开启会话的幕僚长必须属于会话所在团队。')
  }
  if (member.organizationId !== organization.id) {
    throw new Error('会话成员必须属于会话所在团队。')
  }

  const id = input.id?.trim() || `session-${randomUUID()}`
  const now = nowIso()
  db.prepare(
    `INSERT INTO sessions
      (id, organization_id, chief_bot_id, chief_name, member_bot_id, member_name,
       title, instructions, status, conversation_id, session_file, rounds, archive_id,
       created_at, updated_at, closed_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, NULL, 0, NULL, ?, ?, NULL)`
  ).run(
    id,
    organization.id,
    chief.id,
    requireText(input.chiefName, '幕僚长名称', 80),
    member.id,
    requireText(input.memberName, '成员名称', 80),
    requireText(input.title, '任务标题', 120),
    optionalText(input.instructions, '任务说明', 8000),
    input.conversationId,
    now,
    now
  )
  return requireSession(db, id)
}

/** `changed=false` 时 facade 不递增 revision，与「无字段可改就原样返回」一致。 */
export function updateSessionRecord(
  db: DatabaseSync,
  sessionId: string,
  patch: SessionRecordPatch
): { session: SessionRecord; changed: boolean } {
  const current = requireSession(db, sessionId)
  const fields: string[] = []
  const values: Array<string | number | null> = []
  const push = (field: string, value: string | number | null): void => {
    fields.push(`${field} = ?`)
    values.push(value)
  }
  if (patch.status !== undefined) push('status', patch.status)
  if (patch.sessionFile !== undefined) push('session_file', patch.sessionFile)
  if (patch.archiveId !== undefined) push('archive_id', patch.archiveId)
  if (patch.rounds !== undefined) push('rounds', Math.max(0, Math.floor(patch.rounds)))
  if (patch.closedAt !== undefined) push('closed_at', patch.closedAt)
  if (patch.title !== undefined) {
    push('title', requireText(patch.title, '任务标题', 120))
  }
  if (patch.instructions !== undefined) {
    push('instructions', optionalText(patch.instructions, '任务说明', 8000))
  }
  if (fields.length === 0) return { session: current, changed: false }
  fields.push('updated_at = ?')
  values.push(nowIso())
  db.prepare(`UPDATE sessions SET ${fields.join(', ')} WHERE id = ?`).run(...values, sessionId)
  return { session: requireSession(db, sessionId), changed: true }
}

export function deleteSessionRecord(db: DatabaseSync, sessionId: string): void {
  const session = requireSession(db, sessionId)
  // session_messages / session_events / archives 由外键级联删除；对话索引需要手动清理。
  deleteConversationRecord(db, session.conversationId)
  db.prepare('DELETE FROM sessions WHERE id = ?').run(sessionId)
}

export function listSessionMessages(db: DatabaseSync, sessionId: string): ChatMessage[] {
  const rows = db
    .prepare(
      'SELECT * FROM session_messages WHERE session_id = ? ORDER BY created_at ASC, rowid ASC'
    )
    .all(sessionId) as unknown as MessageRow[]
  return rows.map(rowToMessage)
}

/**
 * 侧栏预览只需要最后一条可展示的消息：用 LIMIT 1 直接取，不把整段历史读进内存。
 * 流式中的占位消息（status=streaming）不算，等这一轮结束再更新预览。
 */
export function lastSessionPreviewMessage(
  db: DatabaseSync,
  sessionId: string
): ChatMessage | null {
  const row = db
    .prepare(
      `SELECT * FROM session_messages
       WHERE session_id = ? AND role <> 'system' AND status <> 'streaming' AND TRIM(text) <> ''
       ORDER BY created_at DESC, rowid DESC LIMIT 1`
    )
    .get(sessionId) as unknown as MessageRow | undefined
  return row ? rowToMessage(row) : null
}

export function upsertSessionMessage(
  db: DatabaseSync,
  sessionId: string,
  message: ChatMessage
): void {
  if (message.status === 'streaming') return
  if (!getSession(db, sessionId)) throw new Error('会话不存在，无法写入消息。')
  const columns = messageColumns(message)
  db.prepare(
    `INSERT INTO session_messages (id, session_id, role, text, status, tools_json, parts_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       text = excluded.text,
       status = excluded.status,
       tools_json = excluded.tools_json,
       parts_json = excluded.parts_json,
       created_at = excluded.created_at`
  ).run(
    message.id,
    sessionId,
    message.role,
    columns.text,
    columns.status,
    columns.toolsJson,
    columns.partsJson,
    message.createdAt
  )
}

export function addSessionEvent(
  db: DatabaseSync,
  input: CreateSessionEventInput
): SessionEventView {
  const id = `session-event-${randomUUID()}`
  const createdAt = nowIso()
  db.prepare(
    `INSERT INTO session_events
      (id, session_id, organization_id, kind, message, chief_conversation_id,
       chief_name, member_name, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    id,
    input.sessionId,
    input.organizationId,
    input.kind,
    requireText(input.message, '会话事件说明', 4000),
    input.chiefConversationId,
    input.chiefName,
    input.memberName,
    createdAt
  )
  return {
    id,
    sessionId: input.sessionId,
    organizationId: input.organizationId,
    kind: input.kind,
    message: input.message,
    chiefConversationId: input.chiefConversationId,
    chiefName: input.chiefName,
    memberName: input.memberName,
    createdAt
  }
}

export function listSessionEvents(db: DatabaseSync, limit = 80): SessionEventView[] {
  const rows = db
    .prepare('SELECT * FROM session_events ORDER BY created_at DESC LIMIT ?')
    .all(Math.max(1, Math.min(limit, 500))) as unknown as SessionEventRow[]
  return rows.map(rowToSessionEvent).reverse()
}

/** 关闭会话即归档：写归档索引，同时把会话标成已关闭。 */
export function createArchiveRecord(
  db: DatabaseSync,
  input: CreateArchiveRecordInput
): ArchiveRecord {
  const session = requireSession(db, input.sessionId)
  if (session.archiveId) throw new Error('该会话已经归档。')
  const id = `archive-${randomUUID()}`
  const now = nowIso()
  db.prepare(
    `INSERT INTO archives
      (id, session_id, organization_id, title, summary, file_path,
       archived_by_user, archived_by_bot_id, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    id,
    session.id,
    session.organizationId,
    requireText(input.title, '归档标题', 160),
    optionalText(input.summary, '归档摘要', 2000),
    requireText(input.filePath, '归档文件路径', 1000),
    input.archivedByUserId ? 1 : 0,
    input.archivedByBotId,
    now
  )
  db.prepare(
    'UPDATE sessions SET archive_id = ?, status = ?, closed_at = ?, updated_at = ? WHERE id = ?'
  ).run(id, 'closed', now, now, session.id)
  return requireArchive(db, id)
}

export function getArchive(db: DatabaseSync, archiveId: string): ArchiveRecord | null {
  const row = db.prepare('SELECT * FROM archives WHERE id = ?').get(archiveId) as
    | ArchiveRow
    | undefined
  return row ? rowToArchive(row) : null
}

export function listArchives(db: DatabaseSync): ArchiveRecord[] {
  const rows = db
    .prepare('SELECT * FROM archives ORDER BY created_at DESC')
    .all() as unknown as ArchiveRow[]
  return rows.map(rowToArchive)
}

/** 未关闭的会话阻止移动与删除成员。 */
export function countOpenSessionsForBot(db: DatabaseSync, botId: string): number {
  const count = db
    .prepare("SELECT COUNT(*) AS count FROM sessions WHERE member_bot_id = ? AND status = 'open'")
    .get(botId) as { count: number }
  return count.count
}

function requireArchive(db: DatabaseSync, archiveId: string): ArchiveRecord {
  const archive = getArchive(db, archiveId)
  if (!archive) throw new Error('指定的归档不存在。')
  return archive
}
