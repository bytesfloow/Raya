import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import {
  APP_COMMAND_PATTERN,
  isReservedCommand,
  type AppRecord,
  type AppRegistrationRecord,
  type CreateAppInput
} from '../shared/apps'
import { nowIso, requireText } from './db'
import { getBot } from './organization-store'
import { rowToApp, rowToAppRegistration } from './rows'
import type { AppRegistrationRow, AppRow } from './rows'

export function listApps(db: DatabaseSync): AppRecord[] {
  const rows = db.prepare('SELECT * FROM apps ORDER BY kind DESC, command ASC').all() as unknown as AppRow[]
  return rows.map(rowToApp)
}

export function getApp(db: DatabaseSync, appId: string): AppRecord | null {
  const row = db.prepare('SELECT * FROM apps WHERE id = ?').get(appId) as AppRow | undefined
  return row ? rowToApp(row) : null
}

export function getAppByCommand(db: DatabaseSync, command: string): AppRecord | null {
  const row = db.prepare('SELECT * FROM apps WHERE command = ?').get(command) as AppRow | undefined
  return row ? rowToApp(row) : null
}

export function upsertApp(db: DatabaseSync, input: CreateAppInput): AppRecord {
  const command = (input.command ?? '').trim()
  if (!APP_COMMAND_PATTERN.test(command)) {
    throw new Error('工具包命令名必须是 2–32 位小写字母、数字或短横线，且以字母开头。')
  }
  const kind = input.kind ?? 'custom'
  if (kind === 'custom' && isReservedCommand(command)) {
    throw new Error(`${command} 是系统命令保留名，自定义工具包不能占用。`)
  }
  const entry = (input.entry ?? '').trim()
  if (!entry || entry.length > 160 || /[\\/]|\.\./.test(entry)) {
    throw new Error('工具包入口必须是已登记的入口标识，不能是任意文件路径。')
  }
  const name = requireText(input.name, '工具包名称', 60)
  const description = requireText(input.description, '工具包用途', 200)
  const version = (input.version ?? '1').trim() || '1'
  const now = nowIso()
  const id = input.id?.trim() || `app-${randomUUID()}`
  const existing = getApp(db, id)
  if (existing && existing.kind !== kind) {
    throw new Error('不能修改工具包的内置 / 自定义类型。')
  }
  if (existing?.kind === 'builtin' && command !== existing.command) {
    throw new Error('内置工具包的命令名不可修改。')
  }
  const commandOwner = getAppByCommand(db, command)
  if (commandOwner && commandOwner.id !== id) {
    throw new Error(`命令名「${command}」已被其他工具包占用。`)
  }
  db.prepare(
    `INSERT INTO apps (id, command, name, description, kind, status, entry, version, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, 'active', ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       command = excluded.command,
       name = excluded.name,
       description = excluded.description,
       entry = excluded.entry,
       version = excluded.version,
       updated_at = excluded.updated_at`
  ).run(id, command, name, description, kind, entry, version, now, now)
  const stored = getApp(db, id)
  if (!stored) throw new Error('保存工具包失败。')
  return stored
}

/** 删除工具包本体与全部开通关系；事务由 facade 包住。 */
export function deleteAppRecord(db: DatabaseSync, appId: string): void {
  const app = getApp(db, appId)
  if (!app) throw new Error('要删除的工具包不存在。')
  if (app.kind === 'builtin') throw new Error('内置工具包不可删除。')
  removeAppRows(db, appId)
}

/**
 * 内置工具包目录已从安装包里移除时清理登记（例如某个系统命令下线）。
 * 只处理内置工具包；返回是否真的删掉了一条记录。
 */
export function deleteStaleBuiltinAppRecord(db: DatabaseSync, appId: string): boolean {
  const app = getApp(db, appId)
  if (!app || app.kind !== 'builtin') return false
  removeAppRows(db, appId)
  return true
}

/** 显式清空全部开通关系（含已撤销的历史行），再移除登记。 */
function removeAppRows(db: DatabaseSync, appId: string): void {
  db.prepare('DELETE FROM app_registrations WHERE app_id = ?').run(appId)
  db.prepare('DELETE FROM apps WHERE id = ?').run(appId)
}

export function listAppRegistrations(db: DatabaseSync, appId?: string): AppRegistrationRecord[] {
  const rows = (
    appId
      ? db.prepare('SELECT * FROM app_registrations WHERE app_id = ? ORDER BY bot_id ASC').all(appId)
      : db.prepare('SELECT * FROM app_registrations ORDER BY app_id ASC, bot_id ASC').all()
  ) as unknown as AppRegistrationRow[]
  return rows.map(rowToAppRegistration)
}

