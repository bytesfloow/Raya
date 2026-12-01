import type { ModelSettingsOperation } from '../shared/model-settings'

/**
 * 主进程只做结构检查；业务合法性由 ModelSettingsService.validateOperation 裁决。
 * 这里的白名单必须与 shared/model-settings.ts 的 ModelSettingsOperation 联合类型一致，
 * 否则界面/主 bot 已支持的操作会在 IPC 边界被误拒（BUG-FIX-1: remove_key）。
 */
export const MODEL_OPERATION_KINDS = new Set([
  'bind_provider',
  'set_preselected',
  'set_default',
  'set_override',
  'save_key',
  'remove_key',
  'remove_provider'
])

export function requireModelOperation(value: unknown): ModelSettingsOperation {
  if (!value || typeof value !== 'object') throw new Error('供应商与模型操作无效。')
  const op = value as Record<string, unknown>
  if (typeof op.kind !== 'string' || !MODEL_OPERATION_KINDS.has(op.kind)) {
    throw new Error('不支持的供应商与模型操作。')
  }
  if (typeof op.providerId !== 'string' || !op.providerId) {
    if (op.kind !== 'set_override') throw new Error('供应商标识无效。')
  }
  return value as ModelSettingsOperation
}