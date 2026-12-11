/**
 * 基于 PI 官方 SDK `createAgentSession()` 的会话实现。
 *
 * 认证、默认 provider / 模型、思考等级全部沿用本机 PI：
 * - 不传 model / thinkingLevel / modelRuntime / settingsManager；
 * - `getAgentDir()` 指向本机默认的 ~/.pi/agent，读取已有 auth.json / models.json / settings.json；
 * - 不修改任何 PI 配置文件。
 *
 * 资源发现全部关闭，系统提示词由 Raya 角色固定提供，避免把仓库的
 * AGENTS.md、用户扩展等无关内容带进会话。
 */
import type { AgentSession, ToolDefinition } from '@earendil-works/pi-coding-agent'
import type { DebugToolDefinition } from '../../shared/debug'
import type {
  AgentSessionHandle,
  SessionBackend,
  SessionBackendEvent,
  SessionCreateOptions,
  SessionDebugInfo
} from './backend'
import { ProviderFailure } from './errors'
import {
  TOOL_UPDATE_THROTTLE_MS,
  summarizeToolArgs,
  toolLabel,
  toolOutputText
} from './tool-summary'

/** 只保留可 JSON 序列化的普通对象，避免把 TypeBox 内部符号或函数带进快照。 */
function plainJson<T>(value: T, fallback: T): T {
  try {
    return JSON.parse(JSON.stringify(value)) as T
  } catch {
    return fallback
  }
}

/**
 * 把 SDK 的 ToolInfo / ToolDefinition 收敛成调试 DTO。
 * 包含全部注册工具；deferred 工具会带 active=false，方便确认搜索前后状态。
 */
function debugTools(session: AgentSession): DebugToolDefinition[] {
  const activeNames = new Set(session.getActiveToolNames())
  return session
    .getAllTools()
    .filter((info) => !info.sourceInfo.path.startsWith('builtin:'))
    .map((info) => {
    const definition = session.getToolDefinition(info.name)
    const annotations = info.annotations ?? definition?.annotations
    const promptGuidelines = info.promptGuidelines ?? definition?.promptGuidelines
    const outputSchema = definition?.outputSchema
    return {
      name: info.name,
      label: definition?.label ?? info.name,
      description: info.description ?? definition?.description ?? '',
      parameters: plainJson(
        (definition?.parameters ?? info.parameters ?? {}) as Record<string, unknown>,
        {}
      ),
      exposure: info.exposure === 'deferred' ? 'deferred' : 'direct',
      active: activeNames.has(info.name),
      ...(annotations
        ? { annotations: plainJson(annotations as Record<string, unknown>, {}) }
        : {}),
      ...(promptGuidelines ? { promptGuidelines: [...promptGuidelines] } : {}),
      ...(outputSchema
        ? { outputSchema: plainJson(outputSchema as Record<string, unknown>, {}) }
        : {})
    }
  })
}

const TOOL_STATUS_TEXT: Record<string, string> = {
  shell: '正在执行命令…',
  read_file: '正在读取文件…',
  write_file: '正在写入文件…',
  edit_file: '正在编辑文件…',
  find_files: '正在搜索文件…',
  read_image: '正在读取图片…',
  member_status: '正在查看成员状态…',
  open_session: '正在开启会话…',
  send_message: '正在发送消息…',
  close_session: '正在关闭会话…',
  manage_prompt_chapters: '正在维护提示词章节…',
  tool_search: '正在搜索工具…',
  read_organization: '正在读取团队与成员…',
  manage_team: '正在管理团队…',
  manage_member: '正在管理成员…',
  raya_provider_list: '正在读取供应商…',
  raya_provider_show: '正在查看供应商…',
  raya_provider_models: '正在读取模型列表…',
  raya_provider_bind: '正在绑定供应商…',
  raya_provider_unbind: '正在解绑供应商…',
  raya_provider_select: '正在更新预选模型…',
  raya_provider_key_set: '正在保存供应商密钥…',
  raya_provider_key_remove: '正在移除供应商密钥…',
  raya_model_default_set: '正在设置默认模型…',
  raya_model_override_set: '正在设置模型覆盖…',
  raya_model_override_clear: '正在清除模型覆盖…',
  vault_list: '正在读取保险库…',
  vault_request: '正在请求填写密钥…'
}

