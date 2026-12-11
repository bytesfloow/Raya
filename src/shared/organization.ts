/**
 * 团队与 bot 的共享数据模型。
 *
 * 设计约束（本轮必须保持）：
 * - 「系统管家」是 is_main 的独立 bot，不属于任何团队；
 * - 每个团队有且仅有一个 Chief；
 * - 一个 bot 在同一时间最多属于一个团队；
 * - 团队之间不能互相开启会话；只有幕僚长可与本团队任意成员开启会话。
 */
import type { ModelSettingsInput } from './model-settings'

/** 智能体可编辑的自定义提示词章节。 */
export interface CustomPromptChapter {
  id: string
  /** 章节标题，由添加者自定。 */
  title: string
  body: string
}

/** 章节修改记录：谁、何时、对哪个智能体、哪个章节、做了什么。 */
export type PromptChapterRevisionAction = 'add' | 'update' | 'delete'

export interface PromptChapterRevision {
  id: string
  botId: string
  organizationId: string | null
  actorBotId: string | null
  actorName: string
  chapterId: string
  chapterTitle: string
  action: PromptChapterRevisionAction
  beforeBody: string | null
  afterBody: string | null
  createdAt: string
}

export interface BotRecord {
  id: string
  name: string
  /** 头像缩写。 */
  initials: string
  /** 简介（原岗位 / 职位字段）；自动注入身份段，不算可编辑章节。 */
  title: string
  /** 默认章节「职责」的正文；创建时填写，之后由幕僚长维护。 */
  responsibilities: string
  /**
   * 旧版补充指令字段。已迁移到 customChapters；新写入应为空，
   * 读取时仅作迁移兼容。
   */
  systemPrompt: string
  /** 自定义提示词章节（可多个，标题自定）。 */
  customChapters: CustomPromptChapter[]
  /** 所属团队；系统管家与未分配 bot 为 null。 */
  organizationId: string | null
  isChief: boolean
  /** 系统管家：不属于任何团队，不可删除、不可复制。 */
  isMain: boolean
  /** ISO 8601。 */
  createdAt: string
  updatedAt: string
}

export interface OrganizationRecord {
  id: string
  name: string
  description: string
  /** 内置团队：不可删除、不可切换为当前团队。 */
  isSystem: boolean
  isDefault: boolean
  createdAt: string
  updatedAt: string
}

export interface OrganizationView extends OrganizationRecord {
  /** 该团队内的全部 bot（含 Chief）。 */
  bots: BotRecord[]
}

export type SystemActionKind =
  | 'create_bot'
  | 'update_bot'
  | 'delete_bot'
  | 'create_organization'
  | 'update_organization'
  | 'move_member'
  | 'copy_member'
  | 'delete_member'
  | 'copy_organization'
  | 'delete_organization'
  | 'model_settings'

export type SystemAction =
  | { kind: 'create_bot'; input: CreateBotInput }
  | { kind: 'update_bot'; input: UpdateBotInput }
  | { kind: 'delete_bot'; input: DeleteBotInput }
  | { kind: 'create_organization'; input: CreateOrganizationInput }
  | { kind: 'update_organization'; input: UpdateOrganizationInput }
  | { kind: 'move_member'; input: MoveMemberInput }
  | { kind: 'copy_member'; input: CopyMemberInput }
  | { kind: 'delete_member'; input: DeleteMemberInput }
  | { kind: 'copy_organization'; input: CopyOrganizationInput }
  | { kind: 'delete_organization'; input: DeleteOrganizationInput }
  | { kind: 'model_settings'; input: ModelSettingsInput }

export interface StorageInfo {
  driver: 'node:sqlite'
  status: 'ready' | 'error'
  databasePath: string
  message: string
}

export interface OrganizationSnapshot {
  mainBot: BotRecord
  organizations: OrganizationView[]
  /** 不属于任何团队的普通 bot（Main bot 除外）。 */
  unassignedBots: BotRecord[]
  currentOrganizationId: string | null
  /** 团队内成员会话的索引；正文与消息在 SQLite 中。 */
  sessions: SessionView[]
  /** 最近的会话事件（开启、发消息、关闭、失败），用于把进展折进幕僚长窗口。 */
  sessionEvents: SessionEventView[]
  /** 归档索引；正文是 Markdown 文件。 */
  archives: ArchiveView[]
  /**
   * 上次活动会话（只存服务端可验证的 id）：团队 Chief 为 `chief:<orgId>`。
   * 目标已删除时回落到当前团队 Chief；没有业务团队时为 null。
   */
  activeConversationId: string | null
  storage: StorageInfo
  /** 数据版本，便于界面判断是否需要重新拉取。 */
  revision: number
  updatedAt: string
}

/* ------------------------------- 成员会话 ------------------------------- */

/**
 * 会话状态：开启（进行中）、已关闭（已归档）、失败（启动或生成出错）。
 * 关闭会话即归档上下文；同一成员下次开会话是全新上下文。
 */
export type SessionStatus = 'open' | 'closed' | 'failed'

