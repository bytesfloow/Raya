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

export type ChatPartStatus = 'streaming' | 'complete'

/**
 * 助手回复里的一个有序输出块。
 *
 * 一轮回复可能反复穿插思考、工具和正文：
 * 思考 → 工具 → 思考 → 正文 → 工具 → 正文…
 * `parts` 按真实发生顺序保存这些块；界面据此逐块渲染，而不是把同类内容合并。
 */
export interface ChatReasoningPart {
  /** 段内唯一 id；跨进程增量按它定位。 */
  id: string
  kind: 'reasoning'
  status: ChatPartStatus
  text: string
}

export interface ChatTextPart {
  id: string
  kind: 'text'
  status: ChatPartStatus
  text: string
}

export interface ChatToolPart {
  /** 工具段 id，目前为 `tool:<toolCallId>`。 */
  id: string
  kind: 'tool'
  status: ChatPartStatus
  tool: ChatToolCall
}

/** 密钥填写卡片的状态；值与卡片无关，值只走 renderer → 主进程。 */
export type ChatVaultRequestState = 'pending' | 'submitted' | 'cancelled' | 'expired'

/** 卡片上展示的授权对象；名称由运行时按当前团队结构解析。 */
export interface ChatVaultRequestGrant {
  type: 'all' | 'organization' | 'bot'
  label: string
}

/**
 * 保险库填写卡片：agent 调用 `vault_request` 后挂在工具段之后，
 * 用户只填值；名称、用途、授权范围都由运行时预填且只读。
 */
export interface ChatVaultRequestView {
  requestId: string
  name: string
  description: string
  /** 发起请求的 bot 展示名。 */
  requesterName: string
  /** 发起请求的角色；v1 只允许系统管家 / Chief。 */
  requesterRole: 'system' | 'chief'
  exists: boolean
  enabled: boolean
  hasValue: boolean
  authorized: boolean
  /** 显式轮换：条目本来可用，但 agent 传 rotate=true 请求覆盖。 */
  rotate: boolean
  grants: ChatVaultRequestGrant[]
  /** 授权对象总数；界面只展示前几项，其余折叠为“等 N 项”。 */
  grantsTotal: number
  /** ISO 8601；超过后卡片失效。 */
  expiresAt: string
  state: ChatVaultRequestState
  /** 保存失败时展示给用户的错误；不包含密钥值。 */
  error?: string
}

export interface ChatVaultRequestPart {
  /** 卡片段 id，目前为 `vault-request:<requestId>`。 */
  id: string
  kind: 'vault-request'
  status: ChatPartStatus
  request: ChatVaultRequestView
}

/** 供应商密钥卡片的状态；值只走 renderer → 主进程 → runtime。 */
export type ChatProviderKeyRequestState = 'pending' | 'submitted' | 'cancelled' | 'expired'

/**
 * 供应商密钥填写卡片：agent 调用 `raya_provider_bind` / `raya_provider_key_set`
 * 后挂到当前助手消息。供应商、用途和是否覆盖都由运行时预填且只读。
 */
export interface ChatProviderKeyRequestView {
  requestId: string
  providerId: string
  providerName: string
  /** 例如「绑定 DeepSeek 并预选 2 个模型」。 */
  purpose: string
  /** 已有 Raya 密钥，提交将覆盖。 */
  replacing: boolean
  /** 发起请求的 bot 展示名。 */
  requesterName: string
  /** ISO 8601；超过后卡片失效。 */
  expiresAt: string
  state: ChatProviderKeyRequestState
  /** 保存失败时展示给用户的错误；不包含密钥值。 */
  error?: string
}

export interface ChatProviderKeyRequestPart {
  /** 卡片段 id，目前为 `provider-key:<requestId>`。 */
  id: string
  kind: 'provider-key-request'
  status: ChatPartStatus
  request: ChatProviderKeyRequestView
}

export type ChatMessagePart =
  | ChatReasoningPart
  | ChatTextPart
  | ChatToolPart
  | ChatVaultRequestPart
  | ChatProviderKeyRequestPart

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
   * 兼容字段：渲染以 `parts` 为准，这里只保留汇总值供旧逻辑 / 预览使用。
   */
  reasoning?: string
  /** 本轮助手发起的工具调用，按发生顺序排列。兼容字段；渲染以 `parts` 为准。 */
  tools?: ChatToolCall[]
  /**
   * 助手回复的有序输出块。存在时界面以它为准；
   * 旧消息没有该字段时才回退到 reasoning / tools / text 的固定顺序。
   */
  parts?: ChatMessagePart[]
}

export function cloneChatMessagePart(part: ChatMessagePart): ChatMessagePart {
  if (part.kind === 'tool') {
    return { ...part, tool: { ...part.tool } }
  }
  if (part.kind === 'vault-request') {
    return {
      ...part,
      request: {
        ...part.request,
        grants: part.request.grants.map((grant) => ({ ...grant }))
      }
    }
  }
  if (part.kind === 'provider-key-request') {
    return { ...part, request: { ...part.request } }
  }
  return { ...part }
}

