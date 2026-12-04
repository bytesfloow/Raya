/**
 * Agent 工具的统一结果层。
 *
 * 参数不合法、目标不存在、权限不够、执行失败都归为工具错误；
 * 返回体只回必要字段：状态、可读说明，不回显整块组织快照。
 */

export interface TextPart {
  type: 'text'
  text: string
}

export interface ImagePart {
  type: 'image'
  data: string
  mimeType: string
}

export interface ToolResult {
  content: Array<TextPart | ImagePart>
  details: Record<string, unknown>
  isError?: boolean
}

/** 工具参数本身的问题；由 toolFailure 统一转成可读的中文错误结果。 */
export class ToolArgumentError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ToolArgumentError'
  }
}

export function textResult(text: string, details: Record<string, unknown> = {}): ToolResult {
  return { content: [{ type: 'text', text }], details: { ok: true, ...details } }
}

/** 工具失败出口：details.error 永远是稳定 code，人话放正文。 */
export function failureResult(
  text: string,
  error: string,
  details: Record<string, unknown> = {}
): ToolResult {
  return {
    content: [{ type: 'text', text }],
    details: { ...details, ok: false, error },
    isError: true
  }
}

export function argumentErrorResult(message: string): ToolResult {
  return failureResult(`参数不合法：${message}`, 'invalid_argument')
}

/**
 * 未知异常 → 统一错误结果：中文、可读、带目标名，不带堆栈。
 * details.error 保留原始错误码（如 not_found / forbidden），方便调用方判断。
 */
export function toolErrorResult(action: string, target: string | null, error: unknown): ToolResult {
  const detail = error instanceof Error ? error.message : String(error)
  const code = (error as { code?: unknown } | null)?.code
  const scope = target ? `${action}「${target}」` : action
  return {
    content: [{ type: 'text', text: `${scope}没有完成：${detail}` }],
    details: { ok: false, error: typeof code === 'string' ? code : 'failed' },
    isError: true
  }
}

/** 工具里统一的 catch 出口：参数问题按参数错误报，其余按执行错误报。 */
export function toolFailure(
  action: string,
  target: string | null,
  error: unknown
): ToolResult {
  if (error instanceof ToolArgumentError) return argumentErrorResult(error.message)
  return toolErrorResult(action, target, error)
}