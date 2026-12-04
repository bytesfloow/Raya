import type { TaskStatus } from './organization'

/**
 * 对话会话的共享类型。
 *
 * 主进程、utilityProcess(runtime) 与 renderer 共用这些 DTO。
 * 这里只描述「对话状态」，不包含任何 PI SDK 类型，方便以后把 SDK 换成
 * `pi --mode rpc` 时界面与协议保持不变。
 *
 * 会话类型：
 * - `main`：系统级 Main bot，负责管理团队与 bot；
 * - `chief:<organizationId>`：某个团队的 Chief，用户日常工作的入口；
 * - `task:<taskId>`：派发者与执行者的一对一任务会话。只有用户自己派发的任务
 *   才会在界面上打开；由 bot 开启的任务会话由 runtime 内部驱动。
 */

export type ChatKind = 'main' | 'chief' | 'task'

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

/**
 * 会话失败原因分类：稳定错误码，界面可以据此区分「密钥 / 认证」「空回复」「限流」等，
 * 不必靠匹配中文文案。provider 只出现在文案里，绝不包含密钥明文。
 */
export type ChatErrorCode =
  | 'auth_failed'
  | 'rate_limited'
  | 'network_failed'
  | 'context_overflow'
  | 'model_missing'
  | 'empty_reply'
  | 'unknown'

export type ChatToolStatus = 'running' | 'ok' | 'error'

/**
 * 一次工具调用在界面上的最小描述。
 *
 * 只承载「看得懂过程」需要的信息：动作名、参数摘要、结果文本（都已在 runtime
 * 脱敏并限长）。用户会话（系统管家 / Chief）随消息落库，重启后仍能看到；
 * 任务会话不落库。
 */
export interface ChatToolCall {
  /** PI 的 toolCallId；同一条消息里按它幂等 upsert。 */
  id: string
  /** 原始工具名，例如 read_file。 */
  name: string
  /** 面向用户的中文动作名，例如「读取文件」；没有映射时回落到 name。 */
  label?: string
  status: ChatToolStatus
  /** 参数摘要（白名单字段，已脱敏、限长）。 */
  summary?: string
  /** 结果文本（只取 text 内容，丢图片 / base64，已限长）。 */
  output?: string
  /** 工具自身执行耗时；未结束时为空。 */
  durationMs?: number
  /** ISO 8601，工具开始执行的时刻。 */
  startedAt: string
}

export interface ChatMessage {
  id: string
  role: ChatMessageRole
  text: string
  status: ChatMessageStatus
  /** ISO 8601。 */
  createdAt: string
  /**
   * 模型本轮思考过程（流式累积）。内存态：不落库，重启后为空。
   * 为空表示这一轮没有思考内容或模型不支持，界面自然不渲染思考块。
   */
  reasoning?: string
  /** 本轮助手发起的工具调用，按发生顺序排列。用户会话随消息落库，重启后仍可见。 */
  tools?: ChatToolCall[]
}

/**
 * 消息的深拷贝：正文是字符串，但 reasoning / tools 是引用类型。
 * 每次 emit state 都走这里，保证订阅方拿到的 tools 是新数组（不会与
 * runtime 内部累积的那一份共享，也不会两个订阅方互相污染）。
 */
export function cloneChatMessage(message: ChatMessage): ChatMessage {
  const copy: ChatMessage = { ...message }
  if (message.tools) copy.tools = message.tools.map((tool) => ({ ...tool }))
  return copy
}

/**
 * 任务进展系统消息的轻量标记。
 *
 * 不改动消息表结构：标记作为前缀写在 system 消息的 text 里，界面渲染前剥离。
 * 有了 eventId，历史派发 / 汇报事件与新插入的系统消息可以精确去重。
 */
const TASK_NOTICE_PREFIX = '\u0001raya-task:'
const SYSTEM_NOTICE_PREFIX = '\u0001raya-system:'
const NOTICE_END = '\u0001'

export interface TaskNoticeRef {
  taskId: string
  eventId: string | null
}

export interface TaskConversationView extends ChatSessionState {
  /** 任务标题，供只读会话弹窗使用。 */
  taskTitle: string
  /** 派发者展示名（Chief 派发时为 Chief 名称）。 */
  dispatcherName: string
}

/** 成员 / 团队管理成功后的居中系统通知标记，不参与任务事件去重。 */
export function encodeSystemNotice(text: string): string {
  return `${SYSTEM_NOTICE_PREFIX}${text}${NOTICE_END}`
}

export function parseSystemNotice(text: string): string | null {
  if (!text.startsWith(SYSTEM_NOTICE_PREFIX)) return null
  if (!text.endsWith(NOTICE_END)) return null
  return text.slice(SYSTEM_NOTICE_PREFIX.length, -NOTICE_END.length)
}

export function encodeTaskNotice(label: string, taskId: string, eventId: string | null): string {
  return `${TASK_NOTICE_PREFIX}${taskId}|${eventId ?? ''}${NOTICE_END}${label}`
}