/**
 * 消息的深拷贝：正文是字符串，但 parts / tools 是引用类型。
 * 每次 emit state 都走这里，保证订阅方拿到的 parts 是新数组（不会与
 * runtime 内部累积的那一份共享，也不会两个订阅方互相污染）。
 */
export function cloneChatMessage(message: ChatMessage): ChatMessage {
  const copy: ChatMessage = { ...message }
  if (message.tools) copy.tools = message.tools.map((tool) => ({ ...tool }))
  if (message.parts) copy.parts = message.parts.map(cloneChatMessagePart)
  return copy
}

function completeStreamingChunks(
  parts: ChatMessagePart[],
  exceptId?: string
): ChatMessagePart[] {
  let changed = false
  const next = parts.map((part) => {
    if (part.kind === 'tool' || part.id === exceptId || part.status !== 'streaming') {
      return part
    }
    changed = true
    return { ...part, status: 'complete' as const }
  })
  return changed ? next : parts
}

function upsertAggregateTool(
  tools: ChatToolCall[] | undefined,
  next: ChatToolCall
): ChatToolCall[] {
  const list = tools ? tools.slice() : []
  const index = list.findIndex((tool) => tool.id === next.id)
  if (index === -1) list.push({ ...next })
  else list[index] = { ...list[index], ...next }
  return list
}

/**
 * 把一个完整的 part 快照写入消息（新建或按 id 替换）。
 * 新 part 追加到末尾；此前仍在流式的正文 / 思考段会被标记完成。
 */
export function applyMessagePart(message: ChatMessage, part: ChatMessagePart): ChatMessage {
  const parts = message.parts ? message.parts.slice() : []
  const index = parts.findIndex((item) => item.id === part.id)
  const nextPart = cloneChatMessagePart(part)
  if (index === -1) {
    return { ...message, parts: [...completeStreamingChunks(parts), nextPart] }
  }
  parts[index] = nextPart
  return { ...message, parts }
}

/**
 * 追加一段正文或思考增量。part 不存在时按事件顺序在末尾创建；
 * 同时维护 message.text / reasoning 两个汇总字段。
 */
export function applyMessageChunk(
  message: ChatMessage,
  partId: string,
  kind: 'text' | 'reasoning',
  delta: string
): ChatMessage {
  if (!delta) return message
  const parts = message.parts ? message.parts.slice() : []
  const index = parts.findIndex((part) => part.id === partId)
  const aggregate =
    kind === 'text'
      ? { text: message.text + delta }
      : { reasoning: (message.reasoning ?? '') + delta }

  if (index === -1) {
    const part: ChatTextPart | ChatReasoningPart = {
      id: partId,
      kind,
      status: 'streaming',
      text: delta
    }
    return {
      ...message,
      ...aggregate,
      parts: [...completeStreamingChunks(parts), part]
    }
  }

  const part = parts[index]
  if ((part.kind !== 'text' && part.kind !== 'reasoning') || part.kind !== kind) {
    return message
  }
  parts[index] = { ...part, text: part.text + delta, status: 'streaming' }
  return { ...message, ...aggregate, parts }
}

/** 工具事件：按 partId 幂等 upsert 工具段，并同步工具汇总列表。 */
export function applyMessageTool(
  message: ChatMessage,
  partId: string,
  tool: ChatToolCall
): ChatMessage {
  const parts = message.parts ? message.parts.slice() : []
  const index = parts.findIndex((part) => part.id === partId)
  const status: ChatPartStatus = tool.status === 'running' ? 'streaming' : 'complete'

  if (index === -1) {
    const part: ChatToolPart = {
      id: partId,
      kind: 'tool',
      status,
      tool: { ...tool }
    }
    return {
      ...message,
      parts: [...completeStreamingChunks(parts), part],
      tools: upsertAggregateTool(message.tools, tool)
    }
  }

  const part = parts[index]
  if (part.kind !== 'tool') return message
  const merged = { ...part.tool, ...tool }
  parts[index] = { ...part, status, tool: merged }
  return {
    ...message,
    parts,
    tools: upsertAggregateTool(message.tools, merged)
  }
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
 * - part：完整 part 快照（创建或状态变化），按 id 幂等 upsert。
 * - delta / reasoning：流式增量，按 partId 追加到对应段落。
 * - tool：工具状态变化，按 partId 幂等 upsert 到工具段。
 * 最终都会由 state 校正。
 */
export type ChatEvent =
  | { type: 'state'; state: ChatSessionState }
  | { type: 'part'; conversationId: string; messageId: string; part: ChatMessagePart }
  | {
      type: 'delta'
      conversationId: string
      messageId: string
      partId: string
      delta: string
    }
  /** 思考增量：追加到对应 partId 的思考段后面。 */
  | {
      type: 'reasoning'
      conversationId: string
      messageId: string
      partId: string
      delta: string
    }
  /** 工具状态变化：按 partId 幂等 upsert 工具段。 */
  | {
      type: 'tool'
      conversationId: string
      messageId: string
      partId: string
      tool: ChatToolCall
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
