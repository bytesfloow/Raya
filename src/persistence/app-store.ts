import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import {
  APP_COMMAND_PATTERN,
  OFFICIAL_RAYA_APP_ID,
  OFFICIAL_RAYA_COMMAND,
  type AppRecord,
  type AppRegistrationRecord,
  type CreateAppInput
} from '../shared/apps'
import { nowIso, requireText } from './db'
import { getBot, listBotIds } from './organization-store'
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
    throw new Error('应用命令名必须是 2–32 位小写字母、数字或短横线，且以字母开头。')
  }
  const kind = input.kind ?? 'custom'
  if (kind === 'official' && command !== OFFICIAL_RAYA_COMMAND) {
    throw new Error('官方内置命令名只能使用 raya。')
  }
  if (kind === 'custom' && command === OFFICIAL_RAYA_COMMAND) {
    throw new Error('raya 是官方内置命令名，自定义应用不能占用。')
  }
  const entry = (input.entry ?? '').trim()
  if (!entry || entry.length > 160 || /[\\/]|\.\./.test(entry)) {
    throw new Error('应用入口必须是已登记的入口标识，不能是任意文件路径。')
  }
  const name = requireText(input.name, '应用名称', 60)
  const description = requireText(input.description, '应用用途', 200)
  const version = (input.version ?? '1').trim() || '1'
  const now = nowIso()
  const id = input.id?.trim() || `app-${randomUUID()}`
  const existing = getApp(db, id)
  if (existing && existing.kind !== kind) {
    throw new Error('不能修改应用的内置 / 自定义类型。')
  }
  if (existing?.kind === 'official' && command !== existing.command) {
    throw new Error('官方内置应用的命令名不可修改。')
  }
  const commandOwner = getAppByCommand(db, command)
  if (commandOwner && commandOwner.id !== id) {
    throw new Error(`命令名「${command}」已被其他应用占用。`)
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
  if (!stored) throw new Error('保存应用失败。')
  return stored
}

/** 删除应用本体与全部开通关系；事务由 facade 包住。 */
export function deleteAppRecord(db: DatabaseSync, appId: string): void {
  const app = getApp(db, appId)
  if (!app) throw new Error('要删除的应用不存在。')
  if (app.kind === 'official') throw new Error('官方内置应用不可删除。')
  // 显式清空全部开通关系（含已撤销的历史行），再移除登记；
  // 外键级联只是兜底，不依赖它保证设置页删除语义。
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
  if (!app) throw new Error('要开通的应用不存在。')
  if (app.status !== 'active') throw new Error('该应用已停用，不能开通。')
  if (!getBot(db, botId)) throw new Error('要开通应用的 bot 不存在。')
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
  if (!registration) throw new Error('保存应用注册关系失败。')
  return registration
}

export function revokeApp(
  db: DatabaseSync,
  appId: string,
  botId: string,
  revokedBy = 'system'
): AppRegistrationRecord {
  if (!getApp(db, appId)) throw new Error('要取消注册的应用不存在。')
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
  if (!registration) throw new Error('保存应用注册关系失败。')
  return registration
}

export function ensureOfficialAppRegistration(db: DatabaseSync, botId: string): void {
  db.prepare(
    `INSERT INTO app_registrations
       (app_id, bot_id, status, granted_at, granted_by, revoked_at, revoked_by)
     SELECT ?, ?, 'active', ?, 'system', NULL, NULL
     WHERE EXISTS (SELECT 1 FROM apps WHERE id = ?)
     ON CONFLICT(app_id, bot_id) DO NOTHING`
  ).run(OFFICIAL_RAYA_APP_ID, botId, nowIso(), OFFICIAL_RAYA_APP_ID)
}

export function syncDefaultAppRegistrations(db: DatabaseSync): void {
  for (const botId of listBotIds(db)) ensureOfficialAppRegistration(db, botId)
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