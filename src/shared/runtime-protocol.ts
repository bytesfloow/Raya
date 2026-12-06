/**
 * 主进程 <-> utilityProcess(runtime) 的消息协议。
 *
 * 本轮升级为多会话 + 团队管理：
 * - chat-*：Main bot 与各团队 Chief 的会话控制；
 * - org-*：团队快照、当前团队、系统变更的直接执行。
 * 消息只使用可结构化克隆的普通对象，不依赖 PI SDK 或 Electron 类型。
 */
import type {
  ChatMessagePart,
  ChatSessionPreview,
  ChatSessionState,
  ChatToolCall,
  TaskConversationView
} from './chat'
import type {
  ArchiveDetail,
  OrganizationSnapshot,
  SystemAction
} from './organization'
import type {
  ListWorkspaceInput,
  ReadWorkspaceFileInput,
  WorkspaceFileResult,
  WorkspaceListResult
} from './workspace'
import type {
  ModelBlockInfo,
  ModelCatalogView,
  ModelSettingsOperation,
  ModelSettingsView
} from './model-settings'
import type { AppAdminView, DeleteAppResult } from './apps'
import type { GeneralSettingsView } from './general-settings'
import type { ChatDebugSnapshot } from './debug'
import type {
  SkillDetail,
  SkillVisibilityResult,
  SkillRefreshResult,
  SkillSummary,
  SkillUploadPreview,
  SkillUploadResult
} from './skills'
import type { VaultAgentEntry, VaultRequestInspection } from './vault'

/**
 * 10：用户只能与团队 Chief 对话，移除用户–成员直达任务（task-start / archive / delete）；
 * 执行者的任务会话只保留只读查看。
 * 11：新增保险库解析 / 列表请求。
 * 12：新增技能管理请求。
 * 14：聊天增量携带 partId，并新增有序输出块 chat-part 事件。
 * 15：新增工具包按 bot 设置授权对象的请求。
 * 16：新增保险库填写卡片的挂起请求与结果回执。
 * 新主进程与旧 runtime 在握手时直接报版本不匹配，避免入口消失但旧后端仍接受创建请求。
 */
export const RUNTIME_PROTOCOL_VERSION = 16

export interface PingRequest {
  type: 'ping'
  requestId: string
  sentAt: number
}

export interface PongResponse {
  type: 'pong'
  requestId: string
  /** 主进程发送时间，原样带回，便于计算往返延迟。 */
  sentAt: number
  /** runtime 收到 ping 的时间（Date.now）。 */
  receivedAt: number
  protocolVersion: number
  runtimeVersion: string
  pid: number
  uptimeMs: number
}

export interface RuntimeReadyMessage {
  type: 'runtime-ready'
  protocolVersion: number
  runtimeVersion: string
  pid: number
  startedAt: number
  storageDriver: string
  storageStatus: 'ready' | 'error'
  storageMessage: string
}

export interface ChatGetStateRequest {
  type: 'chat-get-state'
  requestId: string
  conversationId: string
}

/** 侧栏预览：一次请求拿多会话的摘要，不创建会话、不写活动会话。 */
export interface ChatGetPreviewsRequest {
  type: 'chat-get-previews'
  requestId: string
  conversationIds: string[]
}

/**
 * 显式用户导航：只有这个请求会写「上次活动会话」。
 * 侧栏预览、启动预热、后台读取一律不写 —— 否则多会话时会被最后返回的预览抢走。
 */
export interface ChatSetActiveRequest {
  type: 'chat-set-active'
  requestId: string
  conversationId: string
}

export interface ChatSendRequest {
  type: 'chat-send'
  requestId: string
  conversationId: string
  text: string
}

export interface ChatCancelRequest {
  type: 'chat-cancel'
  requestId: string
  conversationId: string
}

export interface ChatNewRequest {
  type: 'chat-new'
  requestId: string
  conversationId: string
}

/** 读取会话最后一轮的调试快照；没有快照时返回 null。 */
export interface ChatGetDebugSnapshotRequest {
  type: 'chat-get-debug-snapshot'
  requestId: string
  conversationId: string
}

export interface OrgGetSnapshotRequest {
  type: 'org-get-snapshot'
  requestId: string
}

