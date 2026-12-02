/**
 * 团队与 bot 的共享数据模型。
 *
 * 设计约束（本轮必须保持）：
 * - 系统团队（isSystem）有且只有一个，其 Chief 就是 is_main 的「系统首席」；
 * - 每个团队有且仅有一个 Chief；
 * - 一个 bot 在同一时间最多属于一个团队；
 * - 团队之间不能互相派发；只有 Chief 可向本团队任意成员派发。
 */
import type { ModelSettingsInput } from './model-settings'
import type { AppBindingInput, GrantAppInput, RevokeAppInput } from './apps'

/** 系统团队里的管理员分工；普通团队成员为 null。 */
export type SystemRole = 'provider_admin' | 'tool_admin' | 'org_admin'

export const SYSTEM_ROLES: readonly SystemRole[] = ['provider_admin', 'tool_admin', 'org_admin']

export interface BotRecord {
  id: string
  name: string
  /** 头像缩写。 */
  initials: string
  title: string
  responsibilities: string
  /** 所属团队；未分配 bot 与「应用开发」为 null。 */
  organizationId: string | null
  isChief: boolean
  /** 系统团队的首席：不可删除、不可移出团队、不可更换。 */
  isMain: boolean
  /** 系统管理员分工；只有系统团队成员才有值。 */
  systemRole: SystemRole | null
  /** ISO 8601。 */
  createdAt: string
  updatedAt: string
}

export interface OrganizationRecord {
  id: string
  name: string
  description: string
  /** 系统团队：全库唯一，不可删除。 */
  isSystem: boolean
  isDefault: boolean
  createdAt: string
  updatedAt: string
}

export interface OrganizationView extends OrganizationRecord {
  /** 该团队内的全部 bot（含 Chief）。 */
  bots: BotRecord[]
}

export type ProposalKind =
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
  | 'grant_app'
  | 'revoke_app'
  | 'create_app'
  | 'update_app'

export type ProposalStatus = 'pending' | 'applied' | 'rejected' | 'failed' | 'cancelled'

export interface ProposalChange {
  label: string
  /** 变更前；新建类变更为空。 */
  before?: string | null
  after: string
}

export interface ProposalView {
  id: string
  /** 卡片所属（展示）会话：卡片就渲染在这个会话窗口里。 */
  conversationId: string
  kind: ProposalKind
  /** 确认卡片标题，例如「创建 Bot：数据管家」。 */
  title: string
  /** 一句话说明会改什么。 */
  summary: string
  changes: ProposalChange[]
  warnings: string[]
  status: ProposalStatus
  createdAt: string
  resolvedAt: string | null
  /** 确认 / 拒绝后的结果说明。 */
  resultText: string | null
  /**
   * 确认执行失败的提案可以用同一个 id 再次 confirm（重新校验后执行），不会新建提案；
   * 界面据此显示「重试」。不可重试的失败（例如重启后缺少密钥载荷）为 false。
   */
  retryable: boolean
}

export interface StorageInfo {
  driver: 'node:sqlite'
  status: 'ready' | 'error'
  databasePath: string
  message: string
}

export interface OrganizationSnapshot {
  mainBot: BotRecord
  /** 系统级「应用开发」bot；不属于任何团队，不能复制、移动或删除。 */
  appDevBot: BotRecord
  organizations: OrganizationView[]
  /** 不属于任何团队的普通 bot（Main bot 除外）。 */
  unassignedBots: BotRecord[]
  currentOrganizationId: string | null
  /** 当前等待用户确认的变更；每条会话最多一张，不同会话可并存。 */
  pendingProposals: ProposalView[]
  /** 最近已确认 / 拒绝 / 失败的变更，最新在前。 */
  recentProposals: ProposalView[]
  /** 团队内任务会话的索引；正文与消息在 SQLite 中。 */
  tasks: TaskView[]
  /** 最近的任务事件（派发、汇报、归档），用于把进展折进 Chief 窗口。 */
  taskEvents: TaskEventView[]
  /** 归档索引；正文是 Markdown 文件。 */
  archives: ArchiveView[]
  /**
   * 上次活动会话（只存服务端可验证的 id）：团队 Chief 为 `chief:<orgId>`，
   * 直达会话为 `task:<taskId>`。目标已删除时回落到当前团队 Chief；没有业务团队时为 null。
   */
  activeConversationId: string | null
  storage: StorageInfo
  /** 数据版本，便于界面判断是否需要重新拉取。 */
  revision: number
  updatedAt: string
}

