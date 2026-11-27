/**
 * 对话会话的共享类型。
 *
 * 主进程、utilityProcess(runtime) 与 renderer 共用这些 DTO。
 * 这里只描述「对话状态」，不包含任何 PI SDK 类型，方便以后把 SDK 换成
 * `pi --mode rpc` 时界面与协议保持不变。
 *
 * 本轮有两类会话：
 * - `main`：系统级 Main bot，负责管理组织与 bot；
 * - `chief:<organizationId>`：某个组织的 Chief，用户日常工作的入口。
 */

export type ChatKind = 'main' | 'chief'

export type ChatPhase =
  | 'idle'
  | 'starting'
  | 'ready'
  | 'streaming'
  | 'cancelling'
  | 'cancelled'
  | 'error'
  | 'closed'

export type ChatMessageRole = 'user' | 'assistant' | 'system'

export type ChatMessageStatus = 'complete' | 'streaming' | 'cancelled' | 'error'

export interface ChatMessage {
  id: string
  role: ChatMessageRole
  text: string
  status: ChatMessageStatus
  /** ISO 8601。 */
  createdAt: string
}

export interface ChatSessionState {
  /** runtime 内的稳定会话键：`main` 或 `chief:<orgId>`。 */
  conversationId: string
  kind: ChatKind
  /** 对外的角色名，例如 Main bot 或某组织的 Chief 名称。 */
  subjectName: string
  /** 角色职位，例如「系统管理」「总指挥」。 */
  subjectTitle: string
  /** Chief 会话所属组织；Main bot 为 null。 */
  organizationId: string | null
  /** PI 会话 ID；会话尚未建立时为空。 */
  sessionId: string | null
  phase: ChatPhase
  /** 面向界面的简体中文状态说明。 */
  statusText: string
  /** 当前会话的完整消息列表（流式期间包含已经生成的增量文本）。 */
  messages: ChatMessage[]
  /** 最近一次可展示的错误；正常时为空。 */
  error: string | null
  /** 当前使用的模型标识（只读展示，例如 opencode-go/deepseek-v4.1-flash）。 */
  model: string | null
  /** 最后更新时间（ISO 8601）。 */
  updatedAt: string
}

/**
 * runtime -> 界面的事件。
 * - state：完整快照，界面可以直接替换本地状态。
 * - delta：流式增量，界面把它追加到对应消息后面；最终会由 state 校正。
 */
export type ChatEvent =
  | { type: 'state'; state: ChatSessionState }
  | { type: 'delta'; conversationId: string; messageId: string; delta: string }

export const CHAT_PHASE_LABEL: Record<ChatPhase, string> = {
  idle: '未开始',
  starting: '建立会话中',
  ready: '已就绪',
  streaming: '生成中',
  cancelling: '取消中',
  cancelled: '已取消',
  error: '出错',
  closed: '已关闭'
}

export const MAIN_CONVERSATION_ID = 'main'

export function chiefConversationId(organizationId: string): string {
  return `chief:${organizationId}`
}

export function isChiefConversationId(conversationId: string): boolean {
  return conversationId.startsWith('chief:')
}

export function organizationIdFromConversation(conversationId: string): string | null {
  return isChiefConversationId(conversationId)
    ? conversationId.slice('chief:'.length)
    : null
}

export const EMPTY_CHAT_STATE: ChatSessionState = {
  conversationId: '',
  kind: 'main',
  subjectName: '',
  subjectTitle: '',
  organizationId: null,
  sessionId: null,
  phase: 'idle',
  statusText: '会话尚未开始',
  messages: [],
  error: null,
  model: null,
  updatedAt: new Date(0).toISOString()
}
