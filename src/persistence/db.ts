import type { DatabaseSync } from 'node:sqlite'

export const DRIVER = 'node:sqlite' as const

export const DEFAULT_CURRENT_ORG_KEY = 'current_organization_id'

export const DEFAULT_ORG_ID = 'org-minimal'
export const DEFAULT_ORG_NAME = '最小团队'

/** 系统团队：全库唯一（is_system = 1），承载系统首席与三名系统管理员。 */
export const SYSTEM_ORG_ID = 'org-system'
export const SYSTEM_ORG_NAME = '系统团队'
/** 系统首席的 bot id；沿用 is_main 的稳定 id，界面与模型覆盖仍然按它索引。 */
export const MAIN_BOT_ID = 'bot-main'
export const PROVIDER_ADMIN_BOT_ID = 'bot-system-provider-admin'
export const TOOL_ADMIN_BOT_ID = 'bot-system-tool-admin'
export const ORG_ADMIN_BOT_ID = 'bot-system-org-admin'

export function nowIso(): string {
  return new Date().toISOString()
}

export function requireText(value: string | undefined, field: string, maxLength = 120): string {
  const text = (value ?? '').trim()
  if (!text) throw new Error(`${field}不能为空。`)
  if (text.length > maxLength) throw new Error(`${field}过长（最多 ${maxLength} 个字符）。`)
  return text
}

export function optionalText(value: string | undefined, field: string, maxLength = 2000): string {
  const text = (value ?? '').trim()
  if (text.length > maxLength) throw new Error(`${field}过长（最多 ${maxLength} 个字符）。`)
  return text
}

export function initialsForName(name: string): string {
  const trimmed = name.trim()
  if (!trimmed) return '??'
  const words = trimmed.match(/[A-Za-z0-9]+/g)
  if (words && words.length > 0) {
    return words
      .map((word) => word[0])
      .join('')
      .slice(0, 2)
      .toUpperCase()
  }
  return trimmed.slice(0, 2)
}

export function describeSqliteError(error: unknown): string {
  if (!(error instanceof Error)) return String(error)
  const message = error.message
  if (message.includes('UNIQUE constraint failed: bots.organization_id')) {
    return '一个团队只能有一个 Chief，本次变更与现有数据冲突。'
  }
  return message
}

export function requireDb(db: DatabaseSync | null): DatabaseSync {
  if (!db) throw new Error('SQLite 尚未打开。')
  return db
}

export function transaction<T>(db: DatabaseSync | null, fn: () => T): T {
  const database = requireDb(db)
  database.exec('BEGIN IMMEDIATE')
  try {
    const result = fn()
    database.exec('COMMIT')
    return result
  } catch (error) {
    try {
      database.exec('ROLLBACK')
    } catch {
      // 忽略回滚失败，保留原始错误。
    }
    throw new Error(describeSqliteError(error))
  }
}