export interface SessionRecord {
  id: string
  organizationId: string
  /** 开启会话的幕僚长。 */
  chiefBotId: string | null
  chiefName: string
  /** 执行任务的成员；成员被删除后为空。 */
  memberBotId: string | null
  memberName: string
  title: string
  instructions: string
  status: SessionStatus
  /** `session:<sessionId>`，与 ChatSessionState.conversationId 对齐。 */
  conversationId: string
  /** 会话的 PI JSONL 文件；用于重启后恢复上下文。 */
  sessionFile: string | null
  /** 已完成的轮次：幕僚长发一条消息、成员完成一次回复算一轮。 */
  rounds: number
  archiveId: string | null
  createdAt: string
  updatedAt: string
  closedAt: string | null
}

export interface SessionView extends SessionRecord {
  organizationName: string
}

export type SessionEventKind = 'opened' | 'message' | 'closed' | 'failed'

export interface SessionEventView {
  id: string
  sessionId: string
  organizationId: string
  kind: SessionEventKind
  message: string
  /** 事件所属的幕僚长会话，用于判断折进哪个窗口。 */
  chiefConversationId: string
  chiefName: string
  memberName: string
  createdAt: string
}

export interface ArchiveRecord {
  id: string
  sessionId: string
  organizationId: string
  title: string
  summary: string
  /** Markdown 正文的绝对路径；SQLite 只存索引。 */
  filePath: string
  archivedByUserId: boolean
  archivedByBotId: string | null
  createdAt: string
}

export interface ArchiveView extends ArchiveRecord {
  organizationName: string
  chiefName: string
  memberName: string
}

export interface ArchiveDetail extends ArchiveView {
  content: string
}

/* ------------------------------- 团队管理输入 ------------------------------- */

export interface NewBotDraft {
  name: string
  /** 简介；省略时按角色给默认值。 */
  title?: string
  responsibilities: string
  /** 创建时可附带的自定义章节。 */
  customChapters?: Array<{ title: string; body: string }>
  /**
   * @deprecated 创建时若仍传入，会转成一个名为「补充说明」的自定义章节。
   */
  systemPrompt?: string
}

export interface CreateBotInput {
  name: string
  /** 简介。 */
  title?: string
  responsibilities: string
  customChapters?: Array<{ title: string; body: string }>
  /**
   * @deprecated 创建时若仍传入，会转成一个名为「补充说明」的自定义章节。
   */
  systemPrompt?: string
  /** 仅系统管家创建接口使用：设置该成员最终可用的工具集合。 */
  toolIds?: string[]
  /** 仅系统管家创建接口使用：设置该成员可见的技能集合。 */
  skillIds?: string[]
  /** 省略表示当前团队；显式 null 表示创建一个未分配 bot。 */
  organizationId?: string | null
}

export interface UpdateBotInput {
  botId: string
  name?: string
  /** 简介。 */
  title?: string
  /**
   * 职责。系统管家创建后不应再通过此字段改提示词；
   * 幕僚长改章节走专用仓库方法。
   */
  responsibilities?: string
  /**
   * @deprecated 提示词章节改由 customChapters / 幕僚长工具维护。
   */
  systemPrompt?: string
  customChapters?: CustomPromptChapter[]
  /** 仅系统管家编辑接口使用：设置该成员最终可用的工具集合。 */
  toolIds?: string[]
  /** 仅系统管家编辑接口使用：设置该成员可见的技能集合。 */
  skillIds?: string[]
  /**
   * 仅支持「未分配 → 某团队」或「某团队 → 未分配」。
   * 跨团队移动本轮不实现，仓库层会拒绝。
   */
  organizationId?: string | null
}

export interface DeleteBotInput {
  botId: string
  reason?: string
}

export interface CreateOrganizationInput {
  name: string
  description?: string
  /** 指定已有 bot 作为 Chief；与 newChief 二选一。 */
  existingChiefBotId?: string
  /** 新建一个 bot 作为 Chief；与 existingChiefBotId 二选一。 */
  newChief?: NewBotDraft
  /** 新建的普通成员。 */
  newMembers?: NewBotDraft[]
  /** 已有但未分配团队的普通 bot id。 */
  existingMemberBotIds?: string[]
}

export interface UpdateOrganizationInput {
  organizationId: string
  name?: string
  description?: string
  /** 必须是当前团队成员。 */
  chiefBotId?: string
  /** 把未分配 bot 纳入团队。 */
  addMemberBotIds?: string[]
  /** 把普通成员移出团队（Chief 不能直接移出）。 */
  removeMemberBotIds?: string[]
}

/* --------------------------- 本轮成员 / 团队管理 --------------------------- */

export interface MoveMemberInput {
  botId: string
  /** 目标团队；不能是当前团队。 */
  toOrganizationId: string
}

export interface CopyMemberInput {
  botId: string
  toOrganizationId: string
  /** 新成员名称；目标团队内必须唯一。 */
  name: string
}

export interface DeleteMemberInput {
  botId: string
  reason?: string
}

export interface CopyOrganizationInput {
  organizationId: string
  name: string
}

export interface DeleteOrganizationInput {
  organizationId: string
}

/** 变更生效后写入 Chief / Main bot 会话的居中系统通知。 */
export interface SystemNotice {
  conversationId: string
  text: string
}
