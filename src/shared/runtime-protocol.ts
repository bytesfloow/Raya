/**
 * 主进程 <-> utilityProcess(runtime) 的消息协议。
 *
 * 本轮升级为多会话 + 团队管理：
 * - chat-*：Main bot 与各团队 Chief 的会话控制；
 * - org-*：团队快照、当前团队、待确认变更的确认 / 拒绝。
 * 消息只使用可结构化克隆的普通对象，不依赖 PI SDK 或 Electron 类型。
 */
import type { ChatSessionPreview, ChatSessionState, ChatToolCall, TaskConversationView } from './chat'
import type {
  ArchiveDetail,
  ArchiveView,
  OrganizationSnapshot,
  ProposalPayload,
  ProposalView,
  StartTaskInput,
  TaskView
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

/**
 * 9：新增通用设置（调试模式）与会话最后一轮调试快照读取。
 * 新主进程与旧 runtime 在握手时直接报版本不匹配，避免调试入口拿不到数据。
 */
export const RUNTIME_PROTOCOL_VERSION = 9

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

export interface OrgConfirmProposalRequest {
  type: 'org-confirm-proposal'
  requestId: string
  proposalId: string
}

export interface OrgRejectProposalRequest {
  type: 'org-reject-proposal'
  requestId: string
  proposalId: string
}

/** 界面纸面确认框发起的提案：校验与生效逻辑同 Main bot 的确认卡片。 */
export interface OrgProposeUiRequest {
  type: 'org-propose-ui'
  requestId: string
  payload: ProposalPayload
}

/**
 * 界面提案的兜底回滚：主进程没能收到 propose-ui / confirm 的应答（例如超时）时，
 * 让运行时取消这条界面发起的待确认提案。只处理界面入口创建的提案，不碰 Main bot 的卡片。
 */
export interface OrgDiscardUiProposalRequest {
  type: 'org-discard-ui-proposal'
  requestId: string
  /** propose-ui 请求对应的 requestId（应答丢失时用它找回提案）。 */
  proposalRequestId?: string
  /** 已经知道提案 id 时直接指定（例如 confirm 超时）。 */
  proposalId?: string
}

export interface TaskStartRequest {
  type: 'task-start'
  requestId: string
  input: StartTaskInput
}

export interface TaskArchiveRequest {
  type: 'task-archive'
  requestId: string
  taskId: string
}

export interface TaskDeleteRequest {
  type: 'task-delete'
  requestId: string
  taskId: string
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

/** 设置页应用列表：内置应用 + 已绑定自定义应用。 */
export interface AppsListRequest {
  type: 'apps-list'
  requestId: string
}

/** 设置页删除自定义应用；内置应用在服务层拒绝。 */
export interface AppsDeleteRequest {
  type: 'apps-delete'
  requestId: string
  appId: string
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
  | OrgConfirmProposalRequest
  | OrgRejectProposalRequest
  | OrgProposeUiRequest
  | OrgDiscardUiProposalRequest
  | TaskStartRequest
  | TaskArchiveRequest
  | TaskDeleteRequest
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
  delta: string
}

/** 思考增量：与 chat-delta 分开，界面据此填「思考块」而不是正文。 */
export interface ChatReasoningMessage {
  type: 'chat-reasoning'
  conversationId: string
  messageId: string
  delta: string
}

/** 工具调用状态变化：同一次调用会多次下发，界面按 tool.id 幂等 upsert。 */
export interface ChatToolMessage {
  type: 'chat-tool'
  conversationId: string
  messageId: string
  tool: ChatToolCall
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

/** 团队快照推送（含待确认变更）。 */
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
  proposal?: ProposalView
}

/** runtime 关闭所有会话后的应答。 */
/** 对 task-* 请求的统一应答。 */
export interface TaskAckMessage {
  type: 'task-ack'
  requestId: string
  ok: boolean
  error?: string
  snapshot?: OrganizationSnapshot
  task?: TaskView
  archive?: ArchiveView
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
  | ChatAckMessage
  | ChatPreviewsAckMessage
  | OrgSnapshotMessage
  | OrgAckMessage
  | TaskAckMessage
  | SettingsAckMessage
  | AppsAckMessage
  | SettingsEncryptRequest
  | SettingsDecryptRequest
  | RuntimeClosedMessage
