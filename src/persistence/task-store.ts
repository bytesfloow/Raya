import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { ChatMessage } from '../shared/chat'
import type { ArchiveRecord, TaskEventView, TaskRecord } from '../shared/organization'
import { deleteConversationRecord } from './conversation-store'
import { nowIso, optionalText, requireText } from './db'
import { requireBot, requireOrganization } from './organization-store'
import type {
  CreateArchiveRecordInput, CreateTaskEventInput, CreateTaskRecordInput, TaskRecordPatch
} from './repository'
import { rowToArchive, rowToTask, rowToTaskEvent } from './rows'
import type { ArchiveRow, TaskEventRow, TaskMessageRow, TaskRow } from './rows'

export function listTasks(db: DatabaseSync): TaskRecord[] {
  const rows = db
    .prepare('SELECT * FROM tasks ORDER BY created_at DESC')
    .all() as unknown as TaskRow[]
  return rows.map(rowToTask)
}

export function getTask(db: DatabaseSync, taskId: string): TaskRecord | null {
  const row = db.prepare('SELECT * FROM tasks WHERE id = ?').get(taskId) as TaskRow | undefined
  return row ? rowToTask(row) : null
}

export function requireTask(db: DatabaseSync, taskId: string): TaskRecord {
  const task = getTask(db, taskId)
  if (!task) throw new Error('指定的任务不存在。')
  return task
}

export function getTaskByConversation(
  db: DatabaseSync,
  conversationId: string
): TaskRecord | null {
  const row = db.prepare('SELECT * FROM tasks WHERE conversation_id = ?').get(conversationId) as
    | TaskRow
    | undefined
  return row ? rowToTask(row) : null
}

export function createTaskRecord(db: DatabaseSync, input: CreateTaskRecordInput): TaskRecord {
  const organization = requireOrganization(db, input.organizationId)
  const executor = requireBot(db, input.executorBotId)
  if (executor.organizationId !== organization.id) {
    throw new Error('任务执行者必须属于任务所在团队。')
  }
  if (input.dispatcherKind === 'bot') {
    if (!input.dispatcherBotId) throw new Error('bot 派发的任务缺少派发者。')
    const dispatcher = requireBot(db, input.dispatcherBotId)
    if (dispatcher.organizationId !== organization.id) {
      throw new Error('任务派发者必须属于任务所在团队。')
    }
  }

  const id = input.id?.trim() || `task-${randomUUID()}`
  const now = nowIso()
  db.prepare(
    `INSERT INTO tasks
      (id, organization_id, parent_task_id, dispatcher_kind, dispatcher_bot_id,
       dispatcher_name, executor_bot_id, executor_name, title, instructions, status,
       conversation_id, session_file, archive_id, created_at, updated_at, reported_at, archived_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'dispatched', ?, NULL, NULL, ?, ?, NULL, NULL)`
  ).run(
    id,
    organization.id,
    input.parentTaskId,
    input.dispatcherKind,
    input.dispatcherBotId,
    requireText(input.dispatcherName, '派发者名称', 80),
    executor.id,
    executor.name,
    requireText(input.title, '任务标题', 120),
    optionalText(input.instructions, '任务说明', 8000),
    input.conversationId,
    now,
    now
  )
  return requireTask(db, id)
}

/** `changed=false` 时 facade 不递增 revision，与「无字段可改就原样返回」一致。 */
export function updateTaskRecord(
  db: DatabaseSync,
  taskId: string,
  patch: TaskRecordPatch
): { task: TaskRecord; changed: boolean } {
  const current = requireTask(db, taskId)
  const fields: string[] = []
  const values: Array<string | null> = []
  const push = (field: string, value: string | null): void => {
    fields.push(`${field} = ?`)
    values.push(value)
  }
  if (patch.status !== undefined) push('status', patch.status)
  if (patch.sessionFile !== undefined) push('session_file', patch.sessionFile)
  if (patch.archiveId !== undefined) push('archive_id', patch.archiveId)
  if (patch.reportedAt !== undefined) push('reported_at', patch.reportedAt)
  if (patch.archivedAt !== undefined) push('archived_at', patch.archivedAt)
  if (patch.title !== undefined) {
    push('title', requireText(patch.title, '任务标题', 120))
  }
  if (patch.instructions !== undefined) {
    push('instructions', optionalText(patch.instructions, '任务说明', 8000))
  }
  if (fields.length === 0) return { task: current, changed: false }
  fields.push('updated_at = ?')
  values.push(nowIso())
  db.prepare(`UPDATE tasks SET ${fields.join(', ')} WHERE id = ?`).run(...values, taskId)
  return { task: requireTask(db, taskId), changed: true }
}