export class SdkSessionBackend implements SessionBackend {
  async create(options: SessionCreateOptions): Promise<AgentSessionHandle> {
    const startedAt = Date.now()
    // 动态 import：runtime 以 CJS 构建，而 PI SDK 是 ESM 包。
    const sdk = await import('@earendil-works/pi-coding-agent')
    console.log(`[raya:chat] sdk import ms=${Date.now() - startedAt}`)
    const agentDir = sdk.getAgentDir()

    const loader = new sdk.DefaultResourceLoader({
      cwd: options.cwd,
      agentDir,
      // 只加载 Raya 自己提供的系统提示词和工具；除明确禁用的会话外，只启用 tool_search。
      noExtensions: true,
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      noContextFiles: true,
      extensionFactories: options.disableToolSearch ? [] : [sdk.createToolSearchExtension()],
      systemPromptOverride: () => options.systemPrompt,
      appendSystemPromptOverride: () => []
    })
    await loader.reload()
    const loadedAt = Date.now()
    console.log(`[raya:chat] resource loader ms=${loadedAt - startedAt}`)

    let sessionManager
    if (options.sessionFile) {
      sessionManager = sdk.SessionManager.open(
        options.sessionFile,
        options.sessionDir ?? undefined,
        options.cwd
      )
    } else if (options.persistSession) {
      sessionManager = sdk.SessionManager.create(
        options.cwd,
        options.sessionDir ?? undefined
      )
    } else {
      // 未开启 persistSession 时使用内存会话。Main / Chief / 任务会话在需要重启恢复时传入 persistSession。
      sessionManager = sdk.SessionManager.inMemory(options.cwd)
    }

    // 不用 `tools` 白名单：白名单里的 deferred 工具会被当成 active，重启时也不会从
    // transcript 恢复 loadout。这里只把 tool_search 放进默认工具集，direct 自定义工具
    // 按注册自动激活，deferred 工具保持不激活，等 tool_search 命中后再加载。
    const settingsManager = sdk.SettingsManager.create(options.cwd, agentDir)
    settingsManager.applyOverrides({
      defaultTools: options.disableToolSearch ? [] : ['tool_search']
    })

    const createOptions: Parameters<typeof sdk.createAgentSession>[0] = {
      cwd: options.cwd,
      agentDir,
      resourceLoader: loader,
      sessionManager,
      settingsManager
    }

    const rawOptions = createOptions as unknown as Record<string, unknown>
    if (options.modelRuntime) rawOptions.modelRuntime = options.modelRuntime
    if (options.model) rawOptions.model = options.model
    // 不传时沿用本机 PI 的默认思考级别；SDK 会按模型实际能力钳制。
    if (options.thinkingLevel) rawOptions.thinkingLevel = options.thinkingLevel

    if (options.customTools && options.customTools.length > 0) {
      createOptions.customTools = options.customTools as ToolDefinition[]
    }

    const { session } = await sdk.createAgentSession(createOptions)
    const activeTools = session.getActiveToolNames()
    if (options.disableToolSearch) {
      // 禁用搜索时不能保留旧 transcript 恢复出的 tool_search；已授权的自定义工具直接常驻。
      const customToolNames = (options.customTools ?? []).flatMap((tool) => {
        if (!tool || typeof tool !== 'object') return []
        const name = (tool as { name?: unknown }).name
        return typeof name === 'string' && name.length > 0 ? [name] : []
      })
      session.setActiveToolsByName([
        ...new Set([
          ...activeTools.filter((name) => name !== 'tool_search'),
          ...customToolNames
        ])
      ])
    } else if (!activeTools.includes('tool_search')) {
      // tool_search 是延迟工具的唯一入口；恢复旧 transcript 时如果没记录它，补回来。
      session.setActiveToolsByName([...activeTools, 'tool_search'])
    }
    console.log(
      `[raya:chat] createAgentSession ms=${Date.now() - loadedAt} total=${Date.now() - startedAt} activeToolCount=${session.getActiveToolNames().length} session=${session.sessionFile ?? 'memory'}`
    )

    return new SdkAgentSessionHandle(session, options.onEvent)
  }
}

