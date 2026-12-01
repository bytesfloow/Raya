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
import type {
  AgentSessionHandle,
  SessionBackend,
  SessionBackendEvent,
  SessionCreateOptions
} from './backend'
import { ProviderFailure } from './errors'

const TOOL_STATUS_TEXT: Record<string, string> = {
  read_file: '正在读取文件…',
  write_file: '正在写入文件…',
  edit_file: '正在编辑文件…',
  find_files: '正在搜索文件…',
  read_image: '正在读取图片…',
  dispatch_task: '正在派发任务…',
  report_task: '正在汇报任务…',
  read_tasks: '正在查看任务…',
  archive_task: '正在归档任务…',
  read_archives: '正在查看任务归档…',
  read_task_workspace: '正在查看任务工作区…',
  read_apps: '正在读取应用清单…',
  manage_app_access: '正在提交应用开通变更…',
  manage_app: '正在提交应用登记…',
  test_app: '正在运行自定义应用…',
  read_models: '正在读取模型设置…',
  manage_model: '正在提交模型分配变更…'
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
      // 只加载 Raya 自己提供的系统提示词和常驻工具；不启用 codemode / tool_search。
      noExtensions: true,
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      noContextFiles: true,
      extensionFactories: [],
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

    const createOptions: Parameters<typeof sdk.createAgentSession>[0] = {
      cwd: options.cwd,
      agentDir,
      resourceLoader: loader,
      sessionManager
    }

    const rawOptions = createOptions as unknown as Record<string, unknown>
    if (options.modelRuntime) rawOptions.modelRuntime = options.modelRuntime
    if (options.model) rawOptions.model = options.model

    if (options.customTools && options.customTools.length > 0) {
      createOptions.customTools = options.customTools as ToolDefinition[]
    }
    if (options.toolNames && options.toolNames.length > 0) {
      // 显式白名单：不会加载 read / bash / edit / write 等内置工具。
      createOptions.tools = options.toolNames
    } else {
      createOptions.noTools = 'all'
    }

    const { session } = await sdk.createAgentSession(createOptions)
    console.log(
      `[raya:chat] createAgentSession ms=${Date.now() - loadedAt} total=${Date.now() - startedAt} tools=${options.toolNames?.join(',') ?? 'none'} session=${session.sessionFile ?? 'memory'}`
    )

    return new SdkAgentSessionHandle(session, options.onEvent)
  }
}

class SdkAgentSessionHandle implements AgentSessionHandle {
  private unsubscribe: (() => void) | null = null
  private closed = false
  private lastAssistantText: string | undefined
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
      if (event.type === 'message_update' && event.assistantMessageEvent.type === 'text_delta') {
        this.onEvent({ type: 'delta', delta: event.assistantMessageEvent.delta })
        return
      }

      if (event.type === 'message_end' && event.message.role === 'assistant') {
        const contentTypes = Array.isArray(event.message.content)
          ? event.message.content.map((part) => part.type).join(',')
          : 'none'
        let text = ''
        if (Array.isArray(event.message.content)) {
          for (const part of event.message.content) {
            if (part.type === 'text') text += part.text
          }
        }
        const failed =
          event.message.stopReason === 'error' || Boolean(event.message.errorMessage)
        if (failed) {
          this.lastProviderError =
            event.message.errorMessage?.trim() ||
            `模型请求失败（stopReason=${event.message.stopReason}）。`
        }
        this.lastAssistantText = text
        console.log(
          `[raya:chat] message_end assistant content=${contentTypes} textLength=${text.length} stopReason=${event.message.stopReason}${failed ? ' providerError=yes' : ''}`
        )
        return
      }

      if (event.type === 'tool_execution_start') {
        console.log(`[raya:chat] tool start name=${event.toolName}`)
        this.onEvent({
          type: 'status',
          text: TOOL_STATUS_TEXT[event.toolName] ?? `正在调用工具 ${event.toolName}…`
        })
        return
      }

      if (event.type === 'tool_execution_end') {
        console.log(
          `[raya:chat] tool end name=${event.toolName} isError=${event.isError} durationMs=${event.durationMs ?? 'n/a'}`
        )
        this.onEvent({ type: 'status', text: '工具执行完成，正在整理回复…' })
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

  async send(text: string): Promise<string | undefined> {
    // 只认本次 prompt 期间产生的 assistant message，避免拿上一轮的文本兜底。
    this.lastAssistantText = undefined
    this.lastProviderError = null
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
