/**
 * 把 PI SDK / provider 抛出的错误转换成界面可直接展示的简体中文提示。
 *
 * 分类优先级：认证 / 密钥 > 权限 > 限流 > 网络 > 上下文 > 模型缺失 > 未知。
 * 认证类错误必须点名供应商并给出可执行的恢复路径，不能落进「空回复」；
 * 保留一小段原始信息方便排查，但任何疑似凭证的片段都会先被抹掉。
 */
import type { ChatErrorCode } from '../../shared/chat'
import { truncate } from '../../shared/text'

const MAX_RAW_LENGTH = 360
/** 空回复的固定文案：空回复仍有独立分类，但不会抢占认证类错误。 */
export const EMPTY_REPLY_MESSAGE =
  '模型返回了空回复：可能只生成了思考内容或工具调用，没有最终文字。请重试，或把要求描述得更具体一些。'

function rawMessage(error: unknown): string {
  if (error instanceof Error) return error.message || error.name
  if (typeof error === 'string') return error
  try {
    return JSON.stringify(error)
  } catch {
    return String(error)
  }
}

/** 抹掉疑似凭证片段：sk-...、Bearer ...、以及 32 位以上的长 token。 */
export function redactSensitive(text: string): string {
  return text
    .replace(/\b(sk|pk|rk)-[A-Za-z0-9_-]{6,}/g, '$1-[已隐去]')
    .replace(/\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi, 'Bearer [已隐去]')
    .replace(/\b[A-Za-z0-9_-]{32,}\b/g, '[已隐去]')
}

export function isAbortError(error: unknown): boolean {
  const text = rawMessage(error).toLowerCase()
  return (
    text.includes('abort') ||
    text.includes('cancelled') ||
    text.includes('canceled') ||
    text.includes('interrupted')
  )
}

/**
 * 后端捕获到的 provider 失败（例如 SDK 把 401 吞掉、只留下空回复）。
 * 这里只携带原始信息与模型标识；分类与文案统一由 classifySessionError 决定。
 */
export class ProviderFailure extends Error {
  constructor(
    readonly raw: string,
    readonly providerLabel?: string | null
  ) {
    super(raw)
    this.name = 'ProviderFailure'
  }
}

export interface ChatErrorContext {
  /** `provider/model`；只用于点名供应商，不参与模型选择。 */
  providerLabel?: string | null
}

export interface SessionErrorInfo {
  code: ChatErrorCode
  message: string
}

function providerNameOf(error: unknown, context: ChatErrorContext): string {
  const label =
    (error instanceof ProviderFailure ? error.providerLabel : null) ?? context.providerLabel ?? null
  const provider = (label ?? '').split('/')[0]?.trim()
  return provider || '默认模型供应商'
}

/** 单一分类入口；返回稳定 code 与人话文案。 */
export function classifySessionError(
  error: unknown,
  subject = '会话',
  context: ChatErrorContext = {}
): SessionErrorInfo {
  const raw = truncate(redactSensitive(rawMessage(error)), MAX_RAW_LENGTH, { compact: true })
  const lower = raw.toLowerCase()
  const provider = providerNameOf(error, context)
  const settingsHint = `请到「设置 → 供应商」检查并重新填写「${provider}」的密钥（保存后不需要重启）；如果用的是本机 PI 登录，请在终端运行 pi 登录后重试。`

  if (
    lower.includes('api key') ||
    lower.includes('apikey') ||
    lower.includes('api_key') ||
    lower.includes('auth') ||
    lower.includes('credential') ||
    lower.includes('unauthorized') ||
    lower.includes('permission') ||
    lower.includes('invalid key') ||
    lower.includes('forbidden') ||
    lower.includes('401') ||
    lower.includes('403') ||
    lower.includes('oauth') ||
    lower.includes('login') ||
    lower.includes('not logged in')
  ) {
    const permissionOnly =
      !lower.includes('401') &&
      !lower.includes('403') &&
      !lower.includes('api key') &&
      !lower.includes('apikey') &&
      !lower.includes('api_key') &&
      !lower.includes('credential') &&
      !lower.includes('unauthorized') &&
      (lower.includes('permission') || lower.includes('forbidden'))
    return {
      code: 'auth_failed',
      message: permissionOnly
        ? `认证通过但权限不足：「${provider}」拒绝了这次请求（403）。请确认这把密钥有该模型的访问权限，或在「设置 → 供应商」换用有权限的密钥。原始信息：${raw}`
        : `「${provider}」的密钥或认证不可用（401/403）。${settingsHint}原始信息：${raw}`
    }
  }

  if (lower.includes('rate limit') || lower.includes('too many requests') || lower.includes('429')) {
    return {
      code: 'rate_limited',
      message: `「${provider}」限流（429）。请稍等片刻再重试，或换用其他模型。原始信息：${raw}`
    }
  }

  if (
    lower.includes('timeout') ||
    lower.includes('timed out') ||
    lower.includes('econn') ||
    lower.includes('enotfound') ||
    lower.includes('network') ||
    lower.includes('fetch failed') ||
    lower.includes('socket') ||
    lower.includes('proxy')
  ) {
    return {
      code: 'network_failed',
      message: `网络请求失败，无法连接「${provider}」。请检查网络或代理后重试。原始信息：${raw}`
    }
  }

  if (lower.includes('context') && (lower.includes('token') || lower.includes('window'))) {
    return {
      code: 'context_overflow',
      message: `上下文超出「${provider}」的模型限制，请开启新对话后重试。原始信息：${raw}`
    }
  }

  if (lower.includes('no model') || lower.includes('model not found')) {
    return {
      code: 'model_missing',
      message: `「${provider}」没有可用的模型。请到「设置 → 模型」重新选择默认模型。原始信息：${raw}`
    }
  }

  return {
    code: 'unknown',
    message: `${subject}请求失败：${raw || '未知错误'}`
  }
}

/** 兼容旧调用：只要文案。 */
export function describeSessionError(error: unknown, subject = '会话'): string {
  return classifySessionError(error, subject).message
}