class SdkAgentSessionHandle implements AgentSessionHandle {
  private unsubscribe: (() => void) | null = null
  private closed = false
  private lastAssistantText: string | undefined
  /** 当前这条 assistant 消息里已经上抛的思考文本（用于 message_end 兑底去重）。 */
  private reasoningEmitted = ''
  /** toolCallId → 工具开始时刻（毫秒），用于计算耗时与 update 限流。 */
  private readonly toolStartedAt = new Map<string, number>()
  private readonly toolUpdatedAt = new Map<string, number>()
  /** toolCallId → 参数摘要；end 事件不带 args，沿用在 start / update 算过的摘要。 */
  private readonly toolSummaries = new Map<string, string>()
  /**
   * SDK 会把 401 / 凭证失效吞成「没有最终文字」。这里记住 provider 给出的
   * errorMessage，send() 发现空回复时直接抛出，让上层按认证类错误处理。
   */
  private lastProviderError: string | null = null

  constructor(
    private readonly session: AgentSession,
    private readonly onEvent: (event: SessionBackendEvent) => void
  ) {
    this.unsubscribe = this.session.subscribe((event) => {
      if (event.type === 'message_start' && event.message.role === 'assistant') {
        // 每条 assistant 消息各算各的思考，避免多轮 tool use 之间互相去重。
        this.reasoningEmitted = ''
        return
      }

      if (event.type === 'message_update') {
        this.handleAssistantEvent(event.assistantMessageEvent)
        return
      }

      if (event.type === 'message_end' && event.message.role === 'assistant') {
        this.handleAssistantMessageEnd(event.message)
        return
      }

      if (event.type === 'tool_execution_start') {
        console.log(`[raya:chat] tool start name=${event.toolName}`)
        this.onEvent({
          type: 'status',
          text: TOOL_STATUS_TEXT[event.toolName] ?? `正在调用工具 ${event.toolName}…`
        })
        this.toolStartedAt.set(event.toolCallId, Date.now())
        this.toolSummaries.set(event.toolCallId, summarizeToolArgs(event.args, event.toolName))
        this.onEvent({
          type: 'tool',
          tool: {
            id: event.toolCallId,
            name: event.toolName,
            label: toolLabel(event.toolName),
            status: 'running',
            summary: this.toolSummaries.get(event.toolCallId) ?? '',
            startedAt: this.startedAtIso(event.toolCallId)
          }
        })
        return
      }

      if (event.type === 'tool_execution_update') {
        // 限流：长输出工具的 update 可能每几毫秒一次，不节流会把 state / IPC 打成风暴。
        const now = Date.now()
        const last = this.toolUpdatedAt.get(event.toolCallId) ?? 0
        if (now - last < TOOL_UPDATE_THROTTLE_MS) return
        this.toolUpdatedAt.set(event.toolCallId, now)
        this.onEvent({
          type: 'tool',
          tool: {
            id: event.toolCallId,
            name: event.toolName,
            label: toolLabel(event.toolName),
            status: 'running',
            summary:
              this.toolSummaries.get(event.toolCallId) ?? summarizeToolArgs(event.args, event.toolName),
            output: toolOutputText(event.partialResult, false),
            startedAt: this.startedAtIso(event.toolCallId)
          }
        })
        return
      }

      if (event.type === 'tool_execution_end') {
        const durationMs = event.durationMs ?? this.elapsedFor(event.toolCallId)
        console.log(
          `[raya:chat] tool end name=${event.toolName} isError=${event.isError} durationMs=${durationMs ?? 'n/a'}`
        )
        this.onEvent({ type: 'status', text: '工具执行完成，正在整理回复…' })
        this.onEvent({
          type: 'tool',
          tool: {
            id: event.toolCallId,
            name: event.toolName,
            label: toolLabel(event.toolName),
            status: event.isError ? 'error' : 'ok',
            summary: this.toolSummaries.get(event.toolCallId) ?? '',
            output: toolOutputText(event.result, event.isError),
            ...(durationMs !== undefined ? { durationMs } : {}),
            startedAt: this.startedAtIso(event.toolCallId)
          }
        })
        this.toolStartedAt.delete(event.toolCallId)
        this.toolUpdatedAt.delete(event.toolCallId)
        this.toolSummaries.delete(event.toolCallId)
        return
      }

      if (event.type === 'agent_end') {
        console.log(`[raya:chat] agent_end willRetry=${event.willRetry}`)
        return
      }

      if (event.type === 'auto_retry_start') {
        this.lastProviderError = event.errorMessage?.trim() || this.lastProviderError
        this.onEvent({
          type: 'status',
          text: `模型请求失败，正在自动重试（${event.attempt}/${event.maxAttempts}）…`
        })
        return
      }

      if (event.type === 'auto_retry_end') {
        if (!event.success && event.finalError?.trim()) {
          this.lastProviderError = event.finalError.trim()
        }
        console.log(
          `[raya:chat] auto_retry_end success=${event.success} attempt=${event.attempt} hasFinalError=${Boolean(event.finalError)}`
        )
        return
      }

      if (event.type === 'compaction_start') {
        this.onEvent({ type: 'status', text: '上下文接近上限，正在压缩会话历史…' })
      }
    })
  }