/* ------------------------------- 任务与会话 ------------------------------- */

export type TaskStatus = 'dispatched' | 'working' | 'reported' | 'archived' | 'failed'

export type TaskDispatcherKind = 'user' | 'bot'

export interface TaskRecord {
  id: string
  organizationId: string
  /** 派发这个任务的父任务；顶层任务为空。 */
  parentTaskId: string | null
  dispatcherKind: TaskDispatcherKind
  /** 人类派发者为 null。 */
  dispatcherBotId: string | null
  dispatcherName: string
  executorBotId: string | null
  executorName: string
  title: string
  instructions: string
  status: TaskStatus
  /** `task:<taskId>`，与 ChatSessionState.conversationId 对齐。 */
  conversationId: string
  /** 任务会话的 PI JSONL 文件；用于重启后恢复上下文。 */
  sessionFile: string | null
  archiveId: string | null
  createdAt: string
  updatedAt: string
  reportedAt: string | null
  archivedAt: string | null
}

export interface TaskView extends TaskRecord {
  organizationName: string
  /** 用户是派发者，界面可以打开这个任务会话。 */
  canOpen: boolean
  /** 用户是派发者，界面可以代为归档。 */
  canArchiveByUser: boolean
  /** 已汇报但尚未归档，界面显示归档提醒。 */
  archiveReminder: boolean
  /** 执行者已被删除（或不再属于该团队）：直达会话已失效，不能进入或发消息。 */
  orphaned: boolean
}

export type TaskEventKind = 'dispatched' | 'working' | 'reported' | 'archived' | 'failed' | 'user_archived'

export interface TaskEventView {
  id: string
  taskId: string
  organizationId: string
  kind: TaskEventKind
  message: string
  /** 事件所属的派发者会话，用于判断折进哪个窗口。 */
  dispatcherConversationId: string
  dispatcherName: string
  executorName: string
  createdAt: string
}

export interface ArchiveRecord {
  id: string
  taskId: string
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
  executorName: string
  dispatcherName: string
  taskStatus: TaskStatus
}

export interface ArchiveDetail extends ArchiveView {
  content: string
}

export interface StartTaskInput {
  organizationId: string
  executorBotId: string
  title?: string
  /** 用户直达对话可以不写说明，直接进入空会话由用户后续发言。 */
  instructions: string
  /** 仅用于验证：用户作为派发者只能新开会话，传入已有任务应被拒绝。 */
  appendToTaskId?: string
}

/* ------------------------------- 团队管理输入 ------------------------------- */

export interface NewBotDraft {
  name: string
  title?: string
  responsibilities: string
}

export interface CreateBotInput {
  name: string
  title?: string
  responsibilities: string
  /** 省略表示当前团队；显式 null 表示创建一个未分配 bot。 */
  organizationId?: string | null
}

export interface UpdateBotInput {
  botId: string
  name?: string
  title?: string
  responsibilities?: string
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

/** 确认后写入 Chief / Main bot 会话的居中系统通知。 */
export interface SystemNotice {
  conversationId: string
  text: string
}

/** 界面与 Main bot 共用的待确认变更载荷。 */
export type ProposalPayload =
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
  | { kind: 'grant_app'; input: GrantAppInput }
  | { kind: 'revoke_app'; input: RevokeAppInput }
  | { kind: 'create_app'; input: AppBindingInput }
  | { kind: 'update_app'; input: AppBindingInput }
