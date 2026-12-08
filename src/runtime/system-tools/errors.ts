/**
 * 系统工具的错误类型与领域错误映射。
 *
 * 工具参数问题保持可读中文；模型设置 / 密钥卡片 / 保险库错误只保留稳定 code，
 * 由工具结果层转成模型能读懂的一行说明，不输出堆栈。
 */
import {
  ModelSettingsBlockedError,
  ModelSettingsCommandError
} from '../settings/model-settings'
import { ProviderKeyRequestError } from '../provider-keys/types'

export class SystemToolError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly hint?: string,
    readonly details?: Record<string, unknown>
  ) {
    super(message)
    this.name = 'SystemToolError'
  }
}

function asDetails(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  return value as Record<string, unknown>
}

export function toSystemToolError(error: unknown): SystemToolError {
  if (error instanceof SystemToolError) return error
  if (error instanceof ModelSettingsBlockedError) {
    return new SystemToolError(
      'blocked',
      error.message,
      error.info.hint,
      asDetails(error.info.details)
    )
  }
  if (error instanceof ModelSettingsCommandError) {
    return new SystemToolError(
      error.code === 'ambiguous' ? 'conflict' : error.code,
      error.message,
      error.hint,
      asDetails(error.details)
    )
  }
  if (error instanceof ProviderKeyRequestError) {
    return new SystemToolError(
      error.code === 'expired' ? 'cancelled' : error.code,
      error.message,
      error.hint
    )
  }
  return new SystemToolError(
    'failed',
    error instanceof Error ? error.message : String(error)
  )
}