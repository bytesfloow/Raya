/**
 * 持久化层的外部契约：数据访问接口本身，以及门面与 store 之间的入参类型。
 * 这里只有类型，没有 SQL —— 实现见 index.ts 与各 store。
 */
import type { ChatKind, ChatMessage } from '../shared/chat'
import type {
  ArchiveRecord,
  BotRecord,
  CopyMemberInput,
  CopyOrganizationInput,
  CreateBotInput,
  CreateOrganizationInput,
  CustomPromptChapter,
  DeleteBotInput,
  DeleteMemberInput,
  DeleteOrganizationInput,
  MoveMemberInput,
  OrganizationView,
  PromptChapterRevision,
  SessionEventKind,
  SessionEventView,
  SessionRecord,
  SessionStatus,
  UpdateBotInput,
  UpdateOrganizationInput
} from '../shared/organization'
import type {
  PromptChapterActor,
  PromptChapterView
} from './organization-store'
import type { ConversationRecord } from './rows'

export interface CreateSessionRecordInput {
  /** 可选：会话 id 由上层生成，便于与会话对话 id 对齐。 */
  id?: string
  organizationId: string
  chiefBotId: string
  chiefName: string
  memberBotId: string
  memberName: string
  title: string
  instructions: string
  conversationId: string
}

export interface SessionRecordPatch {
  status?: SessionStatus
  sessionFile?: string | null
  archiveId?: string | null
  rounds?: number
  closedAt?: string | null
  title?: string
  instructions?: string
}

export interface CreateSessionEventInput {
  sessionId: string
  organizationId: string
  kind: SessionEventKind
  message: string
  chiefConversationId: string
  chiefName: string
  memberName: string
}

export interface CreateArchiveRecordInput {
  sessionId: string
  organizationId: string
  title: string
  summary: string
  filePath: string
  archivedByUserId: boolean
  archivedByBotId: string | null
}

export interface UpsertConversationInput {
  id: string
  kind: ChatKind
  organizationId: string | null
}

export interface PersistenceOpenResult {
  status: 'ready' | 'error'
  driver: string
  databasePath: string
  message: string
}

/** 技能可见关系：技能内容在磁盘上，这里只存「谁可以看到」。 */
export interface SkillGrantRecord {
  skillId: string
  botId: string
  createdAt: string
}

/**
 * 工具授权覆盖：只存与角色默认不同的项。
 * 没有记录时按工具目录的 defaultRoles 计算；有记录时以 granted 为准。
 */
export interface ToolGrantRecord {
  toolId: string
  botId: string
  granted: boolean
  updatedAt: string
}

export interface SnapshotBase {
  mainBot: BotRecord
  organizations: OrganizationView[]
  unassignedBots: BotRecord[]
  currentOrganizationId: string | null
  revision: number
}

export interface OrganizationRepository {
  readonly driver: string
  readonly databasePath: string
  open(): Promise<PersistenceOpenResult>
  close(): Promise<void>
  health(): PersistenceOpenResult
  getSnapshotBase(): SnapshotBase
  getBot(botId: string): BotRecord | null
  getOrganization(organizationId: string): OrganizationView | null
  listOrganizations(): OrganizationView[]
  getCurrentOrganizationId(): string | null
  setCurrentOrganization(organizationId: string): void
  /** 复用 app_state 保存不含密钥的模型设置 JSON。 */
  getAppStateValue(key: string): string | null
  setAppStateValue(key: string, value: string): void
  /** 删除 app_state 中的键；用于清理会话级调试快照等派生数据。 */
  deleteAppStateValue(key: string): void
  createBot(input: CreateBotInput): BotRecord
  updateBot(input: UpdateBotInput): BotRecord
  deleteBot(input: DeleteBotInput): void

  /* --------------------------- 提示词章节 --------------------------- */

