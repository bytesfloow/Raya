import type { ModelRef } from '@shared/model-settings'

/** 编辑页里尚未保存的密钥草稿：只存在于内存，不进普通设置记录。 */
export interface KeyDraft {
  text: string
  dirty: boolean
}

export const MODEL_REF_SEP = '\u0000'

export function encodeModelRef(ref: ModelRef): string {
  return `${ref.providerId}${MODEL_REF_SEP}${ref.modelId}`
}

export function decodeModelRef(value: string): ModelRef | null {
  if (!value) return null
  const at = value.indexOf(MODEL_REF_SEP)
  if (at < 0) return null
  return { providerId: value.slice(0, at), modelId: value.slice(at + 1) }
}
