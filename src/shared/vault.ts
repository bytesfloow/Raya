/**
 * 保险库 DTO。
 *
 * 设计约束：
 * - 界面拿到的任何 View 都不包含密钥值；值只在主进程内存和本次 shell 子进程环境中出现；
 * - 智能体侧的条目视图只有名称 / 用途 / 分类，用于 `vault_list`；
 * - 授权只认 bot / 团队 / 全员三档，主进程是唯一裁决方。
 */

export type VaultGrant =
  | { type: 'all' }
  | { type: 'organization'; id: string }
  | { type: 'bot'; id: string }

/** 设置页列表 / 编辑视图：没有 secret 字段。 */
export interface VaultEntryView {
  id: string
  /** 引用名，创建后不可改；大写字母、数字与下划线。 */
  name: string
  description: string
  enabled: boolean
  grants: VaultGrant[]
  createdAt: string
  updatedAt: string
  /** 密钥值最后一次录入 / 替换的时间；从未替换时与 createdAt 相同。 */
  valueUpdatedAt: string
  /** 最近一次被智能体解析使用的时间；仅审计用。 */
  lastUsedAt: string | null
  lastUsedByBotId: string | null
}

export interface VaultView {
  entries: VaultEntryView[]
  updatedAt: string | null
  /** 保险库文件无法解密 / 读取时的可读说明；此时 entries 为空且写入被拒绝。 */
  error?: string
}

export interface VaultCreateInput {
  name: string
  description: string
  value: string
  grants: VaultGrant[]
  enabled: boolean
}

export interface VaultUpdateInput {
  id: string
  description: string
  grants: VaultGrant[]
  enabled: boolean
  /** 有值时替换密钥；省略或空字符串表示保持原值。 */
  value?: string
}

/** `vault_list` 返回给智能体的条目：只有名称与用途，绝不含值。 */
export interface VaultAgentEntry {
  name: string
  description: string
}

/**
 * `vault_request` 弹出卡片前的只读检查结果。
 * 不含密钥值；用于决定是新建、补授权、启用还是轮换。
 */
export interface VaultRequestInspection {
  exists: boolean
  enabled: boolean
  hasValue: boolean
  description: string
  grants: VaultGrant[]
  /** 当前 bot 是否能立刻使用这个条目（存在、启用、有值且已授权）。 */
  usable: boolean
}

/** 用户在聊天卡片里提交的密钥；只走 renderer → 主进程。 */
export interface VaultRequestSubmitInput {
  requestId: string
  conversationId: string
  value: string
}

export interface VaultRequestCancelInput {
  requestId: string
  conversationId: string
}

export interface VaultRequestSubmitResult {
  ok: boolean
  /** 成功时返回条目名，方便界面直接展示；不含值。 */
  name?: string
  error?: string
}

export interface VaultRequestCancelResult {
  ok: boolean
  error?: string
}

export const VAULT_NAME_PATTERN = /^[A-Z][A-Z0-9_]{0,63}$/

export const VAULT_ENV_PREFIX = 'RAYA_VAULT_'

/** 保险库密文文件；与 SQLite、模型密钥文件放在同一个 Raya 数据目录。 */
export const VAULT_FILE_NAME = 'raya-vault.json'

/** 环境变量名 → 引用名；输入必须已经是合法引用名。 */
export function vaultEnvName(name: string): string {
  return `${VAULT_ENV_PREFIX}${name}`
}
