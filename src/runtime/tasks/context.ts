/** 当前任务 / Chief 会话的调用上下文；由运行时注入，不由模型传参。 */
export interface TaskToolContext {
  /** 当前会话：`chief:<orgId>` 或 `task:<taskId>`。 */
  conversationId: string
  organizationId: string
  /** 调用者 bot；Chief 或任务执行者。 */
  botId: string
  isChief: boolean
  /** 当前任务会话的任务 id；Chief 会话为 null。 */
  currentTaskId: string | null
  /** 当前任务的派发者类型；Chief 会话为 null。 */
  dispatcherKind: 'user' | 'bot' | null
}