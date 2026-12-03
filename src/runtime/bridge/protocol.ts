/**
 * CLI ↔ 运行时的桥协议（v1）。
 *
 * CLI 是独立进程，拿不到会话与提案服务；它把请求写成文件，shell 工具在执行期间
 * 轮询并处理，再把结果写回文件。两侧都轮询，不用文件监听（网络盘 / 杀软下不稳）。
 *
 * 目录约定（每次 shell 调用一个临时目录，调用结束即删）：
 *   {linkDir}/requests/{id}.json     CLI 写
 *   {linkDir}/responses/{id}.json    宿主写
 */
export const BRIDGE_PROTOCOL_VERSION = 1

export const BRIDGE_ENV = {
  linkDir: 'RAYA_LINK_DIR',
  protocol: 'RAYA_PROTOCOL_VERSION',
  conversationId: 'RAYA_CONVERSATION_ID',
  botId: 'RAYA_BOT_ID',
  role: 'RAYA_ROLE',
  appId: 'RAYA_APP_ID',
  workspaceDir: 'RAYA_WORKSPACE_DIR'
} as const

export const REQUESTS_DIR = 'requests'
export const RESPONSES_DIR = 'responses'

export type BridgeVerb = 'query' | 'propose'

export interface BridgeRequest {
  id: string
  verb: BridgeVerb
  kind: string
  input?: unknown
}

export interface BridgeResponse {
  id: string
  ok: boolean
  /** 失败时的稳定错误码：forbidden / invalid_request / unknown_kind / failed。 */
  code?: string
  error?: string
  data?: unknown
  /** propose 的结局：applied / rejected / failed / cancelled。 */
  outcome?: string
}

/** 单条请求的输入上限：桥只传变更意图，不接受大对象。 */
export const MAX_REQUEST_BYTES = 128 * 1024

export function isBridgeRequest(value: unknown): value is BridgeRequest {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  if (typeof record.id !== 'string' || !record.id) return false
  if (record.verb !== 'query' && record.verb !== 'propose') return false
  return typeof record.kind === 'string' && Boolean(record.kind)
}