export interface OrgSetCurrentRequest {
  type: 'org-set-current'
  requestId: string
  organizationId: string
}

/** 界面发起系统变更：校验与落库都在运行时服务里完成。 */
export interface OrgApplyRequest {
  type: 'org-apply'
  requestId: string
  action: SystemAction
}

export interface TaskGetArchiveRequest {
  type: 'task-get-archive'
  requestId: string
  archiveId: string
}

export interface TaskListWorkspaceRequest {
  type: 'task-list-workspace'
  requestId: string
  input: ListWorkspaceInput
}

export interface TaskReadWorkspaceFileRequest {
  type: 'task-read-workspace-file'
  requestId: string
  input: ReadWorkspaceFileInput
}

export interface TaskGetConversationRequest {
  type: 'task-get-conversation'
  requestId: string
  organizationId: string
  taskId: string
}

/** 通用设置：与模型目录无关，模型读取失败时也要能打开。 */
export interface SettingsGetGeneralRequest {
  type: 'settings-get-general'
  requestId: string
}

export interface SettingsSetDebugModeRequest {
  type: 'settings-set-debug-mode'
  requestId: string
  debugMode: boolean
}

/** 设置页只读读取本机 PI 模型目录 / 当前设置，绝不返回密钥明文。 */
export interface SettingsGetCatalogRequest {
  type: 'settings-get-catalog'
  requestId: string
}

export interface SettingsGetModelRequest {
  type: 'settings-get-model'
  requestId: string
}

/** UI 校验后立即生效；与 Main bot 确认后走同一个 ModelSettingsService.applyOperation。 */
export interface SettingsApplyOperationRequest {
  type: 'settings-apply-operation'
  requestId: string
  operation: ModelSettingsOperation
}

/** 取消预选 / 移除供应商前的只读拦截检查；不写任何状态。 */
export interface SettingsCheckBlockRequest {
  type: 'settings-check-block'
  requestId: string
  kind: 'uncheck' | 'remove'
  providerId: string
  modelId?: string
}

/** 设置页工具包列表：内置工具包 + 已绑定自定义工具包。 */
export interface AppsListRequest {
  type: 'apps-list'
  requestId: string
}

/** 设置页删除自定义工具包；内置工具包在服务层拒绝。 */
export interface AppsDeleteRequest {
  type: 'apps-delete'
  requestId: string
  appId: string
}

/** 一次性替换某个工具包的授权对象；内置工具包在服务层拒绝。 */
export interface AppsSetGrantsRequest {
  type: 'apps-set-grants'
  requestId: string
  appId: string
  botIds: string[]
}

/* ------------------------------- 技能管理 ------------------------------- */

export interface SkillsListRequest {
  type: 'skills-list'
  requestId: string
}

export interface SkillsDetailRequest {
  type: 'skills-detail'
  requestId: string
  skillId: string
}

/** 上传前只读解析：只读源目录，不复制、不落库。 */
export interface SkillsInspectUploadRequest {
  type: 'skills-inspect-upload'
  requestId: string
  sourceDir: string
}

export interface SkillsUploadRequest {
  type: 'skills-upload'
  requestId: string
  sourceDir: string
  overwrite: boolean
}

export interface SkillsRefreshRequest {
  type: 'skills-refresh'
  requestId: string
}

export interface SkillsSetVisibilityRequest {
  type: 'skills-set-visibility'
  requestId: string
  skillId: string
  botIds: string[]
}

export interface SkillsDeleteRequest {
  type: 'skills-delete'
  requestId: string
  skillId: string
}

/** 对 skills-* 请求的统一应答。 */
export interface SkillsAckMessage {
  type: 'skills-ack'
  requestId: string
  ok: boolean
  error?: string
  skills?: SkillSummary[]
  builtinRootAvailable?: boolean
  detail?: SkillDetail
  preview?: SkillUploadPreview
  upload?: SkillUploadResult
  refresh?: SkillRefreshResult
  visibility?: SkillVisibilityResult
}

/** 保险库：runtime 只报条目名，主进程校验授权并返回本次要用的值。 */
export interface VaultListRequest {
  type: 'vault-list'
  requestId: string
  botId: string
  organizationId: string | null
}

