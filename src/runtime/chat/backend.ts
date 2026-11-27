/**
 * 会话后端抽象。
 *
 * 上层（ConversationService / runtime IPC）只依赖这几个方法：
 * 创建、发送、取消、关闭。
 * 当前实现是 PI SDK（sdk-backend.ts）；以后换成 `pi --mode rpc` 时，
 * 新增一个实现同一接口的 RpcSessionBackend 即可，界面与 IPC 协议不用改。
 */

export type SessionBackendEvent =
  | { type: 'delta'; delta: string }
  | { type: 'status'; text: string }

export interface SessionCreateOptions {
  /** 会话工作目录；用于 PI 的会话分组与资源发现。 */
  cwd: string
  /** 角色系统提示词。 */
  systemPrompt: string
  /** 流式增量与过程状态回调。 */
  onEvent: (event: SessionBackendEvent) => void
  /** 应用自定义工具；由 SDK 后端转换为 ToolDefinition。 */
  customTools?: unknown[]
  /** 需要启用的工具名；不传则由后端决定（Chief 会话不启用工具）。 */
  toolNames?: string[]
}

export interface AgentSessionHandle {
  /** 后端会话 ID，用于界面与日志关联。 */
  readonly id: string
  /** 只读的模型标识（provider/model），用于展示，不参与模型选择。 */
  readonly modelLabel: string | null
  /** 发送一条用户消息，返回最终 assistant 文本（若后端提供）。 */
  send(text: string): Promise<string | undefined>
  /** 取消当前生成，并等待会话回到空闲。 */
  cancel(): Promise<void>
  /** 释放会话及其事件监听。 */
  close(): Promise<void>
}

export interface SessionBackend {
  create(options: SessionCreateOptions): Promise<AgentSessionHandle>
}