export function listEnabledAppsForBot(db: DatabaseSync, botId: string): AppRecord[] {
  const rows = db
    .prepare(
      `SELECT apps.* FROM apps
       JOIN app_registrations ON app_registrations.app_id = apps.id
       WHERE app_registrations.bot_id = ?
         AND app_registrations.status = 'active'
         AND apps.status = 'active'
       ORDER BY apps.kind DESC, apps.command ASC`
    )
    .all(botId) as unknown as AppRow[]
  return rows.map(rowToApp)
}

export function grantApp(
  db: DatabaseSync,
  appId: string,
  botId: string,
  grantedBy = 'system'
): AppRegistrationRecord {
  const app = getApp(db, appId)
  if (!app) throw new Error('要开通的工具包不存在。')
  if (app.status !== 'active') throw new Error('该工具包已停用，不能开通。')
  if (!getBot(db, botId)) throw new Error('要开通工具包的 bot 不存在。')
  const now = nowIso()
  db.prepare(
    `INSERT INTO app_registrations
       (app_id, bot_id, status, granted_at, granted_by, revoked_at, revoked_by)
     VALUES (?, ?, 'active', ?, ?, NULL, NULL)
     ON CONFLICT(app_id, bot_id) DO UPDATE SET
       status = 'active',
       granted_at = excluded.granted_at,
       granted_by = excluded.granted_by,
       revoked_at = NULL,
       revoked_by = NULL`
  ).run(app.id, botId, now, grantedBy)
  const registration = getAppRegistration(db, app.id, botId)
  if (!registration) throw new Error('保存工具包注册关系失败。')
  return registration
}

export function revokeApp(
  db: DatabaseSync,
  appId: string,
  botId: string,
  revokedBy = 'system'
): AppRegistrationRecord {
  if (!getApp(db, appId)) throw new Error('要取消注册的工具包不存在。')
  if (!getBot(db, botId)) throw new Error('要取消注册的 bot 不存在。')
  const now = nowIso()
  db.prepare(
    `INSERT INTO app_registrations
       (app_id, bot_id, status, granted_at, granted_by, revoked_at, revoked_by)
     VALUES (?, ?, 'revoked', ?, ?, ?, ?)
     ON CONFLICT(app_id, bot_id) DO UPDATE SET
       status = 'revoked',
       revoked_at = excluded.revoked_at,
       revoked_by = excluded.revoked_by`
  ).run(appId, botId, now, revokedBy, now, revokedBy)
  const registration = getAppRegistration(db, appId, botId)
  if (!registration) throw new Error('保存工具包注册关系失败。')
  return registration
}

/**
 * 一次性替换某个工具包的全部有效授权。
 *
 * 新增复用 grantApp，移除复用 revokeApp：撤销保留 revoked 审计行，
 * 重新授权时再写回 active。返回实际变化的 bot，供上层只重建受影响会话。
 */
export function setAppGrants(
  db: DatabaseSync,
  appId: string,
  botIds: Iterable<string>,
  changedBy = 'settings'
): { added: string[]; removed: string[] } {
  const app = getApp(db, appId)
  if (!app) throw new Error('要设置授权的工具包不存在。')

  const previous = new Set(
    listAppRegistrations(db, appId)
      .filter((registration) => registration.status === 'active')
      .map((registration) => registration.botId)
  )
  const next = new Set(
    Array.from(botIds)
      .filter((botId): botId is string => typeof botId === 'string')
      .map((botId) => botId.trim())
      .filter((botId) => Boolean(botId))
  )
  const added = Array.from(next).filter((botId) => !previous.has(botId))
  const removed = Array.from(previous).filter((botId) => !next.has(botId))

  for (const botId of added) grantApp(db, appId, botId, changedBy)
  for (const botId of removed) revokeApp(db, appId, botId, changedBy)
  return { added, removed }
}

/**
 * 内置工具包随安装包提供，始终对系统管家可用：登记缺失时补一条开通关系。
 * 只授予系统管家（is_main）——团队 bot 拿不到系统命令。
 */
export function ensureBuiltinAppRegistrations(db: DatabaseSync, botId: string): void {
  db.prepare(
    `INSERT INTO app_registrations
       (app_id, bot_id, status, granted_at, granted_by, revoked_at, revoked_by)
     SELECT id, ?, 'active', ?, 'system', NULL, NULL
     FROM apps
     WHERE kind = 'builtin'
     ON CONFLICT(app_id, bot_id) DO NOTHING`
  ).run(botId, nowIso())
}

export function syncBuiltinAppRegistrations(db: DatabaseSync): void {
  const row = db.prepare('SELECT id FROM bots WHERE is_main = 1 LIMIT 1').get() as
    | { id: string }
    | undefined
  if (row) ensureBuiltinAppRegistrations(db, row.id)
}

function getAppRegistration(
  db: DatabaseSync,
  appId: string,
  botId: string
): AppRegistrationRecord | null {
  const row = db
    .prepare('SELECT * FROM app_registrations WHERE app_id = ? AND bot_id = ?')
    .get(appId, botId) as AppRegistrationRow | undefined
  return row ? rowToAppRegistration(row) : null
}