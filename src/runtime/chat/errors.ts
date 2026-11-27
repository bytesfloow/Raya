/**
 * 把 PI SDK / provider 抛出的错误转换成界面可直接展示的简体中文提示。
 * 保留一小段原始信息，方便排查；不记录或回显任何凭证。
 */
const MAX_RAW_LENGTH = 360

function rawMessage(error: unknown): string {
  if (error instanceof Error) return error.message || error.name
  if (typeof error === 'string') return error
  try {
    return JSON.stringify(error)
  } catch {
    return String(error)
  }
}

function truncate(text: string): string {
  const compact = text.replace(/\s+/g, ' ').trim()
  return compact.length > MAX_RAW_LENGTH ? `${compact.slice(0, MAX_RAW_LENGTH)}…` : compact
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

export function describeSessionError(error: unknown, subject = '会话'): string {
  const raw = truncate(rawMessage(error))
  const lower = raw.toLowerCase()

  if (
    lower.includes('api key') ||
    lower.includes('apikey') ||
    lower.includes('auth') ||
    lower.includes('credential') ||
    lower.includes('unauthorized') ||
    lower.includes('forbidden') ||
    lower.includes('401') ||
    lower.includes('403') ||
    lower.includes('oauth') ||
    lower.includes('login') ||
    lower.includes('not logged in')
  ) {
    return `认证失败或凭证不可用。请先在终端运行 pi 登录（当前默认 provider 为 opencode-go），确认本机认证有效后重试。原始信息：${raw}`
  }

  if (
    lower.includes('rate limit') ||
    lower.includes('too many requests') ||
    lower.includes('429')
  ) {
    return `模型服务限流（429）。请稍等片刻再重试。原始信息：${raw}`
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
    return `网络请求失败，无法连接模型服务。请检查网络或代理后重试。原始信息：${raw}`
  }

  if (lower.includes('context') && (lower.includes('token') || lower.includes('window'))) {
    return `上下文超出模型限制，请开启新对话后重试。原始信息：${raw}`
  }

  if (lower.includes('no model') || lower.includes('model not found')) {
    return `没有找到可用的默认模型。请检查本机 PI 的默认 provider / 模型配置。原始信息：${raw}`
  }

  return `${subject}请求失败：${raw || '未知错误'}`
}
