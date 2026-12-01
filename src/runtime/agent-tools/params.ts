/**
 * 工具参数的唯一读取实现。
 *
 * 只做两件事：取值、校验。校验失败一律抛 ToolArgumentError，
 * 文案固定为「字段名 + 期望类型」，由 toolFailure 转成参数错误结果。
 */
import { ToolArgumentError } from './result'

export interface TextParamOptions {
  /** 默认去掉首尾空白；文件内容这类原文字段传 false。 */
  trim?: boolean
}

export function textParam(
  params: Record<string, unknown>,
  key: string,
  opts: TextParamOptions = {}
): string | undefined {
  const raw = params[key]
  if (raw === undefined || raw === null) return undefined
  if (typeof raw !== 'string') throw new ToolArgumentError(`${key} 必须是字符串。`)
  if (opts.trim === false) return raw
  const text = raw.trim()
  return text || undefined
}

export function requiredText(params: Record<string, unknown>, key: string, label: string): string {
  const text = textParam(params, key)
  if (!text) throw new ToolArgumentError(`缺少必填参数 ${key}（${label}）。`)
  return text
}

export function actionParam<T extends string>(
  params: Record<string, unknown>,
  allowed: readonly T[]
): T {
  const raw = params.action
  if (typeof raw !== 'string' || !allowed.includes(raw as T)) {
    throw new ToolArgumentError(`action 必须是 ${allowed.join(' / ')} 之一。`)
  }
  return raw as T
}

export function booleanParam(params: Record<string, unknown>, key: string): boolean {
  const raw = params[key]
  if (raw === undefined || raw === null) return false
  if (typeof raw !== 'boolean') throw new ToolArgumentError(`${key} 必须是 true / false。`)
  return raw
}

export interface NumberParamOptions {
  integer?: boolean
  min?: number
  /** 错误文案里的期望描述，缺省按 integer / min 生成。 */
  expected?: string
}

export function numberParam(
  params: Record<string, unknown>,
  key: string,
  opts: NumberParamOptions = {}
): number | undefined {
  const raw = params[key]
  if (raw === undefined || raw === null) return undefined
  const invalid =
    typeof raw !== 'number' ||
    !Number.isFinite(raw) ||
    (opts.integer === true && !Number.isInteger(raw)) ||
    (opts.min !== undefined && raw < opts.min)
  if (invalid) throw new ToolArgumentError(`${key} 必须是${opts.expected ?? expectedNumber(opts)}。`)
  return raw
}

function expectedNumber(opts: NumberParamOptions): string {
  const head = opts.integer === true ? '整数' : '数字'
  return opts.min === undefined ? head : `不小于 ${opts.min} 的${head}`
}

/** 1 起算的整数参数（offset / limit 这类）。 */
export const POSITIVE_INT: NumberParamOptions = { integer: true, min: 1, expected: '正整数' }

export interface StringArrayParamOptions {
  /** 项数上限。 */
  max?: number
  /** 非数组时的示例，直接拼进错误文案。 */
  example?: string
  /** 给了用途说明就要求每一项都是非空字符串，并去掉首尾空白。 */
  itemHint?: string
}

export function stringArrayParam(
  params: Record<string, unknown>,
  key: string,
  opts: StringArrayParamOptions = {}
): string[] {
  const raw = params[key]
  if (raw === undefined || raw === null) return []
  if (!Array.isArray(raw)) {
    throw new ToolArgumentError(
      `${key} 必须是字符串数组，例如 ${opts.example ?? '[]'}。`
    )
  }
  if (opts.max !== undefined && raw.length > opts.max) {
    throw new ToolArgumentError(`${key} 最多 ${opts.max} 项。`)
  }
  if (!opts.itemHint) {
    return raw.map((item) => {
      if (typeof item !== 'string') {
        throw new ToolArgumentError(`${key} 的每一项都必须是字符串。`)
      }
      return item
    })
  }
  return raw.map((item) => {
    if (typeof item !== 'string' || !item.trim()) {
      throw new ToolArgumentError(`${key} 的每一项都必须是非空字符串（${opts.itemHint}）。`)
    }
    return item.trim()
  })
}