  /** 思考流：thinking_start / thinking_delta 直接上抛，thinking_end 只兑底。 */
  private handleAssistantEvent(event: {
    type: string
    contentIndex?: number
    delta?: string
    content?: string
    partial?: unknown
  }): void {
    if (event.type === 'text_delta') {
      this.onEvent({ type: 'delta', delta: event.delta ?? '' })
      return
    }

    if (event.type === 'thinking_start') {
      // 被安全策略删改的思考（redacted）在 start 时就是完整内容，之后不会再有 delta。
      const partial = event.partial as { content?: Array<{ type?: string; thinking?: string }> }
      const index = event.contentIndex ?? 0
      const part = Array.isArray(partial?.content) ? partial.content[index] : undefined
      if (part?.type === 'thinking' && typeof part.thinking === 'string' && part.thinking) {
        this.emitReasoning(part.thinking)
      }
      return
    }

    if (event.type === 'thinking_delta') {
      if (event.delta) this.emitReasoning(event.delta)
      return
    }

    if (event.type === 'thinking_end') {
      // 已经推过 delta 的不重复；个别 provider 只在 end 给全文时在这里补上。
      this.emitMissingReasoning(event.content ?? '')
    }
  }

  private handleAssistantMessageEnd(message: {
    content?: unknown
    stopReason?: string
    errorMessage?: string
  }): void {
    const parts = Array.isArray(message.content) ? message.content : []
    const contentTypes = parts.map((part) => (part as { type?: string }).type).join(',')
    let text = ''
    let thinking = ''
    for (const raw of parts) {
      const part = raw as { type?: string; text?: string; thinking?: string }
      if (part.type === 'text' && typeof part.text === 'string') text += part.text
      if (part.type === 'thinking' && typeof part.thinking === 'string') thinking += part.thinking
    }
    // 兑底：整条消息的思考块比已上抛的多，就把剩下的补上（不会重复）。
    this.emitMissingReasoning(thinking)

    const failed = message.stopReason === 'error' || Boolean(message.errorMessage)
    if (failed) {
      this.lastProviderError =
        message.errorMessage?.trim() || `模型请求失败（stopReason=${message.stopReason}）。`
    }
    this.lastAssistantText = text
    console.log(
      `[raya:chat] message_end assistant content=${contentTypes} textLength=${text.length} reasoningLength=${thinking.length} stopReason=${message.stopReason}${failed ? ' providerError=yes' : ''}`
    )
  }

