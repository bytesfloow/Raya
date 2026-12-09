import type { ChatKind, ChatMessage } from '../shared/chat'
import type {
  ArchiveRecord,
  BotRecord,
  OrganizationRecord,
  TaskEventKind,
  TaskEventView,
  TaskRecord,
  TaskStatus
} from '../shared/organization'
import type { PromptProfileRecord, PromptProfileRole } from '../shared/prompts'

export interface BotRow {
  id: string
  name: string
  initials: string
  title: string
  responsibilities: string
  system_prompt: string
  prompt_profile_id: string | null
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
  /** 有序输出块（思考段不落库）；旧行为 NULL。 */
  parts_json?: string | null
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

export interface PromptProfileRow {
  id: string
  name: string
  description: string
  applies_to: PromptProfileRole
  mission: string
  responsibilities_json: string
  methods_json: string
  output_contract: string
  boundaries_json: string
  style: string
  created_at: string
  updated_at: string
}

export interface ConversationRow {
  id: string
  kind: ChatKind
  organization_id: string | null
  session_file: string | null
  created_at: string
  updated_at: string
}

export interface ConversationRecord {
  id: string
  kind: ChatKind
  organizationId: string | null
  sessionFile: string | null
  createdAt: string
  updatedAt: string
}

export function rowToBot(row: BotRow): BotRecord {
  return {
    id: row.id,
    name: row.name,
    initials: row.initials,
    title: row.title,
    responsibilities: row.responsibilities,
    systemPrompt: row.system_prompt,
    promptProfileId: row.prompt_profile_id,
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

function parseStringArray(raw: string): string[] {
  try {
    const value = JSON.parse(raw) as unknown
    if (!Array.isArray(value)) return []
    return value.filter((item): item is string => typeof item === 'string' && item.length > 0)
  } catch {
    return []
  }
}

export function rowToPromptProfile(row: PromptProfileRow): PromptProfileRecord {
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    appliesTo: row.applies_to,
    mission: row.mission,
    responsibilities: parseStringArray(row.responsibilities_json),
    methods: parseStringArray(row.methods_json),
    outputContract: row.output_contract,
    boundaries: parseStringArray(row.boundaries_json),
    style: row.style,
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
