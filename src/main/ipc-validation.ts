import { isAbsolute } from 'node:path'
import type { ModelSettingsOperation } from '../shared/model-settings'
import { parseSkillId } from '../shared/skills'
import type {
  VaultCreateInput,
  VaultGrant,
  VaultRequestCancelInput,
  VaultRequestSubmitInput,
  VaultUpdateInput
} from '../shared/vault'
import type {
  ProviderKeyCancelInput,
  ProviderKeySubmitInput
} from '../shared/provider-key'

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

/**
 * 保险库 IPC 边界只做结构检查：字段类型与必填；
 * 引用名格式、值大小、授权对象去重等业务校验由 VaultService 统一裁决。
 */
function vaultString(value: unknown, name: string, optional = false): string {
  if (value === undefined || value === null) {
    if (optional) return ''
    throw new Error(`${name}无效。`)
  }
  if (typeof value !== 'string') throw new Error(`${name}无效。`)
  return value
}

function requireVaultGrants(value: unknown): VaultGrant[] {
  if (!Array.isArray(value)) throw new Error('授权范围无效。')
  return value.map((item) => {
    if (!item || typeof item !== 'object') throw new Error('授权范围无效。')
    const grant = item as Record<string, unknown>
    if (grant.type === 'all') return { type: 'all' }
    if (grant.type !== 'organization' && grant.type !== 'bot') {
      throw new Error('授权范围无效。')
    }
    if (typeof grant.id !== 'string' || !grant.id.trim()) {
      throw new Error('授权对象无效。')
    }
    return { type: grant.type, id: grant.id }
  })
}

export function requireVaultCreateInput(value: unknown): VaultCreateInput {
  if (!value || typeof value !== 'object') throw new Error('保险库条目参数无效。')
  const input = value as Record<string, unknown>
  if (typeof input.name !== 'string' || !input.name.trim()) {
    throw new Error('引用名不能为空。')
  }
  if (typeof input.value !== 'string' || input.value.length === 0) {
    throw new Error('密钥值不能为空。')
  }
  return {
    name: input.name,
    description: vaultString(input.description, '用途说明', true),
    value: input.value,
    grants: requireVaultGrants(input.grants ?? []),
    enabled: input.enabled !== false
  }
}

export function requireVaultUpdateInput(value: unknown): VaultUpdateInput {
  if (!value || typeof value !== 'object') throw new Error('保险库条目参数无效。')
  const input = value as Record<string, unknown>
  if (typeof input.id !== 'string' || !input.id.trim()) {
    throw new Error('保险库条目标识无效。')
  }
  if (input.value !== undefined && input.value !== null && typeof input.value !== 'string') {
    throw new Error('密钥值无效。')
  }
  return {
    id: input.id.trim(),
    description: vaultString(input.description, '用途说明', true),
    grants: requireVaultGrants(input.grants ?? []),
    enabled: input.enabled !== false,
    ...(typeof input.value === 'string' && input.value.length > 0
      ? { value: input.value }
      : {})
  }
}

export function requireVaultId(value: unknown): string {
  if (typeof value !== 'string' || !value.trim()) throw new Error('保险库条目标识无效。')
  return value.trim()
}

/** 卡片提交：只做结构与大小检查；授权、条目状态和值校验由 VaultService 裁决。 */
export function requireVaultRequestSubmitInput(value: unknown): VaultRequestSubmitInput {
  if (!value || typeof value !== 'object') throw new Error('密钥提交参数无效。')
  const input = value as Record<string, unknown>
  if (typeof input.requestId !== 'string' || !input.requestId.trim()) {
    throw new Error('密钥请求标识无效。')
  }
  if (typeof input.conversationId !== 'string' || !input.conversationId.trim()) {
    throw new Error('会话标识无效。')
  }
  if (typeof input.value !== 'string' || input.value.length === 0) {
    throw new Error('密钥值不能为空。')
  }
  return {
    requestId: input.requestId.trim(),
    conversationId: input.conversationId.trim(),
    value: input.value
  }
}

export function requireVaultRequestCancelInput(value: unknown): VaultRequestCancelInput {
  if (!value || typeof value !== 'object') throw new Error('取消参数无效。')
  const input = value as Record<string, unknown>
  if (typeof input.requestId !== 'string' || !input.requestId.trim()) {
    throw new Error('密钥请求标识无效。')
  }
  if (typeof input.conversationId !== 'string' || !input.conversationId.trim()) {
    throw new Error('会话标识无效。')
  }
  return {
    requestId: input.requestId.trim(),
    conversationId: input.conversationId.trim()
  }
}

/** 供应商密钥卡片：与保险库卡片相同的结构检查，值的业务校验由 runtime 裁决。 */
export function requireProviderKeySubmitInput(value: unknown): ProviderKeySubmitInput {
  if (!value || typeof value !== 'object') throw new Error('密钥提交参数无效。')
  const input = value as Record<string, unknown>
  if (typeof input.requestId !== 'string' || !input.requestId.trim()) {
    throw new Error('密钥请求标识无效。')
  }
  if (typeof input.conversationId !== 'string' || !input.conversationId.trim()) {
    throw new Error('会话标识无效。')
  }
  if (typeof input.value !== 'string' || input.value.length === 0) {
    throw new Error('密钥值不能为空。')
  }
  return {
    requestId: input.requestId.trim(),
    conversationId: input.conversationId.trim(),
    value: input.value
  }
}

export function requireProviderKeyCancelInput(value: unknown): ProviderKeyCancelInput {
  if (!value || typeof value !== 'object') throw new Error('取消失败：参数无效。')
  const input = value as Record<string, unknown>
  if (typeof input.requestId !== 'string' || !input.requestId.trim()) {
    throw new Error('密钥请求标识无效。')
  }
  if (typeof input.conversationId !== 'string' || !input.conversationId.trim()) {
    throw new Error('会话标识无效。')
  }
  return {
    requestId: input.requestId.trim(),
    conversationId: input.conversationId.trim()
  }
}

/* --------------------------------- 技能 --------------------------------- */

export function requireSkillId(value: unknown): string {
  if (typeof value !== 'string' || !parseSkillId(value.trim())) {
    throw new Error('技能标识无效。')
  }
  return value.trim()
}

/** 上传源目录：主进程只检查结构；是否真实存在、是否在受管目录内由 runtime 裁决。 */
export function requireSkillUploadPath(value: unknown): string {
  if (typeof value !== 'string' || !value.trim()) throw new Error('技能目录无效。')
  const source = value.trim()
  if (!isAbsolute(source)) throw new Error('技能目录必须是绝对路径。')
  return source
}

export function requireSkillBotIds(value: unknown): string[] {
  if (!Array.isArray(value)) throw new Error('技能可见对象无效。')
  const ids = Array.from(
    new Set(
      value
        .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
        .map((item) => item.trim())
    )
  )
  if (ids.length > 500) throw new Error('一次最多选择 500 个可见对象。')
  return ids
}

/* --------------------------------- 工具包 --------------------------------- */

export function requireAppId(value: unknown): string {
  if (typeof value !== 'string' || !value.trim()) throw new Error('工具包标识无效。')
  return value.trim()
}

export function requireAppBotIds(value: unknown): string[] {
  if (!Array.isArray(value)) throw new Error('工具包授权对象无效。')
  const ids = Array.from(
    new Set(
      value
        .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
        .map((item) => item.trim())
    )
  )
  if (ids.length > 500) throw new Error('一次最多授权给 500 个 bot。')
  return ids
}