  private emitReasoning(delta: string): void {
    if (!delta) return
    this.reasoningEmitted += delta
    this.onEvent({ type: 'reasoning', delta })
  }

  /** 只补发「权威全文里已上抛部分之后」的差异，避免 start / end 两处重复。 */
  private emitMissingReasoning(full: string): void {
    if (!full || full.length <= this.reasoningEmitted.length) return
    if (!full.startsWith(this.reasoningEmitted)) return
    this.emitReasoning(full.slice(this.reasoningEmitted.length))
  }

  private startedAtIso(toolCallId: string): string {
    const startedAt = this.toolStartedAt.get(toolCallId)
    return new Date(startedAt ?? Date.now()).toISOString()
  }

  private elapsedFor(toolCallId: string): number | undefined {
    const startedAt = this.toolStartedAt.get(toolCallId)
    return startedAt === undefined ? undefined : Date.now() - startedAt
  }

  get id(): string {
    return this.session.sessionId
  }

  get modelLabel(): string | null {
    const model = this.session.model
    return model ? `${model.provider}/${model.id}` : null
  }

  get sessionFile(): string | null {
    return this.session.sessionFile ?? null
  }

  debugInfo(): SessionDebugInfo {
    return {
      systemPrompt: this.session.systemPrompt,
      tools: debugTools(this.session),
      model: this.modelLabel
    }
  }

  async send(text: string): Promise<string | undefined> {
    // 只认本次 prompt 期间产生的 assistant message，避免拿上一轮的文本兜底。
    this.lastAssistantText = undefined
    this.lastProviderError = null
    this.reasoningEmitted = ''
    this.toolStartedAt.clear()
    this.toolUpdatedAt.clear()
    this.toolSummaries.clear()
    await this.session.prompt(text, { expandPromptTemplates: false })
    const finalText = this.takeLastAssistantText()
    console.log(
      `[raya:chat] prompt finished textLength=${finalText?.length ?? 0} providerError=${this.lastProviderError ? 'yes' : 'no'}`
    )
    // 空回复 + provider 明确报错（典型是 401 / 密钥失效）：按 provider 失败抛出，
    // 交给错误分类层给出「供应商 / 密钥 / 认证」的可执行文案，而不是归入空回复。
    if (!finalText?.trim() && this.lastProviderError) {
      throw new ProviderFailure(this.lastProviderError, this.modelLabel)
    }
    return finalText
  }

  private takeLastAssistantText(): string | undefined {
    return this.lastAssistantText
  }

  async cancel(): Promise<void> {
    await this.session.abort()
  }

  async setModel(model: unknown): Promise<void> {
    await this.session.setModel(model as never)
  }

  async setThinkingLevel(level: string): Promise<void> {
    this.session.setThinkingLevel(
      level as Parameters<typeof this.session.setThinkingLevel>[0]
    )
  }

  appendContext(text: string): void {
    if (this.closed) return
    this.session.sessionManager.appendMessage({
      role: 'custom',
      customType: 'raya-system-notice',
      content: text,
      display: false,
      timestamp: Date.now()
    } as unknown as Parameters<typeof this.session.sessionManager.appendMessage>[0])
  }

  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    this.unsubscribe?.()
    this.unsubscribe = null
    this.session.dispose()
  }
}
