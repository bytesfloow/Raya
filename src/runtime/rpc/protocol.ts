/**
 * CLI ↔ 运行时的本地 RPC 协议（v1）。
 *
 * 运行时启动时监听一个命名管道；CLI 连接后写一行 JSON，运行时回一行 JSON。
 * 管道名只注入受信任的会话；需要识别调用者身份的方法再附加签名令牌，
 * 令牌由运行时按会话签发，CLI 不能自行构造其他 bot 的身份。
 */
import type { RpcErrorCode } from './errors'

export const RPC_PROTOCOL_VERSION = 1

export const RPC_ENV = {
  pipe: 'RAYA_RPC_PIPE',
  token: 'RAYA_RPC_TOKEN'
} as const

/** 单条请求的上限：CLI 只传方法名和少量参数，不接受大对象。 */
export const MAX_REQUEST_BYTES = 128 * 1024

export interface RpcRequest {
  id?: string | number
  method: string
  params?: unknown
  /** 运行时签发的会话身份令牌；只对需要身份的方法必需。 */
  token?: string
}

export interface RpcErrorPayload {
  code: 'bad_request' | 'unknown_method' | RpcErrorCode
  message: string
  /** 可操作建议；CLI 直接展示。 */
  hint?: string
  /** 结构化细节，例如被引用的默认 / 覆盖位置。 */
  details?: unknown
}

export interface RpcResponse {
  id?: string | number
  ok: boolean
  data?: unknown
  error?: RpcErrorPayload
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
  if (record.token !== undefined && typeof record.token !== 'string') return false
  return true
}
