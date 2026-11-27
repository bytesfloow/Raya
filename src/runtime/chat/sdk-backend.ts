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

const TOOL_STATUS_TEXT: Record<string, string> = {
  raya_get_state: '正在读取组织与 bot 数据…',
  raya_propose_create_bot: '正在准备「创建 Bot」确认…',
  raya_propose_update_bot: '正在准备「修改 Bot」确认…',
  raya_propose_delete_bot: '正在准备「删除 Bot」确认…',
  raya_propose_create_organization: '正在准备「创建组织」确认…',
  raya_propose_update_organization: '正在准备「修改组织」确认…'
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
      // 只加载 Raya 自己提供的系统提示词与自定义工具，不带入外部扩展、技能和上下文文件。
      noExtensions: true,
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      noContextFiles: true,
      systemPromptOverride: () => options.systemPrompt,
      appendSystemPromptOverride: () => []
    })
    await loader.reload()
    const loadedAt = Date.now()
    console.log(`[raya:chat] resource loader ms=${loadedAt - startedAt}`)

    const createOptions: Parameters<typeof sdk.createAgentSession>[0] = {
      cwd: options.cwd,
      agentDir,
      resourceLoader: loader,
      // 本轮不需要落盘会话记录；新对话 / 退出时直接释放。
      sessionManager: sdk.SessionManager.inMemory(options.cwd)
    }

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
      `[raya:chat] createAgentSession ms=${Date.now() - loadedAt} total=${Date.now() - startedAt} tools=${options.toolNames?.join(',') ?? 'none'}`
    )

    return new SdkAgentSessionHandle(session, options.onEvent)
  }
}

class SdkAgentSessionHandle implements AgentSessionHandle {
  private unsubscribe: (() => void) | null = null
  private closed = false
  private lastAssistantText: string | undefined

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
        this.lastAssistantText = text
        console.log(
          `[raya:chat] message_end assistant content=${contentTypes} textLength=${text.length}`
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
        this.onEvent({
          type: 'status',
          text: `模型请求失败，正在自动重试（${event.attempt}/${event.maxAttempts}）…`
        })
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

  async send(text: string): Promise<string | undefined> {
    // 只认本次 prompt 期间产生的 assistant message，避免拿上一轮的文本兜底。
    this.lastAssistantText = undefined
    await this.session.prompt(text, { expandPromptTemplates: false })
    const finalText = this.takeLastAssistantText()
    console.log(`[raya:chat] prompt finished textLength=${finalText?.length ?? 0}`)
    return finalText
  }

  private takeLastAssistantText(): string | undefined {
    return this.lastAssistantText
  }

  async cancel(): Promise<void> {
    await this.session.abort()
  }

  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    this.unsubscribe?.()
    this.unsubscribe = null
    this.session.dispose()
  }
}
