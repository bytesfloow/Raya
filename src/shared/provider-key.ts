/**
 * 供应商密钥卡片的 renderer → 主进程 DTO。
 *
 * 值只在这个方向流动；主进程只做结构检查，随后原样转给 runtime 写模型密钥存储。
 * 不记录、不落盘、不进入对话或模型上下文。
 */
export interface ProviderKeySubmitInput {
  requestId: string
  conversationId: string
  value: string
}

export interface ProviderKeyCancelInput {
  requestId: string
  conversationId: string
}

export interface ProviderKeySubmitResult {
  ok: boolean
  error?: string
}

export interface ProviderKeyCancelResult {
  ok: boolean
  error?: string
}
