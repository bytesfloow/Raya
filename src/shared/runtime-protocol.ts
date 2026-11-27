/**
 * 主进程 <-> utilityProcess(runtime) 的消息协议。
 *
 * 本轮升级为多会话 + 组织管理：
 * - chat-*：Main bot 与各组织 Chief 的会话控制；
 * - org-*：组织快照、当前组织、待确认变更的确认 / 拒绝。
 * 消息只使用可结构化克隆的普通对象，不依赖 PI SDK 或 Electron 类型。
 */
import type { ChatSessionState } from './chat'
import type { OrganizationSnapshot } from './organization'

export const RUNTIME_PROTOCOL_VERSION = 3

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

export interface RuntimeCloseRequest {
  type: 'runtime-close'
  requestId: string
}

export type MainToRuntimeMessage =
  | PingRequest
  | ChatGetStateRequest
  | ChatSendRequest
  | ChatCancelRequest
  | ChatNewRequest
  | OrgGetSnapshotRequest
  | OrgSetCurrentRequest
  | OrgConfirmProposalRequest
  | OrgRejectProposalRequest
  | RuntimeCloseRequest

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

/** 对 chat-get-state / chat-send / chat-cancel / chat-new 的统一应答。 */
export interface ChatAckMessage {
  type: 'chat-ack'
  requestId: string
  ok: boolean
  error?: string
  state?: ChatSessionState
}

/** 组织快照推送（含待确认变更）。 */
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
export interface RuntimeClosedMessage {
  type: 'runtime-closed'
  requestId: string
}

export type RuntimeToMainMessage =
  | PongResponse
  | RuntimeReadyMessage
  | ChatStateMessage
  | ChatDeltaMessage
  | ChatAckMessage
  | OrgSnapshotMessage
  | OrgAckMessage
  | RuntimeClosedMessage
