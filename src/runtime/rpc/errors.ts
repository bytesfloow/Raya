/**
 * RPC 结构化错误。
 *
 * 业务层用领域错误表达原因；能力表把它们翻译成这里的 code，
 * server 原样写回 CLI，CLI 再按 code 映射退出码。
 */
export type RpcErrorCode =
  | 'usage'
  | 'forbidden'
  | 'not_found'
  | 'blocked'
  | 'cancelled'
  | 'conflict'
  | 'failed'

export class RpcError extends Error {
  constructor(
    readonly code: RpcErrorCode,
    message: string,
    readonly hint?: string,
    readonly details?: unknown
  ) {
    super(message)
    this.name = 'RpcError'
  }
}