export interface VaultResolveRequest {
  type: 'vault-resolve'
  requestId: string
  botId: string
  organizationId: string | null
  conversationId: string
  names: string[]
}

/** `vault request` 出卡片前检查条目是否存在、可用、当前授权。 */
export interface VaultInspectRequest {
  type: 'vault-inspect'
  requestId: string
  botId: string
  organizationId: string | null
  name: string
}

/** 运行时确认可以出卡片后，把待处理请求登记到主进程。 */
export interface VaultRequestOpenRequest {
  type: 'vault-request-open'
  requestId: string
  conversationId: string
  botId: string
  organizationId: string | null
  name: string
  description: string
  /** 已有可用条目时必须为 true，主进程会再次校验。 */
  rotate: boolean
  /** ISO 8601；主进程按它清理过期记录。 */
  expiresAt: string
}

/** 超时 / 取消 / 会话关闭时清理主进程的待处理记录。 */
export interface VaultRequestCloseRequest {
  type: 'vault-request-close'
  requestId: string
}

/** 主进程写库完成后回执给运行时；运行时据此更新卡片并唤醒挂起的 CLI。 */
export interface VaultRequestResultMessage {
  type: 'vault-request-result'
  requestId: string
  ok: boolean
  state: 'submitted' | 'cancelled' | 'expired'
  name?: string
  created?: boolean
  error?: string
}

/** 供应商密钥卡片提交：值经主进程转给运行时，由运行时写模型密钥存储。 */
export interface ProviderKeySubmitRequest {
  type: 'provider-key-submit'
  /** 本次主进程 → 运行时调用的回执标识。 */
  requestId: string
  cardRequestId: string
  conversationId: string
  value: string
}

export interface ProviderKeyCancelRequest {
  type: 'provider-key-cancel'
  requestId: string
  cardRequestId: string
  conversationId: string
}

export interface ProviderKeyAckMessage {
  type: 'provider-key-ack'
  requestId: string
  ok: boolean
  error?: string
}

/** 对保险库请求的统一应答；entries / values / inspection 互斥。 */
export interface VaultAckMessage {
  type: 'vault-ack'
  requestId: string
  ok: boolean
  error?: string
  entries?: VaultAgentEntry[]
  values?: Record<string, string>
  inspection?: VaultRequestInspection
  /** vault-request-open 的确认；主进程已登记待处理请求。 */
  requestOpened?: boolean
}

/** utilityProcess 中没有 safeStorage，密钥加解密由主进程代理。 */
export interface SettingsEncryptRequest {
  type: 'settings-encrypt'
  requestId: string
  text: string
}

export interface SettingsDecryptRequest {
  type: 'settings-decrypt'
  requestId: string
  payload: string
}

export interface SettingsCryptoResponse {
  type: 'settings-crypto-ack'
  requestId: string
  ok: boolean
  error?: string
  value?: string
}

export interface RuntimeCloseRequest {
  type: 'runtime-close'
  requestId: string
}

export type MainToRuntimeMessage =
  | PingRequest
  | ChatGetStateRequest
  | ChatGetPreviewsRequest
  | ChatSetActiveRequest
  | ChatSendRequest
  | ChatCancelRequest
  | ChatNewRequest
  | ChatGetDebugSnapshotRequest
  | OrgGetSnapshotRequest
  | OrgSetCurrentRequest
  | OrgApplyRequest
  | TaskGetArchiveRequest
  | TaskListWorkspaceRequest
  | TaskReadWorkspaceFileRequest
  | TaskGetConversationRequest
  | SettingsGetGeneralRequest
  | SettingsSetDebugModeRequest
  | SettingsGetCatalogRequest
  | SettingsGetModelRequest
  | SettingsApplyOperationRequest
  | SettingsCheckBlockRequest
  | AppsListRequest
  | AppsDeleteRequest
  | AppsSetGrantsRequest
  | SkillsListRequest
  | SkillsDetailRequest
  | SkillsInspectUploadRequest
  | SkillsUploadRequest
  | SkillsRefreshRequest
  | SkillsSetVisibilityRequest
  | SkillsDeleteRequest
  | VaultAckMessage
  | VaultRequestResultMessage
  | ProviderKeySubmitRequest
  | ProviderKeyCancelRequest
  | RuntimeCloseRequest
  | SettingsCryptoResponse

