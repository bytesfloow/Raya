/**
 * 单个对话会话服务。
 *
 * 本轮同时承载 Main bot 与各团队 Chief：每个 conversationId 对应一个服务实例，
 * 各自拥有独立的 PI AgentSession、消息状态和生成队列。
 *
 * 职责：
 * - 懒创建：第一次发送 / runtime 预热时创建；
 * - 串行发送：同一时间只允许一个生成；
 * - 流式增量：把后端 delta 转成 runtime 事件；
 * - 取消、新对话、配置变更后重置、关闭：保证释放底层 AgentSession。
 *
 * 这一层不依赖 PI SDK 的具体类型，只依赖 backend.ts 中的 SessionBackend 接口。
 */
import { randomUUID } from 'node:crypto'
import {
  EMPTY_CHAT_STATE,
  applyMessagePart,
  cloneChatMessage,
  cloneChatMessagePart,
  type ChatErrorCode,
  type ChatEvent,
  type ChatKind,
  type ChatMessage,
  type ChatMessagePart,
  type ChatReasoningPart,
  type ChatSessionState,
  type ChatTextPart,
  type ChatToolCall,
  type ChatToolPart,
  type ChatVaultRequestPart,
  type ChatProviderKeyRequestPart
} from '../../shared/chat'

import type { ModelThinkingLevel } from '../../shared/model-settings'
import type { SessionRecord, SessionStatus } from '../../shared/organization'
import type {
  ChatDebugPromptSection,
  ChatDebugSnapshot,
  DebugToolDefinition
} from '../../shared/debug'
import type {
  AgentSessionHandle,
  SessionBackend,
  SessionBackendEvent,
  SessionDebugInfo
} from './backend'
import { EMPTY_REPLY_MESSAGE, classifySessionError, isAbortError } from './errors'
import { applyToolEvent } from './tool-summary'

interface PendingRun {
  assistantId: string
  /** 本轮全部正文的汇总（供落库 / 预览 / 旧字段使用）。 */
  buffer: string
  /** 本轮全部思考的汇总（内存态，不落库）。 */
  reasoning: string
  /** 本轮工具调用的汇总（供落库 / 旧字段使用）。 */
  tools: ChatToolCall[]
  /** 按真实发生顺序排列的输出块：思考 / 工具 / 正文。 */
  parts: ChatMessagePart[]
  /** 当前仍在流式生长的正文或思考段；工具段不设为 active。 */
  activePartId: string | null
  cancelled: boolean
}

interface StreamBatchChunk {
  partId: string
  kind: 'text' | 'reasoning'
  delta: string
}

export interface ConversationServiceOptions {
  conversationId: string
  kind: ChatKind
  subjectName: string
  subjectTitle: string
  organizationId: string | null
  /** 全局工作目录：PI 会话的 cwd，也是文件工具与 shell 的基准目录。 */
  workingDir: string
  systemPrompt: string
  /** 提示词注册表版本与分段；只用于调试快照，不参与生成。 */
  promptMeta?: { version: string; sections: ChatDebugPromptSection[] }
  backend: SessionBackend
  emit: (event: ChatEvent) => void
  customTools?: unknown[]
  /** 会话的初始消息（从 SQLite 恢复）。 */
  initialMessages?: ChatMessage[]
  /** 成员会话对应的会话记录；Main / Chief 会话为 null。 */
  session?: SessionRecord | null
  /** 已有会话的 JSONL 文件；用于重启后恢复上下文。 */
  sessionFile?: string | null
  /** 会话 JSONL 目录。 */
  sessionDir?: string | null
  /** 是否为该会话创建持久化 JSONL。 */
  persistSession?: boolean
  /** 是否禁用 PI tool_search 扩展；仅 Chief 会话传入。 */
  disableToolSearch?: boolean
  /** PI 会话文件生成后的回调，用于写回任务索引。 */
  onSessionFile?: (sessionFile: string | null) => void
  /** 消息落库回调；流式增量不触发，只在消息边界触发。 */
  onMessage?: (message: ChatMessage) => void
  /** 一次生成结束（完成 / 取消 / 失败），供任务状态收口。 */
  onRunSettled?: (result: {
    status: 'complete' | 'cancelled' | 'error'
    finalText: string
  }) => void
  /** 新对话或配置重置时清空已持久化的消息与会话文件索引；返回清空时间。 */
  onResetHistory?: () => string | null
  /** 从持久化恢复的上次清空上下文时间。 */
  historyClearedAt?: string | null
  /** 由 Raya 模型设置解析出的 PI Model；不传则沿用本机 PI 默认。 */
  model?: unknown
  /** 叠加 Raya 密钥后的 PI 模型运行时。 */
  modelRuntime?: unknown
  /** 这个 bot 的思考级别；不传沿用本机 PI 默认。 */
  thinkingLevel?: ModelThinkingLevel
  /** 从持久化恢复的最后一轮调试快照时间；用于 Raya 重启后立即显示按钮。 */
  initialDebugSnapshotAt?: string | null
  /** 每轮开始时保存调试快照；返回 true 表示已持久化。 */
  onRoundSnapshot?: (snapshot: ChatDebugSnapshot) => boolean
}

/**
 * 文本 / 思考增量的合并窗口。
 *
 * SDK 每个 token 都可能推一次 delta；原样跨进程转发会让主进程与界面在
 * 一秒内收到几十上百条 IPC，并把界面整页重渲染几十次。这里做「首块快、持续流合并」：
 * - 一段停顿后的第一块 16ms 内推出去，保证首字响应；
 * - 连续生成时按 64ms 合并（约 15 次/秒），交给界面做平滑展示。
 */
const STREAM_FIRST_FLUSH_MS = 16
const STREAM_FLUSH_MS = 64
/** 距离上次推送超过这个时间，就认为是一段新流，重新走快速首块。 */
const STREAM_BURST_GAP_MS = 250

/**
 * 回复的完成时间必须严格晚于它的占位时间。
 * 快速回复可能和发送落在同一毫秒，因此至少往后推 1ms，保证落库顺序稳定。
 */
function completionTimestamp(placeholder: string): string {
  const now = Date.now()
  const placeholderMs = new Date(placeholder).getTime()
  const floor = Number.isFinite(placeholderMs) ? placeholderMs + 1 : now
  return new Date(Math.max(now, floor)).toISOString()
}