export function parseTaskNotice(text: string): (TaskNoticeRef & { label: string }) | null {
  if (!text.startsWith(TASK_NOTICE_PREFIX)) return null
  const end = text.indexOf(NOTICE_END, TASK_NOTICE_PREFIX.length)
  if (end === -1) return null
  const [taskId, eventId] = text
    .slice(TASK_NOTICE_PREFIX.length, end)
    .split('|')
  if (!taskId) return null
  return { taskId, eventId: eventId || null, label: text.slice(end + NOTICE_END.length) }
}

/** 旧版派发 / 汇报回执里带有 taskId，历史记录由事件行统一渲染成新样式。 */
export function legacyTaskNoticeTaskId(text: string): string | null {
  if (!/已派发任务给|已把新任务追加|【任务汇报】/.test(text)) return null
  return text.match(/taskId=([^\s（）)]+)/)?.[1] ?? null
}

export interface ChatSessionState {
  /** runtime 内的稳定会话键：`main` 或 `chief:<orgId>`。 */
  conversationId: string
  kind: ChatKind
  /** 对外的角色名，例如 Main bot 或某团队的 Chief 名称。 */
  subjectName: string
  /** 角色职位，例如「系统管理」「总指挥」。 */
  subjectTitle: string
  /** Chief / task 会话所属团队；Main bot 为 null。 */
  organizationId: string | null
  /** 任务会话对应的任务；非任务会话为 null。 */
  taskId: string | null
  /** 任务派发者的展示名；用户为「用户」。 */
  dispatcherLabel: string | null
  /** 任务派发者是否是用户；非任务会话为 null。 */
  dispatcherIsUser: boolean | null
  /** 任务当前状态；非任务会话为 null。 */
  taskStatus: TaskStatus | null
  /** 任务会话被禁止发送时的中文原因（例如已归档）。 */
  readOnlyReason: string | null
  /** PI 会话 ID；会话尚未建立时为空。 */
  sessionId: string | null
  phase: ChatPhase
  /** 面向界面的简体中文状态说明。 */
  statusText: string
  /** 当前会话的完整消息列表（流式期间包含已经生成的增量文本）。 */
  messages: ChatMessage[]
  /** 最近一次可展示的错误；正常时为空。 */
  error: string | null
  /** 最近一次错误的稳定分类；正常时为空。文案在 error，code 不变。 */
  errorCode: ChatErrorCode | null
  /** 当前使用的模型标识（只读展示，例如 opencode-go/deepseek-v4.1-flash）。 */
  model: string | null
  /**
   * 最后一轮调试快照的生成时间；为空表示这个会话还没有发生过可查看的轮次。
   * 界面只在有值时显示调试按钮，真实内容通过 chat.getDebugSnapshot 按需读取。
   */
  debugSnapshotAt: string | null
  /** 上次清空上下文的时间；此前产生的任务进展不再显示在 Chief 时间线。 */
  historyClearedAt: string | null
  /** 最后更新时间（ISO 8601）。 */
  updatedAt: string
}

/**
 * 侧栏会话预览：只有一行摘要，给列表排序与文案用。
 * 单独成类型是为了让批量预览走一条轻量 IPC，不必把整段会话历史搬进渲染层。
 */
export interface ChatSessionPreview {
  conversationId: string
  /** 最后一条用户 / assistant 消息的正文（空白已压成单个空格）；没有消息时为空串。 */
  text: string
  /** 那条消息的时间；没有消息时为 null。 */
  at: string | null
}

/**
 * runtime -> 界面的事件。
 * - state：完整快照，界面可以直接替换本地状态。
 * - delta：流式增量，界面把它追加到对应消息后面；最终会由 state 校正。
 */
export type ChatEvent =
  | { type: 'state'; state: ChatSessionState }
  | { type: 'delta'; conversationId: string; messageId: string; delta: string }
  /** 思考增量：追加到对应消息的 reasoning 后面。 */
  | { type: 'reasoning'; conversationId: string; messageId: string; delta: string }
  /** 工具状态变化：按 tool.id 幂等 upsert 到对应消息的 tools 里。 */
  | { type: 'tool'; conversationId: string; messageId: string; tool: ChatToolCall }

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

export function taskConversationId(taskId: string): string {
  return `task:${taskId}`
}

export function isTaskConversationId(conversationId: string): boolean {
  return conversationId.startsWith('task:')
}

export function taskIdFromConversation(conversationId: string): string | null {
  return isTaskConversationId(conversationId)
    ? conversationId.slice('task:'.length)
    : null
}

export const EMPTY_CHAT_STATE: ChatSessionState = {
  conversationId: '',
  kind: 'main',
  subjectName: '',
  subjectTitle: '',
  organizationId: null,
  taskId: null,
  dispatcherLabel: null,
  dispatcherIsUser: null,
  taskStatus: null,
  readOnlyReason: null,
  sessionId: null,
  phase: 'idle',
  statusText: '会话尚未开始',
  messages: [],
  error: null,
  errorCode: null,
  model: null,
  debugSnapshotAt: null,
  historyClearedAt: null,
  updatedAt: new Date(0).toISOString()
}
