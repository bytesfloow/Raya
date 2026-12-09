/**
 * 团队与 bot 的共享数据模型。
 *
 * 设计约束（本轮必须保持）：
 * - 「系统管家」是 is_main 的独立 bot，不属于任何团队；
 * - 每个团队有且仅有一个 Chief；
 * - 一个 bot 在同一时间最多属于一个团队；
 * - 团队之间不能互相派发；只有 Chief 可向本团队任意成员派发。
 */
import type { ModelSettingsInput } from './model-settings'
import type {
  CreatePromptProfileInput,
  DeletePromptProfileInput,
  PromptProfileRecord,
  UpdatePromptProfileInput
} from './prompts'

export interface BotRecord {
  id: string
  name: string
  /** 头像缩写。 */
  initials: string
  title: string
  responsibilities: string
  /** 成员级补充指令；追加在角色模板与内置提示词之后，空字符串表示没有。 */
  systemPrompt: string
  /** 选用的角色模板；null 表示没有额外模板。 */
  promptProfileId: string | null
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
  | 'create_prompt_profile'
  | 'update_prompt_profile'
  | 'delete_prompt_profile'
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
  | { kind: 'create_prompt_profile'; input: CreatePromptProfileInput }
  | { kind: 'update_prompt_profile'; input: UpdatePromptProfileInput }
  | { kind: 'delete_prompt_profile'; input: DeletePromptProfileInput }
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
  /** 团队内任务会话的索引；正文与消息在 SQLite 中。 */
  tasks: TaskView[]
  /** 最近的任务事件（派发、汇报、归档），用于把进展折进 Chief 窗口。 */
  taskEvents: TaskEventView[]
  /** 归档索引；正文是 Markdown 文件。 */
  archives: ArchiveView[]
  /** 角色模板库；成员通过 promptProfileId 引用。 */
  promptProfiles: PromptProfileRecord[]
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

/* ------------------------------- 团队管理输入 ------------------------------- */

export interface NewBotDraft {
  name: string
  title?: string
  responsibilities: string
  /** 用户追加的补充指令；省略表示空。 */
  systemPrompt?: string
  /** 选用的角色模板；省略表示不设置。 */
  promptProfileId?: string | null
}

export interface CreateBotInput {
  name: string
  title?: string
  responsibilities: string
  systemPrompt?: string
  /** 选用的角色模板；省略表示不设置。 */
  promptProfileId?: string | null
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
  title?: string
  responsibilities?: string
  systemPrompt?: string
  /** 选用的角色模板；null 表示清除，省略表示不改。 */
  promptProfileId?: string | null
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