  listPromptChapterViews(botId: string): PromptChapterView[]
  updateResponsibilitiesChapter(
    botId: string,
    body: string,
    actor: PromptChapterActor
  ): BotRecord
  addCustomPromptChapter(
    botId: string,
    input: { title: string; body: string },
    actor: PromptChapterActor
  ): { bot: BotRecord; chapter: CustomPromptChapter }
  updateCustomPromptChapter(
    botId: string,
    input: { chapterIdOrTitle: string; title?: string; body?: string },
    actor: PromptChapterActor
  ): { bot: BotRecord; chapter: CustomPromptChapter }
  deleteCustomPromptChapter(
    botId: string,
    chapterIdOrTitle: string,
    actor: PromptChapterActor
  ): BotRecord
  listPromptChapterRevisions(botId: string, limit?: number): PromptChapterRevision[]
  createOrganization(input: CreateOrganizationInput): OrganizationView
  updateOrganization(input: UpdateOrganizationInput): OrganizationView
  /** 普通成员跨团队移动；历史会话与归档按原团队保留。 */
  moveMember(input: MoveMemberInput): BotRecord
  /** 复制出一名全新成员（新 bot），不带走任何会话。 */
  copyMember(input: CopyMemberInput): BotRecord
  deleteMember(input: DeleteMemberInput): void
  /** 复制整个团队的编制；对话与会话不带走。 */
  copyOrganization(input: CopyOrganizationInput): OrganizationView
  deleteOrganization(input: DeleteOrganizationInput): void

  /* --------------------------- 成员会话 / 消息 / 归档 --------------------------- */

  listSessions(): SessionRecord[]
  getSession(sessionId: string): SessionRecord | null
  getSessionByConversation(conversationId: string): SessionRecord | null
  createSession(input: CreateSessionRecordInput): SessionRecord
  updateSession(sessionId: string, patch: SessionRecordPatch): SessionRecord
  /** 删除会话索引；关联消息 / 事件 / 归档由外键级联清理。 */
  deleteSession(sessionId: string): void
  listSessionMessages(sessionId: string): ChatMessage[]
  /** 会话的最后一条可展示消息（侧栏预览用，不加载整段历史）。 */
  lastSessionPreviewMessage(sessionId: string): ChatMessage | null
  upsertSessionMessage(sessionId: string, message: ChatMessage): void
  addSessionEvent(input: CreateSessionEventInput): SessionEventView
  listSessionEvents(limit?: number): SessionEventView[]
  createArchive(input: CreateArchiveRecordInput): ArchiveRecord
  getArchive(archiveId: string): ArchiveRecord | null
  listArchives(): ArchiveRecord[]

  upsertConversation(input: UpsertConversationInput): ConversationRecord
  getConversation(conversationId: string): ConversationRecord | null
  setConversationSessionFile(conversationId: string, sessionFile: string | null): void
  listConversationMessages(conversationId: string): ChatMessage[]
  /** 会话的最后一条可展示消息（侧栏预览用）。 */
  lastConversationPreviewMessage(conversationId: string): ChatMessage | null
  upsertConversationMessage(conversationId: string, message: ChatMessage): void
  clearConversationMessages(conversationId: string): void

  /* ------------------------------- 技能授权 ------------------------------- */

  listSkillGrants(): SkillGrantRecord[]
  /** 替换某个技能的全部授权；返回新增 / 移除的 bot id。 */
  setSkillGrants(skillId: string, botIds: Iterable<string>): { added: string[]; removed: string[] }
  /** 删除某个技能的全部授权；返回曾授权的 bot id。 */
  deleteSkillGrants(skillId: string): string[]
  /** 清理磁盘上已不存在的技能授权；返回受影响的 bot id。 */
  pruneSkillGrants(existingSkillIds: Iterable<string>): string[]

  /* ------------------------------- 工具授权 ------------------------------- */

  listToolGrants(): ToolGrantRecord[]
  /** 写入 bot 级工具覆盖；granted 为 null 时删除覆盖、回到角色默认。 */
  setToolGrant(toolId: string, botId: string, granted: boolean | null): void
  /** 清理目录里已不存在的工具覆盖；返回删除条数。 */
  pruneToolGrants(existingToolIds: Iterable<string>): number
}
