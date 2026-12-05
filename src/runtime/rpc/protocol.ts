/**
 * CLI ↔ 运行时的本地 RPC 协议（v1）。
 *
 * 运行时启动时监听一个命名管道；CLI 连接后写一行 JSON，运行时回一行 JSON。
 * 本版本不做身份验证：默认智能体可信，管道只负责把请求送进运行时。
 */
export const RPC_PROTOCOL_VERSION = 1

export const RPC_ENV = {
  pipe: 'RAYA_RPC_PIPE'
} as const

/** 单条请求的上限：CLI 只传方法名和少量参数，不接受大对象。 */
export const MAX_REQUEST_BYTES = 128 * 1024

export interface RpcRequest {
  id?: string | number
  method: string
  params?: unknown
}

export interface RpcError {
  code: 'bad_request' | 'unknown_method' | 'failed'
  message: string
}

export interface RpcResponse {
  id?: string | number
  ok: boolean
  data?: unknown
  error?: RpcError
}

export function isRpcRequest(value: unknown): value is RpcRequest {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  if (typeof record.method !== 'string' || !record.method.trim()) return false
  if (
    record.id !== undefined &&
    typeof record.id !== 'string' &&
    typeof record.id !== 'number'
  ) {
    return false
  }
  return true
}
