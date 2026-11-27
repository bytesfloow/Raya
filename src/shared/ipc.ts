/**
 * 主进程 <-> 界面层 的 IPC 协议。
 * 只放可序列化的 DTO 和频道常量，避免把 Electron / Node 类型泄漏进 renderer。
 */
import type { ChatEvent, ChatSessionState } from './chat'
import type { OrganizationSnapshot } from './organization'

export const IPC_CHANNELS = {
  runtimeGetHealth: 'runtime:get-health',
  runtimeCheckHealth: 'runtime:check-health',
  runtimeHealthChanged: 'runtime:health-changed',
  appGetInfo: 'app:get-info',
  chatGetState: 'chat:get-state',
  chatSend: 'chat:send',
  chatCancel: 'chat:cancel',
  chatNew: 'chat:new',
  chatEvent: 'chat:event',
  orgGetSnapshot: 'org:get-snapshot',
  orgSetCurrent: 'org:set-current',
  orgConfirmProposal: 'org:confirm-proposal',
  orgRejectProposal: 'org:reject-proposal',
  orgSnapshot: 'org:snapshot'
} as const

export type RuntimeHealthStatus = 'starting' | 'connecting' | 'ready' | 'error' | 'stopped'

export interface RuntimeHealth {
  /** 当前健康状态。 */
  status: RuntimeHealthStatus
  /** utilityProcess 的 PID；尚未创建时为空。 */
  pid: number | null
  /** 最近一次 ping/pong 的往返延迟。 */
  latencyMs: number | null
  /** 最近一次收到 pong 的时间（ISO 8601）。 */
  lastCheckedAt: string | null
  /** 启动以来成功完成的健康检查次数。 */
  checkCount: number
  /** 面向界面展示的简短说明。 */
  detail: string
  /** 运行时进程启动时间（ISO 8601），未就绪时为空。 */
  runtimeStartedAt: string | null
}

export interface AppInfo {
  name: string
  version: string
  electronVersion: string
  /** process.platform；用 string 避免 renderer 类型依赖 Node。 */
  platform: string
}

/** preload 通过 contextBridge 暴露给 renderer 的唯一入口。 */
export interface RayaApi {
  runtime: {
    getHealth: () => Promise<RuntimeHealth>
    checkHealth: () => Promise<RuntimeHealth>
    onHealthChanged: (listener: (health: RuntimeHealth) => void) => () => void
  }
  chat: {
    getState: (conversationId: string) => Promise<ChatSessionState>
    send: (conversationId: string, text: string) => Promise<ChatSessionState>
    cancel: (conversationId: string) => Promise<ChatSessionState>
    newConversation: (conversationId: string) => Promise<ChatSessionState>
    onEvent: (listener: (event: ChatEvent) => void) => () => void
  }
  org: {
    getSnapshot: () => Promise<OrganizationSnapshot>
    setCurrentOrganization: (organizationId: string) => Promise<OrganizationSnapshot>
    confirmProposal: (proposalId: string) => Promise<OrganizationSnapshot>
    rejectProposal: (proposalId: string) => Promise<OrganizationSnapshot>
    onSnapshot: (listener: (snapshot: OrganizationSnapshot) => void) => () => void
  }
  app: {
    getInfo: () => Promise<AppInfo>
  }
}