export function deleteTaskRecord(db: DatabaseSync, taskId: string): void {
  const task = requireTask(db, taskId)
  // task_messages / task_events / archives 由外键级联删除；对话索引需要手动清理。
  deleteConversationRecord(db, task.conversationId)
  db.prepare('DELETE FROM tasks WHERE id = ?').run(taskId)
}

export function listTaskMessages(db: DatabaseSync, taskId: string): ChatMessage[] {
  const rows = db
    .prepare('SELECT * FROM task_messages WHERE task_id = ? ORDER BY created_at ASC, rowid ASC')
    .all(taskId) as unknown as TaskMessageRow[]
  return rows.map((row) => ({
    id: row.id,
    role: row.role,
    text: row.text,
    status: row.status,
    createdAt: row.created_at
  }))
}

/**
 * 侧栏预览只需要最后一条可展示的消息：用 LIMIT 1 直接取，不把整段历史读进内存。
 * 流式中的占位消息（status=streaming）不算，等这一轮结束再更新预览。
 */
export function lastTaskPreviewMessage(
  db: DatabaseSync,
  taskId: string
): ChatMessage | null {
  const row = db
    .prepare(
      `SELECT * FROM task_messages
       WHERE task_id = ? AND role <> 'system' AND status <> 'streaming' AND TRIM(text) <> ''
       ORDER BY created_at DESC, rowid DESC LIMIT 1`
    )
    .get(taskId) as unknown as TaskMessageRow | undefined
  if (!row) return null
  return {
    id: row.id,
    role: row.role,
    text: row.text,
    status: row.status,
    createdAt: row.created_at
  }
}

export function upsertTaskMessage(db: DatabaseSync, taskId: string, message: ChatMessage): void {
  db.prepare(
    `INSERT INTO task_messages (id, task_id, role, text, status, created_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       text = excluded.text,
       status = excluded.status,
       created_at = excluded.created_at`
  ).run(message.id, taskId, message.role, message.text, message.status, message.createdAt)
}

export function addTaskEvent(db: DatabaseSync, input: CreateTaskEventInput): TaskEventView {
  const id = `task-event-${randomUUID()}`
  const createdAt = nowIso()
  db.prepare(
    `INSERT INTO task_events
      (id, task_id, organization_id, kind, message, dispatcher_conversation_id,
       dispatcher_name, executor_name, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    id,
    input.taskId,
    input.organizationId,
    input.kind,
    requireText(input.message, '任务事件说明', 4000),
    input.dispatcherConversationId,
    input.dispatcherName,
    input.executorName,
    createdAt
  )
  return {
    id,
    taskId: input.taskId,
    organizationId: input.organizationId,
    kind: input.kind,
    message: input.message,
    dispatcherConversationId: input.dispatcherConversationId,
    dispatcherName: input.dispatcherName,
    executorName: input.executorName,
    createdAt
  }
}

export function listTaskEvents(db: DatabaseSync, limit = 80): TaskEventView[] {
  const rows = db
    .prepare('SELECT * FROM task_events ORDER BY created_at DESC LIMIT ?')
    .all(Math.max(1, Math.min(limit, 500))) as unknown as TaskEventRow[]
  return rows.map(rowToTaskEvent).reverse()
}

export function createArchiveRecord(
  db: DatabaseSync,
  input: CreateArchiveRecordInput
): ArchiveRecord {
  const task = requireTask(db, input.taskId)
  if (task.archiveId) throw new Error('该任务已经归档。')
  const id = `archive-${randomUUID()}`
  const now = nowIso()
  db.prepare(
    `INSERT INTO archives
      (id, task_id, organization_id, title, summary, file_path,
       archived_by_user, archived_by_bot_id, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    id,
    task.id,
    task.organizationId,
    requireText(input.title, '归档标题', 160),
    optionalText(input.summary, '归档摘要', 2000),
    requireText(input.filePath, '归档文件路径', 1000),
    input.archivedByUserId ? 1 : 0,
    input.archivedByBotId,
    now
  )
  db.prepare(
    'UPDATE tasks SET archive_id = ?, status = ?, archived_at = ?, updated_at = ? WHERE id = ?'
  ).run(id, 'archived', now, now, task.id)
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

export function countUnarchivedTasksForBot(db: DatabaseSync, botId: string): number {
  const count = db
    .prepare("SELECT COUNT(*) AS count FROM tasks WHERE executor_bot_id = ? AND status <> 'archived'")
    .get(botId) as { count: number }
  return count.count
}

function requireArchive(db: DatabaseSync, archiveId: string): ArchiveRecord {
  const archive = getArchive(db, archiveId)
  if (!archive) throw new Error('指定的归档不存在。')
  return archive
}