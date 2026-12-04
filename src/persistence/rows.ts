import type { AppRecord, AppRegistrationRecord } from '../shared/apps'
import type { ChatKind, ChatMessage } from '../shared/chat'
import type {
  ArchiveRecord,
  BotRecord,
  OrganizationRecord,
  ProposalChange,
  ProposalKind,
  ProposalStatus,
  TaskEventKind,
  TaskEventView,
  TaskRecord,
  TaskStatus
} from '../shared/organization'

export interface BotRow {
  id: string
  name: string
  initials: string
  title: string
  responsibilities: string
  organization_id: string | null
  is_chief: number
  is_main: number
  created_at: string
  updated_at: string
}

export interface OrganizationRow {
  id: string
  name: string
  description: string
  is_default: number
  is_system: number
  created_at: string
  updated_at: string
}

export interface TaskRow {
  id: string
  organization_id: string
  parent_task_id: string | null
  dispatcher_kind: 'user' | 'bot'
  dispatcher_bot_id: string | null
  dispatcher_name: string
  executor_bot_id: string | null
  executor_name: string
  title: string
  instructions: string
  status: TaskStatus
  conversation_id: string
  session_file: string | null
  archive_id: string | null
  created_at: string
  updated_at: string
  reported_at: string | null
  archived_at: string | null
}

export interface TaskMessageRow {
  id: string
  task_id: string
  role: ChatMessage['role']
  text: string
  status: ChatMessage['status']
  /** 只有 conversation_messages 有这一列：工具调用记录（已脱敏限长）。 */
  tools_json?: string | null
  created_at: string
}

export interface TaskEventRow {
  id: string
  task_id: string
  organization_id: string
  kind: TaskEventKind
  message: string
  dispatcher_conversation_id: string
  dispatcher_name: string
  executor_name: string
  created_at: string
}

export interface ArchiveRow {
  id: string
  task_id: string
  organization_id: string
  title: string
  summary: string
  file_path: string
  archived_by_user: number
  archived_by_bot_id: string | null
  created_at: string
}

export interface ConversationRow {
  id: string
  kind: ChatKind
  organization_id: string | null
  session_file: string | null
  created_at: string
  updated_at: string
}

export interface AppRow {
  id: string
  command: string
  name: string
  description: string
  kind: AppRecord['kind']
  status: AppRecord['status']
  entry: string
  version: string
  created_at: string
  updated_at: string
}

export interface AppRegistrationRow {
  app_id: string
  bot_id: string
  status: AppRegistrationRecord['status']
  granted_at: string
  granted_by: string
  revoked_at: string | null
  revoked_by: string | null
}

export interface ProposalRow {
  id: string
  conversation_id: string
  kind: ProposalKind
  title: string
  summary: string
  changes_json: string
  warnings_json: string
  payload_json: string
  status: ProposalStatus
  created_at: string
  resolved_at: string | null
  result_text: string | null
  confirm_text: string | null
  has_secret: number
}

export interface ConversationRecord {
  id: string
  kind: ChatKind
  organizationId: string | null
  sessionFile: string | null
  createdAt: string
  updatedAt: string
}

export interface ProposalRecord {
  id: string
  conversationId: string
  kind: ProposalKind
  title: string
  summary: string
  changes: ProposalChange[]
  warnings: string[]
  payloadJson: string
  status: ProposalStatus
  createdAt: string
  resolvedAt: string | null
  resultText: string | null
  /** 不可逆变更的二次确认短语；为空表示不需要。 */
  confirmText: string | null
  /** 落盘前载荷里是否带过密钥（密钥本身不写盘）。 */
  hasSecret: boolean
}

export function rowToBot(row: BotRow): BotRecord {
  return {
    id: row.id,
    name: row.name,
    initials: row.initials,
    title: row.title,
    responsibilities: row.responsibilities,
    organizationId: row.organization_id,
    isChief: row.is_chief === 1,
    isMain: row.is_main === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  }
}

export function rowToOrganization(row: OrganizationRow): OrganizationRecord {
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    isSystem: row.is_system === 1,
    isDefault: row.is_default === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  }
}

export function rowToTask(row: TaskRow): TaskRecord {
  return {
    id: row.id,
    organizationId: row.organization_id,
    parentTaskId: row.parent_task_id,
    dispatcherKind: row.dispatcher_kind,
    dispatcherBotId: row.dispatcher_bot_id,
    dispatcherName: row.dispatcher_name,
    executorBotId: row.executor_bot_id,
    executorName: row.executor_name,
    title: row.title,
    instructions: row.instructions,
    status: row.status,
    conversationId: row.conversation_id,
    sessionFile: row.session_file,
    archiveId: row.archive_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    reportedAt: row.reported_at,
    archivedAt: row.archived_at
  }
}

export function rowToTaskEvent(row: TaskEventRow): TaskEventView {
  return {
    id: row.id,
    taskId: row.task_id,
    organizationId: row.organization_id,
    kind: row.kind,
    message: row.message,
    dispatcherConversationId: row.dispatcher_conversation_id,
    dispatcherName: row.dispatcher_name,
    executorName: row.executor_name,
    createdAt: row.created_at
  }
}

export function rowToArchive(row: ArchiveRow): ArchiveRecord {
  return {
    id: row.id,
    taskId: row.task_id,
    organizationId: row.organization_id,
    title: row.title,
    summary: row.summary,
    filePath: row.file_path,
    archivedByUserId: row.archived_by_user === 1,
    archivedByBotId: row.archived_by_bot_id,
    createdAt: row.created_at
  }
}

export function parseJsonArray<T>(raw: string, _label: string): T[] {
  try {
    const value = JSON.parse(raw) as unknown
    return Array.isArray(value) ? (value as T[]) : []
  } catch {
    return []
  }
}

export function rowToProposal(row: ProposalRow): ProposalRecord {
  return {
    id: row.id,
    conversationId: row.conversation_id,
    kind: row.kind,
    title: row.title,
    summary: row.summary,
    changes: parseJsonArray<ProposalChange>(row.changes_json, '确认卡片变更列表'),
    warnings: parseJsonArray<string>(row.warnings_json, '确认卡片提示'),
    payloadJson: row.payload_json,
    status: row.status,
    createdAt: row.created_at,
    resolvedAt: row.resolved_at,
    resultText: row.result_text,
    confirmText: row.confirm_text ?? null,
    hasSecret: row.has_secret === 1
  }
}

export function rowToApp(row: AppRow): AppRecord {
  return {
    id: row.id,
    command: row.command,
    name: row.name,
    description: row.description,
    kind: row.kind,
    status: row.status,
    entry: row.entry,
    version: row.version,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  }
}

export function rowToAppRegistration(row: AppRegistrationRow): AppRegistrationRecord {
  return {
    appId: row.app_id,
    botId: row.bot_id,
    status: row.status,
    grantedAt: row.granted_at,
    grantedBy: row.granted_by,
    revokedAt: row.revoked_at,
    revokedBy: row.revoked_by
  }
}

export function rowToConversation(row: ConversationRow): ConversationRecord {
  return {
    id: row.id,
    kind: row.kind,
    organizationId: row.organization_id,
    sessionFile: row.session_file,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  }
}
