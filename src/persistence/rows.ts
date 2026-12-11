import type { ChatKind, ChatMessage } from '../shared/chat'
import type {
  ArchiveRecord,
  BotRecord,
  CustomPromptChapter,
  OrganizationRecord,
  SessionEventKind,
  SessionEventView,
  SessionRecord,
  SessionStatus
} from '../shared/organization'

export interface BotRow {
  id: string
  name: string
  initials: string
  title: string
  responsibilities: string
  system_prompt: string
  custom_chapters: string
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

export interface SessionRow {
  id: string
  organization_id: string
  chief_bot_id: string | null
  chief_name: string
  member_bot_id: string | null
  member_name: string
  title: string
  instructions: string
  status: SessionStatus
  conversation_id: string
  session_file: string | null
  rounds: number
  archive_id: string | null
  created_at: string
  updated_at: string
  closed_at: string | null
}

/** 会话消息与成员会话消息共用的行形状。 */
export interface MessageRow {
  id: string
  role: ChatMessage['role']
  text: string
  status: ChatMessage['status']
  /** 工具调用记录（已脱敏限长）。 */
  tools_json?: string | null
  /** 有序输出块（思考段不落库）；旧行为 NULL。 */
  parts_json?: string | null
  created_at: string
}

export interface SessionEventRow {
  id: string
  session_id: string
  organization_id: string
  kind: SessionEventKind
  message: string
  chief_conversation_id: string
  chief_name: string
  member_name: string
  created_at: string
}

export interface ArchiveRow {
  id: string
  session_id: string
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

export interface ConversationRecord {
  id: string
  kind: ChatKind
  organizationId: string | null
  sessionFile: string | null
  createdAt: string
  updatedAt: string
}

export function parseCustomChapters(raw: string | null | undefined): CustomPromptChapter[] {
  if (!raw || !raw.trim()) return []
  try {
    const parsed = JSON.parse(raw) as unknown
    if (!Array.isArray(parsed)) return []
    const chapters: CustomPromptChapter[] = []
    for (const item of parsed) {
      if (!item || typeof item !== 'object') continue
      const record = item as Record<string, unknown>
      const id = typeof record.id === 'string' ? record.id.trim() : ''
      const title = typeof record.title === 'string' ? record.title.trim() : ''
      const body = typeof record.body === 'string' ? record.body : ''
      if (!id || !title) continue
      chapters.push({ id, title, body })
    }
    return chapters
  } catch {
    return []
  }
}

export function rowToBot(row: BotRow): BotRecord {
  return {
    id: row.id,
    name: row.name,
    initials: row.initials,
    title: row.title,
    responsibilities: row.responsibilities,
    systemPrompt: row.system_prompt,
    customChapters: parseCustomChapters(row.custom_chapters),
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

export function rowToSession(row: SessionRow): SessionRecord {
  return {
    id: row.id,
    organizationId: row.organization_id,
    chiefBotId: row.chief_bot_id,
    chiefName: row.chief_name,
    memberBotId: row.member_bot_id,
    memberName: row.member_name,
    title: row.title,
    instructions: row.instructions,
    status: row.status,
    conversationId: row.conversation_id,
    sessionFile: row.session_file,
    rounds: row.rounds,
    archiveId: row.archive_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    closedAt: row.closed_at
  }
}

export function rowToSessionEvent(row: SessionEventRow): SessionEventView {
  return {
    id: row.id,
    sessionId: row.session_id,
    organizationId: row.organization_id,
    kind: row.kind,
    message: row.message,
    chiefConversationId: row.chief_conversation_id,
    chiefName: row.chief_name,
    memberName: row.member_name,
    createdAt: row.created_at
  }
}

export function rowToArchive(row: ArchiveRow): ArchiveRecord {
  return {
    id: row.id,
    sessionId: row.session_id,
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
