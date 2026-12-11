/** 幕僚长 / 成员会话工具的调用上下文；由运行时注入，不由模型传参。 */
export interface SessionToolContext {
  /** 当前会话：`chief:<orgId>` 或 `session:<sessionId>`。 */
  conversationId: string
  organizationId: string
  /** 调用者 bot；幕僚长或成员。 */
  botId: string
  isChief: boolean
  /** 当前会话所属的成员会话 id；幕僚长会话为 null。 */
  currentSessionId: string | null
}
