/**
 * Agent 工具的统一结果层。
 *
 * 两条语义必须分开，不要在每个工具里各拼一份：
 * - 用户拒绝确认卡片（status=rejected）是有效决策，不是工具故障，isError 必须为 false；
 * - 参数不合法、目标不存在、权限不够、确认后执行失败，才是 isError: true。
 * 返回体只回必要字段：状态、变更是否生效、可读说明，不回显整块组织快照。
 */

export type ProposalStatus = 'pending' | 'applied' | 'rejected' | 'failed' | 'cancelled'

export interface ProposalOutcome {
  status: ProposalStatus
  proposalId?: string
  message?: string
  changesApplied: boolean
}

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

const OUTCOME_HINT: Record<ProposalStatus, string> = {
  applied: '变更已写入本地数据。',
  rejected: '用户拒绝属于正常结果，不是工具故障；不要重复提交同一变更，先和用户确认接下来要做什么。',
  cancelled: '确认前被取消，数据没有变化。',
  failed: '确认后执行失败，数据没有变化；把原因如实告诉用户。',
  pending: '变更仍在等待用户确认。'
}

export function textResult(text: string, details: Record<string, unknown> = {}): ToolResult {
  return { content: [{ type: 'text', text }], details: { ok: true, ...details } }
}

/** 写操作统一用这一层收口：状态永远出现在结果里，只有 failed 才算工具错误。 */
export function proposalOutcomeResult(outcome: ProposalOutcome): ToolResult {
  const message = outcome.message?.trim() || OUTCOME_HINT[outcome.status]
  const head = [
    `status=${outcome.status}`,
    `changesApplied=${outcome.changesApplied}`,
    outcome.proposalId ? `proposalId=${outcome.proposalId}` : null
  ]
    .filter(Boolean)
    .join(' ')
  const lines = [head, message]
  if (outcome.status !== 'applied') lines.push(OUTCOME_HINT[outcome.status])
  return {
    content: [{ type: 'text', text: lines.join('\n') }],
    details: {
      ok: outcome.status !== 'failed',
      status: outcome.status,
      proposalId: outcome.proposalId ?? null,
      changesApplied: outcome.changesApplied
    },
    isError: outcome.status === 'failed'
  }
}

/** 非提案类工具的失败出口：details.error 永远是稳定 code，人话放正文。 */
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