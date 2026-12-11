/**
 * 会话后端抽象。
 *
 * 上层（ConversationService / runtime IPC）只依赖这几个方法：
 * 创建、发送、取消、关闭。
 * 当前实现是 PI SDK（sdk-backend.ts）；以后换成 `pi --mode rpc` 时，
 * 新增一个实现同一接口的 RpcSessionBackend 即可，界面与 IPC 协议不用改。
 */
import type { ChatToolCall } from '../../shared/chat'
import type { DebugToolDefinition } from '../../shared/debug'

export type SessionBackendEvent =
  | { type: 'delta'; delta: string }
  | { type: 'status'; text: string }
  /** 模型思考增量（thinking_start / thinking_delta / message_end 兑底）。 */
  | { type: 'reasoning'; delta: string }
  /**
   * 工具调用状态变化。同一次调用会在 start / update / end 里重发，
   * 上层按 tool.id 幂等 upsert，不需要自己合并。
   */
  | { type: 'tool'; tool: ChatToolCall }

export interface SessionCreateOptions {
  /** 会话工作目录；用于 PI 的会话分组与资源发现。 */
  cwd: string
  /** 角色系统提示词。 */
  systemPrompt: string
  /** 流式增量与过程状态回调。 */
  onEvent: (event: SessionBackendEvent) => void
  /** 自定义工具（含常驻与延迟）；由 SDK 后端转换为 ToolDefinition。 */
  customTools?: unknown[]
  /** 已有任务会话的 JSONL 文件；用于重启后恢复上下文。 */
  sessionFile?: string | null
  /** 任务会话的 JSONL 目录；新建持久化会话时使用。 */
  sessionDir?: string | null
  /** 是否为该会话创建持久化 JSONL（仅任务会话使用）。 */
  persistSession?: boolean
  /** 是否禁用 PI tool_search 扩展；Chief 不提供搜索能力，已授权工具直接常驻。 */
  disableToolSearch?: boolean
  /** Raya 模型设置解析出的 PI Model；不传则完全沿用本机 PI 默认选择。 */
  model?: unknown
  /** 复用本机 PI 凭据、叠加 Raya 密钥的模型运行时。 */
  modelRuntime?: unknown
  /** PI 的思考级别；不传则沿用本机 PI 设置，由 SDK 按模型能力钳制。 */
  thinkingLevel?: string
}

/** 当前会话实际生效的系统提示词与激活工具；用于调试查看。 */
export interface SessionDebugInfo {
  systemPrompt: string
  tools: DebugToolDefinition[]
  model: string | null
}

export interface AgentSessionHandle {
  /** 后端会话 ID，用于界面与日志关联。 */
  readonly id: string
  /** 只读的模型标识（provider/model），用于展示，不参与模型选择。 */
  readonly modelLabel: string | null
  /** PI 会话 JSONL 文件；内存会话为 null。 */
  readonly sessionFile: string | null
  /** 读取当前实际生效的系统提示词与激活工具；后端不支持时为空。 */
  debugInfo?(): SessionDebugInfo
  /** 发送一条用户消息，返回最终 assistant 文本（若后端提供）。 */
  send(text: string): Promise<string | undefined>
  /** 取消当前生成，并等待会话回到空闲。 */
  cancel(): Promise<void>
  /** 释放会话及其事件监听。 */
  close(): Promise<void>
  /**
   * 把一条不触发模型生成的系统回执写入会话上下文（重启后仍可读）。
   * 用于「变更已生效」这类必须被下一轮记住、但不应该让 bot 立刻开口的事实。
   */
  appendContext?(text: string): void
  /** 设置变更后切换当前会话使用的模型（可选能力）。 */
  setModel?(model: unknown): Promise<void>
  /** 设置变更后调整当前会话的思考级别（可选能力）。 */
  setThinkingLevel?(level: string): Promise<void>
}

export interface SessionBackend {
  create(options: SessionCreateOptions): Promise<AgentSessionHandle>
}