/**
 * 成员会话在非 open 状态下禁止继续发送消息，这里给出面向用户的中文原因。
 */
export function readOnlyReasonFor(status: SessionStatus | null): string | null {
  switch (status) {
    case 'closed':
      return '会话已关闭，不能再继续发送消息。'
    case 'failed':
      return '会话已失败，不能再继续发送消息。'
    case 'open':
    case null:
      return null
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function plainSchema(value: unknown): Record<string, unknown> {
  const record = asRecord(value)
  if (!record) return {}
  try {
    return JSON.parse(JSON.stringify(record)) as Record<string, unknown>
  } catch {
    return {}
  }
}

/**
 * SDK debugInfo 不可用时的兜底：从会话创建时传入的 customTools 里取
 * 当前白名单内的工具。只复制结构化字段，不把 execute 等函数带出去。
 */
function debugToolsFromRaw(tools: unknown[] | undefined): DebugToolDefinition[] {
  const result: DebugToolDefinition[] = []
  for (const raw of tools ?? []) {
    const tool = asRecord(raw)
    if (!tool || typeof tool.name !== 'string') continue
    const annotations = asRecord(tool.annotations)
    const outputSchema = asRecord(tool.outputSchema)
    const promptGuidelines = Array.isArray(tool.promptGuidelines)
      ? tool.promptGuidelines.filter((item): item is string => typeof item === 'string')
      : undefined
    result.push({
      name: tool.name,
      label: typeof tool.label === 'string' ? tool.label : tool.name,
      description: typeof tool.description === 'string' ? tool.description : '',
      parameters: plainSchema(tool.parameters),
      ...(annotations ? { annotations: plainSchema(annotations) } : {}),
      ...(promptGuidelines?.length ? { promptGuidelines } : {}),
      ...(outputSchema ? { outputSchema: plainSchema(outputSchema) } : {})
    })
  }
  return result
}

export class ConversationService {
  private readonly conversationId: string
  private readonly kind: ChatKind
  private readonly subjectName: string
  private readonly subjectTitle: string
  private readonly organizationId: string | null
  private readonly workingDir: string
  private readonly backend: SessionBackend
  private readonly emit: (event: ChatEvent) => void
  private readonly customTools?: unknown[]
  private readonly memberSession: SessionRecord | null
  private sessionFile: string | null | undefined
  private readonly sessionDir?: string | null
  private readonly persistSession: boolean
  private readonly disableToolSearch: boolean
  private readonly onSessionFile?: (sessionFile: string | null) => void
  private readonly onMessage?: (message: ChatMessage) => void
  private readonly onRunSettled?: (result: {
    status: 'complete' | 'cancelled' | 'error'
    finalText: string
  }) => void
  private readonly onResetHistory?: () => string | null
  private readonly model?: unknown
  private readonly modelRuntime?: unknown
  private readonly thinkingLevel?: ModelThinkingLevel
  private historyClearedAt: string | null

  private readonly onRoundSnapshot?: (snapshot: ChatDebugSnapshot) => boolean
  private promptMeta?: { version: string; sections: ChatDebugPromptSection[] }
  /** 排队的用户消息真正送进模型之前调用；用于在送达前换上最新的系统提示词。 */
  private beforeQueuedUserMessage?: () => Promise<void>
  private readonly internalQueue: string[] = []
  /** 排队中的用户消息：成员正在生成时，幕僚长发来的消息先排队再送达。 */
  private readonly userQueue: ChatMessage[] = []
  private draining = false
  private initialMessages: ChatMessage[]

  private systemPrompt: string
  private session: AgentSessionHandle | null = null
  private creating: Promise<void> | null = null
  private pendingRun: PendingRun | null = null
  /** 会话还没建好时收到的系统回执；建好后按顺序补进模型上下文。 */
  private readonly pendingContext: string[] = []
  /** 合并窗口里积压的增量；chunks 保持到达顺序（part 可能交错）。 */
  private streamBatch: { messageId: string; chunks: StreamBatchChunk[] } | null = null
  private streamFlushTimer: ReturnType<typeof setTimeout> | null = null
  private lastStreamFlushAt = 0
  private epoch = 0
  private closed = false
  private state: ChatSessionState

  constructor(options: ConversationServiceOptions) {
    this.conversationId = options.conversationId
    this.kind = options.kind
    this.subjectName = options.subjectName
    this.subjectTitle = options.subjectTitle
    this.organizationId = options.organizationId
    this.workingDir = options.workingDir
    this.systemPrompt = options.systemPrompt
    this.backend = options.backend
    this.emit = options.emit
    this.customTools = options.customTools
    this.memberSession = options.session ?? null
    this.sessionFile = options.sessionFile
    this.sessionDir = options.sessionDir
    this.persistSession = options.persistSession ?? false
    this.disableToolSearch = options.disableToolSearch ?? false
    this.onSessionFile = options.onSessionFile
    this.onMessage = options.onMessage
    this.onRunSettled = options.onRunSettled
    this.onResetHistory = options.onResetHistory
    this.model = options.model
    this.modelRuntime = options.modelRuntime
    this.thinkingLevel = options.thinkingLevel
    this.historyClearedAt = options.historyClearedAt ?? null

    this.onRoundSnapshot = options.onRoundSnapshot
    this.promptMeta = options.promptMeta
    this.initialMessages = options.initialMessages ?? []

    this.state = {
      ...EMPTY_CHAT_STATE,
      conversationId: this.conversationId,
      kind: this.kind,
      subjectName: this.subjectName,
      subjectTitle: this.subjectTitle,
      organizationId: this.organizationId,
      sessionId: this.memberSession?.id ?? null,
      sessionTitle: this.memberSession?.title ?? null,
      sessionStatus: this.memberSession?.status ?? null,
      readOnlyReason: readOnlyReasonFor(this.memberSession?.status ?? null),
      statusText: `${this.subjectName} 会话尚未开始`,
      debugSnapshotAt: options.initialDebugSnapshotAt ?? null,
      historyClearedAt: this.historyClearedAt,
      messages: this.initialMessages.map((message) => ({ ...message }))
    }
  }

  getState(): ChatSessionState {
    return {
      ...this.state,
      messages: this.state.messages.map((message) => cloneChatMessage(message))
    }
  }

  appendVaultRequestCard(part: ChatVaultRequestPart): boolean {
    return this.appendRequestCard(part)
  }

  appendProviderKeyCard(part: ChatProviderKeyRequestPart): boolean {
    return this.appendRequestCard(part)
  }

  /**
   * 把需要用户填写值的卡片挂到当前助手消息。卡片插在工具段之后；
   * 若当前还有流式正文，先收口再插入，保证顺序与真实执行一致。
   */
  private appendRequestCard(
    part: ChatVaultRequestPart | ChatProviderKeyRequestPart
  ): boolean {
    const run = this.pendingRun
    if (!run) return false
    this.flushStreamDeltas()
    this.completeActivePart(run)
    const index = run.parts.findIndex((item) => item.id === part.id)
    if (index === -1) run.parts.push(part)
    else run.parts[index] = part
    if (!this.patchAssistantData(run.assistantId, { parts: this.cloneParts(run.parts) })) {
      return false
    }
    // 卡片一出现就落库：进程被强杀时，重启后至少能把它标成失效，而不是静默消失。
    const persisted = this.state.messages.find((message) => message.id === run.assistantId)
    if (persisted) {
      this.onMessage?.({ ...persisted, parts: this.cloneParts(run.parts) })
    }
    this.emit({
      type: 'part',
      conversationId: this.conversationId,
      messageId: run.assistantId,
      part: cloneChatMessagePart(part)
    })
    return true
  }

  updateVaultRequestCard(part: ChatVaultRequestPart): boolean {
    return this.updateRequestCard(part)
  }

  updateProviderKeyCard(part: ChatProviderKeyRequestPart): boolean {
    return this.updateRequestCard(part)
  }

  /** 卡片状态变化：优先更新当前 run；已经收口的消息也能原地更新并落库。 */
  private updateRequestCard(
    part: ChatVaultRequestPart | ChatProviderKeyRequestPart
  ): boolean {
    const run = this.pendingRun
    if (run) {
      const index = run.parts.findIndex((item) => item.id === part.id)
      if (index !== -1) {
        run.parts[index] = part
        if (this.patchAssistantData(run.assistantId, { parts: this.cloneParts(run.parts) })) {
          const persisted = this.state.messages.find(
            (message) => message.id === run.assistantId
          )
          if (persisted) {
            this.onMessage?.({ ...persisted, parts: this.cloneParts(run.parts) })
          }
          this.emit({
            type: 'part',
            conversationId: this.conversationId,
            messageId: run.assistantId,
            part: cloneChatMessagePart(part)
          })
          return true
        }
      }
    }

    const index = this.state.messages.findIndex((message) =>
      message.parts?.some((item) => item.id === part.id)
    )
    if (index === -1) return false
    const messages = this.state.messages.slice()
    const next = applyMessagePart(messages[index], part)
    messages[index] = next
    this.state = {
      ...this.state,
      messages,
      updatedAt: new Date().toISOString()
    }
    this.onMessage?.(next)
    this.emit({
      type: 'part',
      conversationId: this.conversationId,
      messageId: next.id,
      part: cloneChatMessagePart(part)
    })
    return true
  }

  /** 创建会话（幂等）。runtime 预热与第一次发送前都会调用。 */
  async ensureSession(): Promise<void> {
    if (this.closed) throw new Error(`${this.subjectName} 会话已关闭。`)
    if (this.session) return
    if (this.creating) return this.creating

    const epoch = this.epoch
    this.patchState({
      phase: 'starting',
      statusText: `正在创建 ${this.subjectName} 会话…`,
      error: null
    })

    const creating = (async (): Promise<void> => {
      try {
        const handle = await this.backend.create({
          cwd: this.workingDir,
          systemPrompt: this.systemPrompt,
          onEvent: (event) => this.handleBackendEvent(event),
          customTools: this.customTools,
          sessionFile: this.sessionFile,
          sessionDir: this.sessionDir,
          persistSession: this.persistSession,
          disableToolSearch: this.disableToolSearch,
          model: this.model,
          modelRuntime: this.modelRuntime,
          thinkingLevel: this.thinkingLevel
        })

        // 创建期间用户开始了新对话 / 关闭了 Raya：丢弃刚建好的会话。
        if (this.closed || epoch !== this.epoch) {
          await handle.close()
          return
        }

        this.session = handle
        if (this.pendingContext.length > 0 && handle.appendContext) {
          for (const text of this.pendingContext.splice(0)) handle.appendContext(text)
        }
        if (handle.sessionFile) {
          this.sessionFile = handle.sessionFile
          this.onSessionFile?.(handle.sessionFile)
        }
        this.patchState({
          piSessionId: handle.id,
          phase: 'ready',
          statusText: `${this.subjectName} 会话已就绪`,
          model: handle.modelLabel,
          error: null,
          errorCode: null
        })
        console.log(
          `[raya:chat] session ready conversation=${this.conversationId} id=${handle.id} model=${handle.modelLabel ?? 'unknown'}`
        )
      } catch (error) {
        const failure = classifySessionError(error, this.subjectName)
        const message = `${this.subjectName} 会话创建失败。${failure.message}`
        this.appendSystemMessage(message)
        this.patchState({
          phase: 'error',
          statusText: `${this.subjectName} 会话创建失败`,
          error: message,
          errorCode: failure.code
        })
        console.error(
          `[raya:chat] session create failed conversation=${this.conversationId}: ${failure.message}`
        )
        throw new Error(message)
      }
    })()

    this.creating = creating
    try {
      await creating
    } finally {
      if (this.creating === creating) this.creating = null
    }
  }

  setBeforeQueuedUserMessage(hook: () => Promise<void>): void {
    this.beforeQueuedUserMessage = hook
  }

  /**
   * 空闲时只换底层会话的系统提示词，保留本服务的消息、排队消息与会话文件。
   *
   * 用于排队消息送达前应用提示词章节变更：此时不能销毁整个服务，
   * 否则排队中的消息会被一起丢掉。底层会话按原 JSONL 文件重新打开，上下文不丢。
   */
  async reloadSystemPrompt(
    systemPrompt: string,
    promptMeta?: { version: string; sections: ChatDebugPromptSection[] }
  ): Promise<void> {
    if (this.closed || this.pendingRun) return
    this.systemPrompt = systemPrompt
    if (promptMeta) this.promptMeta = promptMeta
    this.epoch += 1
    const creating = this.creating
    if (creating) await creating.catch(() => undefined)
    const current = this.session
    this.session = null
    if (current) {
      try {
        await current.close()
      } catch (error) {
        console.error(
          '[raya:chat] close session for prompt reload failed conversation=' + this.conversationId,
          error
        )
      }
    }
    await this.ensureSession()
    console.log('[raya:chat] system prompt reloaded conversation=' + this.conversationId)
  }

  /** 模型设置生效后切换已打开会话的模型；未创建的会话下次创建时自动使用新模型。 */
  async applyModel(model: unknown, label: string): Promise<void> {
    if (!this.session?.setModel) return
    try {
      await this.session.setModel(model)
      this.patchState({ model: label })
    } catch (error) {
      console.error(`[raya:chat] apply model failed conversation=${this.conversationId}`, error)
    }
  }

  /**
   * 每轮开始前保存一份实际生效的调试快照。
   *
   * 必须在 ensureSession 之后调用：SDK 的 systemPrompt / 工具集只有会话建立后
   * 才是最终生效版本。保存失败不影响本轮对话。
   */
  private captureDebugSnapshot(): ChatDebugSnapshot | null {
    if (!this.onRoundSnapshot) return null
    const session = this.session
    if (!session) return null

    let info: SessionDebugInfo | null = null
    try {
      info = session.debugInfo?.() ?? null
    } catch (error) {
      console.error(
        `[raya:chat] read live debug info failed conversation=${this.conversationId}`,
        error
      )
    }

    const snapshot: ChatDebugSnapshot = {
      conversationId: this.conversationId,
      capturedAt: new Date().toISOString(),
      model: info?.model ?? this.state.model ?? null,
      systemPrompt: info?.systemPrompt ?? this.systemPrompt,
      ...(this.promptMeta
        ? {
            promptVersion: this.promptMeta.version,
            promptSections: this.promptMeta.sections
          }
        : {}),
      tools: info?.tools ?? debugToolsFromRaw(this.customTools)
    }

    try {
      return this.onRoundSnapshot(snapshot) ? snapshot : null
    } catch (error) {
      console.error(
        `[raya:chat] capture debug snapshot failed conversation=${this.conversationId}`,
        error
      )
      return null
    }
  }

  /**
   * 送一条用户消息进会话。
   *
   * 成员正在生成时：
   * - 默认（allowQueue）排队：消息立刻可见，等这一轮结束后再送达模型；
   * - interrupt 为真则插话：这条消息排到队列最前面，并打断当前这一轮，
   *   立刻作为新的一轮发出去。被打断的那一轮不计入轮次，已生成的部分保留；
   * - 两者都没有时按原来的方式报错（界面上的用户输入保持这个行为）。
   */
  async sendUserMessage(
    text: string,
    options: { allowQueue?: boolean; interrupt?: boolean } = {}
  ): Promise<{ queued: boolean; interrupted: boolean }> {
    const trimmed = text.trim()
    if (!trimmed) throw new Error('消息不能为空。')
    if (this.closed) throw new Error(`${this.subjectName} 会话已关闭，请开启新对话。`)
    if (this.state.readOnlyReason) throw new Error(this.state.readOnlyReason)
    if (this.pendingRun) {
      if (options.interrupt === true) {
        // 先把插话消息放到队列最前面，再打断当前这一轮：回合结束后排空队列时，
        // 插话消息优先于此前排队的消息。
        this.enqueueUserMessage(trimmed, true)
        await this.cancel()
        await this.drainQueues()
        return { queued: false, interrupted: true }
      }
      if (!options.allowQueue) {
        throw new Error(`${this.subjectName} 正在生成回复，请先等待或点击“停止生成”。`)
      }
      this.enqueueUserMessage(trimmed)
      return { queued: true, interrupted: false }
    }
    await this.startSend(trimmed)
    return { queued: false, interrupted: false }
  }

  /**
   * 排队中的用户消息：先落库并显示，等这一轮结束后再送进模型。
   * 消息本体留在队列里，轮到它时不再重复插入一次。
   */
  private enqueueUserMessage(text: string, front = false): void {
    const message: ChatMessage = {
      id: `user-${randomUUID()}`,
      role: 'user',
      text,
      status: 'complete',
      createdAt: new Date().toISOString()
    }
    if (front) this.userQueue.unshift(message)
    else this.userQueue.push(message)
    this.state = {
      ...this.state,
      messages: [...this.state.messages, message],
      updatedAt: new Date().toISOString()
    }
    this.flushStreamDeltas()
    this.emit({ type: 'state', state: this.getState() })
    this.onMessage?.(message)
  }

  /** 启动一次生成，立即返回（真正的生成在后台进行，结果通过事件推送）。 */
  async startSend(text: string): Promise<void> {
    const trimmed = text.trim()
    if (!trimmed) throw new Error('消息不能为空。')
    if (this.closed) throw new Error(`${this.subjectName} 会话已关闭，请开启新对话。`)
    if (this.state.readOnlyReason) throw new Error(this.state.readOnlyReason)
    if (this.pendingRun) {
      throw new Error(`${this.subjectName} 正在生成回复，请先等待或点击“停止生成”。`)
    }

    await this.ensureSession()
    if (!this.session) throw new Error(`${this.subjectName} 会话不可用，请重试。`)
    if (this.pendingRun) {
      throw new Error(`${this.subjectName} 正在生成回复，请先等待或点击“停止生成”。`)
    }

    const userMessage: ChatMessage = {
      id: `user-${randomUUID()}`,
      role: 'user',
      text: trimmed,
      status: 'complete',
      createdAt: new Date().toISOString()
    }
    await this.beginRun(userMessage, trimmed, true)
  }

  /**
   * 真正起一轮：插入助手占位并后台生成。
   *
   * showUserMessage 为 false 时，用户消息已经显示并落库过（例如排队中的消息），
   * 这里只补助手占位，绝不重复插入同一条用户消息。
   */
  private async beginRun(
    userMessage: ChatMessage,
    text: string,
    showUserMessage: boolean
  ): Promise<void> {
    const debugSnapshot = this.captureDebugSnapshot()
    const assistantId = `assistant-${randomUUID()}`
    const now = userMessage.createdAt
    const assistantMessage: ChatMessage = {
      id: assistantId,
      role: 'assistant',
      text: '',
      status: 'streaming',
      createdAt: now,
      parts: []
    }

    this.pendingRun = {
      assistantId,
      buffer: '',
      reasoning: '',
      tools: [],
      parts: [],
      activePartId: null,
      cancelled: false
    }
    this.patchState({
      phase: 'streaming',
      statusText: `${this.subjectName} 正在生成回复…`,
      error: null,
      debugSnapshotAt: debugSnapshot?.capturedAt ?? this.state.debugSnapshotAt,
      messages: showUserMessage
        ? [...this.state.messages, userMessage, assistantMessage]
        : [...this.state.messages, assistantMessage]
    })
    if (showUserMessage) {
      this.onMessage?.(userMessage)
    }

    console.log(`[raya:chat] conversation=${this.conversationId} user: ${text}`)
    void this.runPrompt(text)
  }

  /** 取消当前生成，并等待底层会话回到空闲。 */
  async cancel(): Promise<void> {
    const run = this.pendingRun
    if (!run) return

    run.cancelled = true
    this.patchState({
      phase: 'cancelling',
      statusText: '正在取消生成…'
    })

    try {
      await this.session?.cancel()
    } catch (error) {
      console.error('[raya:chat] cancel failed', error)
    }

    if (this.pendingRun?.assistantId === run.assistantId) {
      this.finishRun('cancelled')
    }
  }

  /** 关闭旧会话并创建一个全新的空会话。 */
  async newConversation(): Promise<void> {
    console.log(`[raya:chat] new conversation requested conversation=${this.conversationId}`)
    if (this.pendingRun) {
      await this.cancel()
    }
    await this.resetInternal(`正在创建新的 ${this.subjectName} 会话…`)
    try {
      await this.ensureSession()
    } catch {
      // ensureSession 已经把可读错误写入 state，这里不重复抛出。
    }
  }

  /** Raya 退出 / 会话彻底关闭。 */
  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    this.epoch += 1
    this.discardStreamDeltas()
    // 关闭时若还有生成中的回合，不能把占位消息静默丢掉：留下已生成的部分
    // 并标成「已取消」；一个字都没有时补一条可见的中断提示。
    if (this.pendingRun) this.markRunInterrupted()
    this.pendingRun = null
    this.internalQueue.length = 0
    this.userQueue.length = 0

    const creating = this.creating
    if (creating) {
      await creating.catch(() => undefined)
    }

    const current = this.session
    this.session = null
    if (current) {
      try {
        await current.close()
      } catch (error) {
        console.error(`[raya:chat] dispose session failed conversation=${this.conversationId}`, error)
      }
    }

    this.patchState({
      phase: 'closed',
      statusText: `${this.subjectName} 会话已关闭`
    })
    console.log(`[raya:chat] session closed conversation=${this.conversationId}`)
  }

  private async resetInternal(statusText: string): Promise<void> {
    this.epoch += 1
    // 旧回合的增量不能跟着新会话一起到界面。
    this.discardStreamDeltas()

    const creating = this.creating
    if (creating) {
      await creating.catch(() => undefined)
    }

    this.pendingRun = null
    this.internalQueue.length = 0
    this.userQueue.length = 0
    const current = this.session
    this.session = null
    if (current) {
      try {
        await current.close()
      } catch (error) {
        console.error(
          `[raya:chat] close previous session failed conversation=${this.conversationId}`,
          error
        )
      }
    }

    // 新对话 / 配置重置后必须新建 PI 会话文件，不能重开旧 JSONL。
    this.sessionFile = null
    let clearedAt: string | null = null
    try {
      clearedAt = this.onResetHistory?.() ?? null
    } catch (error) {
      console.error(
        `[raya:chat] onResetHistory failed conversation=${this.conversationId}`,
        error
      )
    }
    this.historyClearedAt = clearedAt

    this.state = {
      ...EMPTY_CHAT_STATE,
      conversationId: this.conversationId,
      kind: this.kind,
      subjectName: this.subjectName,
      subjectTitle: this.subjectTitle,
      organizationId: this.organizationId,
      sessionId: this.memberSession?.id ?? null,
      sessionTitle: this.memberSession?.title ?? null,
      sessionStatus: this.memberSession?.status ?? null,
      readOnlyReason: readOnlyReasonFor(this.memberSession?.status ?? null),
      historyClearedAt: this.historyClearedAt,
      updatedAt: new Date().toISOString(),
      statusText,
      messages: []
    }
    this.emit({ type: 'state', state: this.getState() })
  }

  /**
   * 思考级别变更后应用到已打开会话；null 表示恢复本机默认，
   * 没有「取消设置」的运行时 API，留给下次重建会话生效。
   */
  async applyThinkingLevel(level: ModelThinkingLevel | null): Promise<void> {
    if (!level || !this.session?.setThinkingLevel) return
    try {
      await this.session.setThinkingLevel(level)
    } catch (error) {
      console.error(
        `[raya:chat] apply thinking level failed conversation=${this.conversationId}`,
        error
      )
    }
  }

  /**
   * 把系统通知（例如执行者汇报）送进这个会话。
   *
   * 可见消息是一条 system 消息；模型上下文里是一条用户侧通知，触发一次正常生成。
   * 若当前正在生成，通知排队，等当前轮结束后再处理，避免并发覆盖 pendingRun。
   */
  async injectInternalPrompt(promptText: string, noticeText: string): Promise<void> {
    if (this.closed) return
    try {
      await this.ensureSession()
    } catch {
      return
    }
    if (this.closed) return

    const notice: ChatMessage = {
      id: `system-${randomUUID()}`,
      role: 'system',
      text: noticeText,
      status: 'complete',
      createdAt: new Date().toISOString()
    }
    this.state = {
      ...this.state,
      messages: [...this.state.messages, notice],
      updatedAt: new Date().toISOString()
    }
    this.flushStreamDeltas()
    this.emit({ type: 'state', state: this.getState() })
    this.onMessage?.(notice)

    if (this.pendingRun) {
      this.internalQueue.push(promptText)
      return
    }
    this.startInternalRun(promptText)
  }

  /**
   * 追加一条系统回执：既显示在会话里，也写进模型上下文，下一轮不会再说「数据没变」。
   * 不触发模型生成。
   */
  appendAgentNotice(text: string): void {
    this.appendVisibleNotice(text)
    if (this.session?.appendContext) {
      this.session.appendContext(text)
    } else {
      this.pendingContext.push(text)
    }
  }

  /** 只追加一条可见系统消息，不触发模型生成（例如派发成功的回执）。 */
  appendVisibleNotice(text: string): void {
    const notice: ChatMessage = {
      id: `system-${randomUUID()}`,
      role: 'system',
      text,
      status: 'complete',
      createdAt: new Date().toISOString()
    }
    this.state = {
      ...this.state,
      messages: [...this.state.messages, notice],
      updatedAt: new Date().toISOString()
    }
    this.flushStreamDeltas()
    this.emit({ type: 'state', state: this.getState() })
    this.onMessage?.(notice)
  }

  /** 同步会话状态到会话状态；关闭或失败后禁止继续发送。状态没变时不广播，避免预览刷新形成回环。 */
  updateSessionState(session: SessionRecord): void {
    const readOnlyReason = readOnlyReasonFor(session.status)
    if (
      this.state.sessionStatus === session.status &&
      this.state.readOnlyReason === readOnlyReason
    ) {
      return
    }
    this.patchState({ sessionStatus: session.status, readOnlyReason })
  }

  private startInternalRun(text: string): void {
    if (this.closed) return
    if (this.pendingRun) {
      this.internalQueue.push(text)
      return
    }

    const debugSnapshot = this.captureDebugSnapshot()
    const assistantId = `assistant-${randomUUID()}`
    const assistantMessage: ChatMessage = {
      id: assistantId,
      role: 'assistant',
      text: '',
      status: 'streaming',
      createdAt: new Date().toISOString(),
      parts: []
    }

    this.pendingRun = {
      assistantId,
      buffer: '',
      reasoning: '',
      tools: [],
      parts: [],
      activePartId: null,
      cancelled: false
    }
    this.patchState({
      phase: 'streaming',
      statusText: `${this.subjectName} 正在处理系统通知…`,
      error: null,
      debugSnapshotAt: debugSnapshot?.capturedAt ?? this.state.debugSnapshotAt,
      messages: [...this.state.messages, assistantMessage]
    })
    void this.runPrompt(text)
  }

  /**
   * 回合结束后把排队的东西送出去。
   *
   * 用户消息优先：它是幕僚长真正发来的指令；系统通知其次。
   * 整个过程串行：一次只起一轮，避免两个队列抢同一个 pendingRun。
   */
  private async drainQueues(): Promise<void> {
    if (this.draining) return
    this.draining = true
    try {
      for (;;) {
        if (this.closed || this.pendingRun) return
        if (this.userQueue.length > 0) {
          // 会话已经关闭 / 失败：排队里的消息不再送达。
          if (this.state.readOnlyReason) {
            this.userQueue.length = 0
            return
          }
          const queued = this.userQueue.shift()
          if (!queued) break
          try {
            if (this.beforeQueuedUserMessage) {
              await this.beforeQueuedUserMessage().catch((error: unknown) => {
                console.error(
                  '[raya:chat] before queued message hook failed conversation=' + this.conversationId,
                  error
                )
              })
            }
            await this.ensureSession()
            if (!this.session) throw new Error(`${this.subjectName} 会话不可用，请重试。`)
            await this.beginRun(queued, queued.text, false)
          } catch (error) {
            console.error(
              `[raya:chat] queued message failed conversation=${this.conversationId}`,
              error
            )
          }
          continue
        }
        if (this.internalQueue.length > 0) {
          const next = this.internalQueue.shift()
          if (!next) break
          this.startInternalRun(next)
          continue
        }
        return
      }
    } finally {
      this.draining = false
    }
  }

  private async runPrompt(text: string): Promise<void> {
    const session = this.session
    if (!session) return

    try {
      const finalText = await session.send(text)
      this.finishRun('complete', finalText)
    } catch (error) {
      const run = this.pendingRun
      if (!run) return

      if (run.cancelled || isAbortError(error)) {
        this.finishRun('cancelled')
        return
      }

      const failure = classifySessionError(error, this.subjectName, {
        providerLabel: this.session?.modelLabel ?? null
      })
      this.failRun(failure.message, failure.code)
    }
  }

  private handleBackendEvent(event: SessionBackendEvent): void {
    if (event.type === 'status') {
      if (this.pendingRun) {
        this.patchState({ statusText: event.text })
      }
      return
    }

    const run = this.pendingRun
    if (!run || run.cancelled) return

    if (event.type === 'reasoning') {
      if (!event.delta) return
      const part = this.ensureStreamingPart(run, 'reasoning')
      part.text += event.delta
      run.reasoning += event.delta
      if (
        this.patchAssistantData(run.assistantId, {
          reasoning: run.reasoning,
          parts: this.cloneParts(run.parts)
        })
      ) {
        this.queueStreamDelta('reasoning', run.assistantId, part.id, event.delta)
      }
      return
    }

    if (event.type === 'tool') {
      // 工具段必须排在它之前的增量之后：先把积压的正文 / 思考推出去，再关闭当前段。
      this.flushStreamDeltas()
      this.completeActivePart(run)
      run.tools = applyToolEvent(run.tools, event.tool)
      const tool = run.tools.find((item) => item.id === event.tool.id) ?? event.tool
      const partId = `tool:${event.tool.id}`
      this.upsertToolPart(run, partId, tool)
      if (
        this.patchAssistantData(run.assistantId, {
          tools: run.tools.slice(),
          parts: this.cloneParts(run.parts)
        })
      ) {
        this.emit({
          type: 'tool',
          conversationId: this.conversationId,
          messageId: run.assistantId,
          partId,
          tool: { ...tool }
        })
      }
      return
    }

    // 正文段
    if (!event.delta) return
    const part = this.ensureStreamingPart(run, 'text')
    part.text += event.delta
    run.buffer += event.delta
    if (
      !this.patchAssistantData(run.assistantId, {
        text: run.buffer,
        parts: this.cloneParts(run.parts)
      })
    ) {
      return
    }

    this.queueStreamDelta('text', run.assistantId, part.id, event.delta)
  }

  /**
   * 取当前正在生长的正文 / 思考段；类型切换时关闭旧段并创建新段。
   * 每次创建/关闭都会发 part 快照，保证界面在增量到达前就知道段落边界。
   */
  private ensureStreamingPart(
    run: PendingRun,
    kind: 'text' | 'reasoning'
  ): ChatTextPart | ChatReasoningPart {
    const active = run.activePartId
      ? run.parts.find((part) => part.id === run.activePartId)
      : undefined
    if (active && active.kind === kind) {
      return active
    }

    // 旧段可能还有积压的增量：先推完，再声明它已完成。
    this.flushStreamDeltas()
    this.completeActivePart(run)

    const part: ChatTextPart | ChatReasoningPart = {
      id: `part-${randomUUID()}`,
      kind,
      status: 'streaming',
      text: ''
    }
    run.parts.push(part)
    run.activePartId = part.id
    this.emit({
      type: 'part',
      conversationId: this.conversationId,
      messageId: run.assistantId,
      part: cloneChatMessagePart(part)
    })
    return part
  }

  /** 关闭当前正文 / 思考段，并通知界面该段已结束。 */
  private completeActivePart(run: PendingRun): void {
    const id = run.activePartId
    run.activePartId = null
    if (!id) return
    const index = run.parts.findIndex((part) => part.id === id)
    if (index === -1) return
    const part = run.parts[index]
    if (part.kind === 'tool' || part.status === 'complete') return
    const completed = { ...part, status: 'complete' as const }
    run.parts[index] = completed
    this.emit({
      type: 'part',
      conversationId: this.conversationId,
      messageId: run.assistantId,
      part: cloneChatMessagePart(completed)
    })
  }

  /** 工具段按 partId 幂等 upsert；状态跟随 tool.status。 */
  private upsertToolPart(run: PendingRun, partId: string, tool: ChatToolCall): void {
    const index = run.parts.findIndex((part) => part.id === partId)
    const status: 'streaming' | 'complete' = tool.status === 'running' ? 'streaming' : 'complete'
    if (index === -1) {
      const part: ChatToolPart = {
        id: partId,
        kind: 'tool',
        status,
        tool: { ...tool }
      }
      run.parts.push(part)
      return
    }
    const part = run.parts[index]
    if (part.kind !== 'tool') return
    run.parts[index] = { ...part, status, tool: { ...part.tool, ...tool } }
  }

  private cloneParts(parts: ChatMessagePart[]): ChatMessagePart[] {
    return parts.map(cloneChatMessagePart)
  }

  /**
   * 把流式增量按短窗口合并后推送（首块 16ms，持续流 64ms）。
   *
   * chunks 保留 part 的先后顺序；状态本身仍然逐条即时更新，
   * 只有「跨进程事件」被合批，界面看到的仍然是连续的增量拼接。
   */
  private queueStreamDelta(
    kind: 'text' | 'reasoning',
    messageId: string,
    partId: string,
    delta: string
  ): void {
    if (!delta) return
    if (this.streamBatch && this.streamBatch.messageId !== messageId) {
      this.flushStreamDeltas()
    }
    const batch =
      this.streamBatch ?? (this.streamBatch = { messageId, chunks: [] })
    const last = batch.chunks[batch.chunks.length - 1]
    if (last && last.partId === partId && last.kind === kind) {
      last.delta += delta
    } else {
      batch.chunks.push({ partId, kind, delta })
    }

    if (this.streamFlushTimer) return
    const now = Date.now()
    const delay =
      now - this.lastStreamFlushAt < STREAM_BURST_GAP_MS
        ? STREAM_FLUSH_MS
        : STREAM_FIRST_FLUSH_MS
    this.streamFlushTimer = setTimeout(() => {
      this.streamFlushTimer = null
      this.flushStreamDeltas()
    }, delay)
    this.streamFlushTimer.unref?.()
  }

  /** 立即按顺序推送积压增量。任何 state / part / tool 事件之前都调用。 */
  private flushStreamDeltas(): void {
    if (this.streamFlushTimer) {
      clearTimeout(this.streamFlushTimer)
      this.streamFlushTimer = null
    }
    const batch = this.streamBatch
    if (!batch) return
    this.streamBatch = null
    this.lastStreamFlushAt = Date.now()

    for (const chunk of batch.chunks) {
      if (chunk.kind === 'text') {
        this.emit({
          type: 'delta',
          conversationId: this.conversationId,
          messageId: batch.messageId,
          partId: chunk.partId,
          delta: chunk.delta
        })
      } else {
        this.emit({
          type: 'reasoning',
          conversationId: this.conversationId,
          messageId: batch.messageId,
          partId: chunk.partId,
          delta: chunk.delta
        })
      }
    }
  }

  /** 丢弃积压增量（会话被重置 / 关闭时使用，避免旧回合的尾巴混进新状态）。 */
  private discardStreamDeltas(): void {
    if (this.streamFlushTimer) {
      clearTimeout(this.streamFlushTimer)
      this.streamFlushTimer = null
    }
    this.streamBatch = null
  }

  /**
   * 只改一条消息的正文 / 思考 / 工具 / parts，不广播 state（高频，走增量事件）。
   * 返回 false 表示目标消息已经不在 state 里（例如刚被新对话重置）。
   */
  private patchAssistantData(id: string, patch: Partial<ChatMessage>): boolean {
    const index = this.state.messages.findIndex((message) => message.id === id)
    if (index === -1) return false
    const messages = this.state.messages.slice()
    messages[index] = { ...messages[index], ...patch }
    this.state = {
      ...this.state,
      messages,
      updatedAt: new Date().toISOString()
    }
    return true
  }

  /** 收口时把有序 parts 与汇总字段挂到助手消息上，并把所有段标记完成。 */
  private settleExtras(message: ChatMessage, run: PendingRun): ChatMessage {
    const settled: ChatMessage = { ...message }
    if (run.reasoning) settled.reasoning = run.reasoning
    if (run.tools.length > 0) settled.tools = run.tools.map((tool) => ({ ...tool }))
    settled.parts = run.parts.map((part) => {
      if (part.kind === 'tool') {
        return { ...part, status: 'complete' as const, tool: { ...part.tool } }
      }
      return { ...part, status: 'complete' as const }
    })
    run.activePartId = null
    return settled
  }

  /**
   * 会话在生成过程中被关闭：把流式占位消息收口成可见的「已取消」，持久化已生成的部分；
   * 若还没有任何内容，则追加一条系统提示，避免只剩用户消息、界面看起来什么都没发生。
   * 这里不触发 onRunSettled / 队列，避免关闭路径再创建会话或继续生成。
   */
  private markRunInterrupted(): void {
    const run = this.pendingRun
    if (!run) return
    const index = this.state.messages.findIndex((message) => message.id === run.assistantId)
    if (index === -1) return

    const messages = this.state.messages.slice()
    const interruptedAt = completionTimestamp(messages[index].createdAt)
    messages[index] = this.settleExtras(
      {
        ...messages[index],
        text: run.buffer,
        status: 'cancelled',
        createdAt: interruptedAt
      },
      run
    )
    this.onMessage?.(messages[index])

    if (!run.buffer.trim()) {
      const notice: ChatMessage = {
        id: `system-${randomUUID()}`,
        role: 'system',
        text: '生成已中断：会话关闭时这条回复还没有完成。已保留你的提问，可以重新发送。',
        status: 'complete',
        createdAt: completionTimestamp(interruptedAt)
      }
      messages.push(notice)
      this.onMessage?.(notice)
    }

    this.state = {
      ...this.state,
      phase: 'cancelled',
      statusText: '生成已中断：会话已关闭',
      messages,
      updatedAt: new Date().toISOString()
    }
    this.flushStreamDeltas()
    this.emit({ type: 'state', state: this.getState() })
  }

  private finishRun(status: 'complete' | 'cancelled', finalText?: string): void {
    const run = this.pendingRun
    if (!run) return

    const index = this.state.messages.findIndex((message) => message.id === run.assistantId)
    if (index === -1) {
      this.pendingRun = null
      this.discardStreamDeltas()
      return
    }

    // 流式增量优先；没有增量时回退到后端返回的最终文本。
    const text = run.buffer.length > 0 ? run.buffer : (finalText ?? '')

    // 个别后端只在 send() 返回全文、不推 text_delta：补一个正文段，保证有序渲染不丢正文。
    if (text && !run.parts.some((part) => part.kind === 'text' && part.text.length > 0)) {
      run.parts.push({
        id: `part-${randomUUID()}`,
        kind: 'text',
        status: 'complete',
        text
      })
    }

    if (status === 'complete' && text.trim().length === 0) {
      // 保留 pendingRun，交给 failRun 标记该条 assistant 消息并追加中文错误说明。
      this.failRun(EMPTY_REPLY_MESSAGE, 'empty_reply')
      return
    }

    this.pendingRun = null
    const messages = this.state.messages.slice()
    messages[index] = this.settleExtras(
      {
        ...messages[index],
        text,
        // 占位消息在发送时就已插入以便显示骨架；完成时写入真实完成时间，
        // 否则回复与用户消息同一时间戳，按时间排序后会退化成随机顺序。
        createdAt: completionTimestamp(messages[index].createdAt),
        status: status === 'cancelled' ? 'cancelled' : 'complete'
      },
      run
    )

    this.patchState({
      phase: status === 'cancelled' ? 'cancelled' : 'ready',
      statusText:
        status === 'cancelled'
          ? '上一次生成已取消'
          : `${this.subjectName} 会话已就绪`,
      error: null,
      errorCode: null,
      messages
    })

    const finalMessage = messages[index]
    this.onMessage?.(finalMessage)
    this.onRunSettled?.({
      status: status === 'cancelled' ? 'cancelled' : 'complete',
      finalText: text
    })

    console.log(`[raya:chat] assistant conversation=${this.conversationId} textLength=${text.length}`)
    console.log(
      `[raya:chat] assistant extras conversation=${this.conversationId} reasoningLength=${run.reasoning.length} tools=${run.tools.length} toolOutput=${run.tools.reduce((sum, tool) => sum + (tool.output?.length ?? 0), 0)}`
    )
    if (text) {
      console.log(`[raya:chat] assistant: ${text}`)
    }
    void this.drainQueues()
  }

  private failRun(message: string, code: ChatErrorCode = 'unknown'): void {
    const run = this.pendingRun
    if (!run) return
    this.pendingRun = null

    const index = this.state.messages.findIndex((item) => item.id === run.assistantId)
    const messages = this.state.messages.slice()
    const failedAt =
      index === -1 ? new Date().toISOString() : completionTimestamp(messages[index].createdAt)
    if (index !== -1) {
      messages[index] = this.settleExtras(
        {
          ...messages[index],
          status: 'error',
          createdAt: failedAt
        },
        run
      )
    }
    messages.push({
      id: `system-${randomUUID()}`,
      role: 'system',
      text: message,
      status: 'error',
      createdAt: completionTimestamp(failedAt)
    })

    this.patchState({
      phase: 'error',
      statusText: `${this.subjectName} 生成失败`,
      error: message,
      errorCode: code,
      messages
    })
    const failedAssistant = messages.find((item) => item.id === run.assistantId)
    if (failedAssistant) this.onMessage?.(failedAssistant)
    const systemMessage = messages[messages.length - 1]
    if (systemMessage && systemMessage.role === 'system') this.onMessage?.(systemMessage)
    this.onRunSettled?.({ status: 'error', finalText: message })
    console.error(`[raya:chat] generation failed conversation=${this.conversationId}: ${message}`)
    void this.drainQueues()
  }

  private appendSystemMessage(text: string): void {
    const message: ChatMessage = {
      id: `system-${randomUUID()}`,
      role: 'system',
      text,
      status: 'error',
      createdAt: new Date().toISOString()
    }
    this.state = {
      ...this.state,
      messages: [...this.state.messages, message]
    }
    this.onMessage?.(message)
  }

  private patchState(patch: Partial<ChatSessionState>): void {
    // 状态里已经包含最新文本：先推完积压增量，避免界面先收到 state、
    // 再收到更旧的 delta（拼接顺序会错位）。
    this.flushStreamDeltas()
    this.state = {
      ...this.state,
      ...patch,
      updatedAt: new Date().toISOString()
    }
    this.emit({ type: 'state', state: this.getState() })
  }
}