/** 完整会话快照；runtime 在状态变化时主动推送。 */
export interface ChatStateMessage {
  type: 'chat-state'
  state: ChatSessionState
}

export interface ChatDeltaMessage {
  type: 'chat-delta'
  conversationId: string
  messageId: string
  partId: string
  delta: string
}

/** 思考增量：与 chat-delta 分开，界面据此填「思考段」而不是正文。 */
export interface ChatReasoningMessage {
  type: 'chat-reasoning'
  conversationId: string
  messageId: string
  partId: string
  delta: string
}

/** 工具调用状态变化：同一次调用会多次下发，界面按 partId 幂等 upsert。 */
export interface ChatToolMessage {
  type: 'chat-tool'
  conversationId: string
  messageId: string
  partId: string
  tool: ChatToolCall
}

/** 有序输出块的完整快照：新建或状态变化时下发。 */
export interface ChatPartMessage {
  type: 'chat-part'
  conversationId: string
  messageId: string
  part: ChatMessagePart
}

/** 对 chat-* 请求的统一应答。 */
export interface ChatAckMessage {
  type: 'chat-ack'
  requestId: string
  ok: boolean
  error?: string
  state?: ChatSessionState
  /** chat-get-debug-snapshot 的结果；没有可查看轮次时为 null。 */
  debugSnapshot?: ChatDebugSnapshot | null
}

/** 批量预览应答：只有一行摘要，载荷远小于完整会话状态。 */
export interface ChatPreviewsAckMessage {
  type: 'chat-previews-ack'
  requestId: string
  ok: boolean
  error?: string
  previews?: ChatSessionPreview[]
}

/** 团队快照推送。 */
export interface OrgSnapshotMessage {
  type: 'org-snapshot'
  snapshot: OrganizationSnapshot
}

/** 对 org-* 请求的统一应答。 */
export interface OrgAckMessage {
  type: 'org-ack'
  requestId: string
  ok: boolean
  error?: string
  snapshot?: OrganizationSnapshot
}

/** runtime 关闭所有会话后的应答。 */
/** 对 task-* 请求的统一应答。 */
export interface TaskAckMessage {
  type: 'task-ack'
  requestId: string
  ok: boolean
  error?: string
  detail?: ArchiveDetail
  workspaceList?: WorkspaceListResult
  workspaceFile?: WorkspaceFileResult
  taskConversation?: TaskConversationView
}

export interface SettingsAckMessage {
  type: 'settings-ack'
  requestId: string
  ok: boolean
  error?: string
  catalog?: ModelCatalogView
  settings?: ModelSettingsView
  /** 通用设置（调试模式等）。 */
  general?: GeneralSettingsView
  blocked?: ModelBlockInfo | null
}

/** 对 apps-* 请求的统一应答。 */
export interface AppsAckMessage {
  type: 'apps-ack'
  requestId: string
  ok: boolean
  error?: string
  apps?: AppAdminView[]
  deleted?: DeleteAppResult
  /** apps-set-grants 的实际变化 bot；空数组表示授权没有变化。 */
  affectedBotIds?: string[]
}

export interface RuntimeClosedMessage {
  type: 'runtime-closed'
  requestId: string
}

export type RuntimeToMainMessage =
  | PongResponse
  | RuntimeReadyMessage
  | ChatStateMessage
  | ChatDeltaMessage
  | ChatReasoningMessage
  | ChatToolMessage
  | ChatPartMessage
  | ChatAckMessage
  | ChatPreviewsAckMessage
  | OrgSnapshotMessage
  | OrgAckMessage
  | TaskAckMessage
  | SettingsAckMessage
  | AppsAckMessage
  | SkillsAckMessage
  | VaultListRequest
  | VaultResolveRequest
  | VaultInspectRequest
  | VaultRequestOpenRequest
  | VaultRequestCloseRequest
  | ProviderKeyAckMessage
  | SettingsEncryptRequest
  | SettingsDecryptRequest
  | RuntimeClosedMessage
