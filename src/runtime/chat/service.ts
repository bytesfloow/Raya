/**
 * 单个对话会话服务。
 *
 * 本轮同时承载 Main bot 与各组织 Chief：每个 conversationId 对应一个服务实例，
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
  type ChatEvent,
  type ChatKind,
  type ChatMessage,
  type ChatSessionState
} from '../../shared/chat'
import type { AgentSessionHandle, SessionBackend, SessionBackendEvent } from './backend'
import { describeSessionError, isAbortError } from './errors'

interface PendingRun {
  assistantId: string
  buffer: string
  cancelled: boolean
}

export interface ConversationServiceOptions {
  conversationId: string
  kind: ChatKind
  subjectName: string
  subjectTitle: string
  organizationId: string | null
  workspaceDir: string
  systemPrompt: string
  backend: SessionBackend
  emit: (event: ChatEvent) => void
  customTools?: unknown[]
  toolNames?: string[]
  /** 用户取消生成时释放待确认变更，避免工具一直挂起。 */
  onCancel?: () => void
}

export class ConversationService {
  private readonly conversationId: string
  private readonly kind: ChatKind
  private readonly subjectName: string
  private readonly subjectTitle: string
  private readonly organizationId: string | null
  private readonly workspaceDir: string
  private readonly backend: SessionBackend
  private readonly emit: (event: ChatEvent) => void
  private readonly customTools?: unknown[]
  private readonly toolNames?: string[]
  private readonly onCancel?: () => void

  private systemPrompt: string
  private session: AgentSessionHandle | null = null
  private creating: Promise<void> | null = null
  private pendingRun: PendingRun | null = null
  private epoch = 0
  private closed = false
  private state: ChatSessionState

  constructor(options: ConversationServiceOptions) {
    this.conversationId = options.conversationId
    this.kind = options.kind
    this.subjectName = options.subjectName
    this.subjectTitle = options.subjectTitle
    this.organizationId = options.organizationId
    this.workspaceDir = options.workspaceDir
    this.systemPrompt = options.systemPrompt
    this.backend = options.backend
    this.emit = options.emit
    this.customTools = options.customTools
    this.toolNames = options.toolNames
    this.onCancel = options.onCancel

    this.state = {
      ...EMPTY_CHAT_STATE,
      conversationId: this.conversationId,
      kind: this.kind,
      subjectName: this.subjectName,
      subjectTitle: this.subjectTitle,
      organizationId: this.organizationId,
      statusText: `${this.subjectName} 会话尚未开始`,
      messages: []
    }
  }

  getState(): ChatSessionState {
    return {
      ...this.state,
      messages: this.state.messages.map((message) => ({ ...message }))
    }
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
          cwd: this.workspaceDir,
          systemPrompt: this.systemPrompt,
          onEvent: (event) => this.handleBackendEvent(event),
          customTools: this.customTools,
          toolNames: this.toolNames
        })

        // 创建期间用户开始了新对话 / 关闭了应用：丢弃刚建好的会话。
        if (this.closed || epoch !== this.epoch) {
          await handle.close()
          return
        }

        this.session = handle
        this.patchState({
          sessionId: handle.id,
          phase: 'ready',
          statusText: `${this.subjectName} 会话已就绪`,
          model: handle.modelLabel,
          error: null
        })
        console.log(
          `[raya:chat] session ready conversation=${this.conversationId} id=${handle.id} model=${handle.modelLabel ?? 'unknown'}`
        )
      } catch (error) {
        const detail = describeSessionError(error, this.subjectName)
        const message = `${this.subjectName} 会话创建失败。${detail}`
        this.appendSystemMessage(message)
        this.patchState({
          phase: 'error',
          statusText: `${this.subjectName} 会话创建失败`,
          error: message
        })
        console.error(
          `[raya:chat] session create failed conversation=${this.conversationId}: ${detail}`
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

  /** 启动一次生成，立即返回（真正的生成在后台进行，结果通过事件推送）。 */
  async startSend(text: string): Promise<void> {
    const trimmed = text.trim()
    if (!trimmed) throw new Error('消息不能为空。')
    if (this.closed) throw new Error(`${this.subjectName} 会话已关闭，请开启新对话。`)
    if (this.pendingRun) {
      throw new Error(`${this.subjectName} 正在生成回复，请先等待或点击“停止生成”。`)
    }

    await this.ensureSession()
    if (!this.session) throw new Error(`${this.subjectName} 会话不可用，请重试。`)
    if (this.pendingRun) {
      throw new Error(`${this.subjectName} 正在生成回复，请先等待或点击“停止生成”。`)
    }

    const assistantId = `assistant-${randomUUID()}`
    const now = new Date().toISOString()
    const userMessage: ChatMessage = {
      id: `user-${randomUUID()}`,
      role: 'user',
      text: trimmed,
      status: 'complete',
      createdAt: now
    }
    const assistantMessage: ChatMessage = {
      id: assistantId,
      role: 'assistant',
      text: '',
      status: 'streaming',
      createdAt: now
    }

    this.pendingRun = { assistantId, buffer: '', cancelled: false }
    this.patchState({
      phase: 'streaming',
      statusText: `${this.subjectName} 正在生成回复…`,
      error: null,
      messages: [...this.state.messages, userMessage, assistantMessage]
    })

    console.log(`[raya:chat] conversation=${this.conversationId} user: ${trimmed}`)
    void this.runPrompt(trimmed)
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

    // 先让待确认的变更以「已取消」收口，避免工具调用挂住。
    try {
      this.onCancel?.()
    } catch (error) {
      console.error('[raya:chat] onCancel failed', error)
    }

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

  /** 角色提示词 / 组织成员变化后：释放旧会话，下次发送时用新提示词重建。 */
  async resetForConfigChange(systemPrompt: string, reason: string): Promise<void> {
    this.systemPrompt = systemPrompt
    if (this.pendingRun) {
      await this.cancel()
    }
    await this.resetInternal(reason)
  }

  /** 应用退出 / 会话彻底关闭。 */
  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    this.epoch += 1
    this.pendingRun = null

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

    const creating = this.creating
    if (creating) {
      await creating.catch(() => undefined)
    }

    this.pendingRun = null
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

    this.state = {
      ...EMPTY_CHAT_STATE,
      conversationId: this.conversationId,
      kind: this.kind,
      subjectName: this.subjectName,
      subjectTitle: this.subjectTitle,
      organizationId: this.organizationId,
      updatedAt: new Date().toISOString(),
      statusText,
      messages: []
    }
    this.emit({ type: 'state', state: this.getState() })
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

      const message = describeSessionError(error, this.subjectName)
      this.failRun(message)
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
    run.buffer += event.delta

    const index = this.state.messages.findIndex((message) => message.id === run.assistantId)
    if (index === -1) return

    const messages = this.state.messages.slice()
    messages[index] = { ...messages[index], text: run.buffer }
    this.state = {
      ...this.state,
      messages,
      updatedAt: new Date().toISOString()
    }

    this.emit({
      type: 'delta',
      conversationId: this.conversationId,
      messageId: run.assistantId,
      delta: event.delta
    })
  }

  private finishRun(status: 'complete' | 'cancelled', finalText?: string): void {
    const run = this.pendingRun
    if (!run) return

    const index = this.state.messages.findIndex((message) => message.id === run.assistantId)
    if (index === -1) {
      this.pendingRun = null
      return
    }

    // 流式增量优先；没有增量时回退到后端返回的最终文本。
    const text = run.buffer.length > 0 ? run.buffer : (finalText ?? '')

    if (status === 'complete' && text.trim().length === 0) {
      // 保留 pendingRun，交给 failRun 标记该条 assistant 消息并追加中文错误说明。
      this.failRun(
        '模型返回了空回复：可能只生成了思考内容或工具调用，没有最终文字。请重试，或把要求描述得更具体一些。'
      )
      return
    }

    this.pendingRun = null
    const messages = this.state.messages.slice()
    messages[index] = {
      ...messages[index],
      text,
      status: status === 'cancelled' ? 'cancelled' : 'complete'
    }

    this.patchState({
      phase: status === 'cancelled' ? 'cancelled' : 'ready',
      statusText:
        status === 'cancelled'
          ? '上一次生成已取消'
          : `${this.subjectName} 会话已就绪`,
      error: null,
      messages
    })

    console.log(`[raya:chat] assistant conversation=${this.conversationId} textLength=${text.length}`)
    if (text) {
      console.log(`[raya:chat] assistant: ${text}`)
    }
  }

  private failRun(message: string): void {
    const run = this.pendingRun
    if (!run) return
    this.pendingRun = null

    const index = this.state.messages.findIndex((item) => item.id === run.assistantId)
    const messages = this.state.messages.slice()
    if (index !== -1) {
      messages[index] = { ...messages[index], status: 'error' }
    }
    messages.push({
      id: `system-${randomUUID()}`,
      role: 'system',
      text: message,
      status: 'error',
      createdAt: new Date().toISOString()
    })

    this.patchState({
      phase: 'error',
      statusText: `${this.subjectName} 生成失败`,
      error: message,
      messages
    })
    console.error(`[raya:chat] generation failed conversation=${this.conversationId}: ${message}`)
  }

  private appendSystemMessage(text: string): void {
    this.state = {
      ...this.state,
      messages: [
        ...this.state.messages,
        {
          id: `system-${randomUUID()}`,
          role: 'system',
          text,
          status: 'error',
          createdAt: new Date().toISOString()
        }
      ]
    }
  }

  private patchState(patch: Partial<ChatSessionState>): void {
    this.state = {
      ...this.state,
      ...patch,
      updatedAt: new Date().toISOString()
    }
    this.emit({ type: 'state', state: this.getState() })
  }
}
