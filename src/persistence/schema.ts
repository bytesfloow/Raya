import type { DatabaseSync } from 'node:sqlite'
import { MAIN_BOT_ID, nowIso } from './db'

export const SCHEMA_VERSION = 4

export function initializeDatabase(db: DatabaseSync, databasePath: string): void {
  migrate(db, databasePath)
  seedIfNeeded(db)
}

function migrate(db: DatabaseSync, databasePath: string): void {
  const version = Number(
    (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version ?? 0
  )
  if (version === SCHEMA_VERSION) return
  if (version > SCHEMA_VERSION) {
    throw new Error(
      `数据库结构比本程序新：${databasePath} 的 user_version 为 ${version}，本程序只认到 ${SCHEMA_VERSION}。请升级程序后再启动。`
    )
  }

  const tableCount = db
    .prepare(
      "SELECT COUNT(*) AS count FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'"
    )
    .get() as { count: number }
  if (version === 0 && tableCount.count === 0) {
    createSchema(db)
    return
  }

  // 老库：只补增量列，绝不删数据，也不再要求用户删库重建。
  applyAdditiveMigrations(db)
  db.exec(`PRAGMA user_version = ${SCHEMA_VERSION};`)
  console.log(`[raya:db] schema upgraded ${version} -> ${SCHEMA_VERSION} (${databasePath})`)
}

/** 增量列：老库缺列就补，已有则跳过；可重复执行。 */
function applyAdditiveMigrations(db: DatabaseSync): void {
  // 工具调用记录：重启后历史对话里仍能看到当时做了什么。
  addColumnIfMissing(db, 'conversation_messages', 'tools_json', 'tools_json TEXT')
  // 不可逆变更的二次确认短语。
  addColumnIfMissing(db, 'proposals', 'confirm_text', 'confirm_text TEXT')
  // 载荷里是否带过密钥（密钥本身不落盘）：重启后据此作废，避免静默丢密钥。
  addColumnIfMissing(db, 'proposals', 'has_secret', 'has_secret INTEGER NOT NULL DEFAULT 0')
}

function addColumnIfMissing(
  db: DatabaseSync,
  table: string,
  column: string,
  ddl: string
): void {
  const exists = db
    .prepare("SELECT 1 AS hit FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(table) as { hit: number } | undefined
  if (!exists) return
  const columns = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>
  if (columns.some((item) => item.name === column)) return
  db.exec(`ALTER TABLE ${table} ADD COLUMN ${ddl}`)
  console.log(`[raya:db] added column ${table}.${column}`)
}

function createSchema(db: DatabaseSync): void {
  db.exec('BEGIN IMMEDIATE;')
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS app_state (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS organizations (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        is_default INTEGER NOT NULL DEFAULT 0 CHECK (is_default IN (0, 1)),
        is_system INTEGER NOT NULL DEFAULT 0 CHECK (is_system IN (0, 1)),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE UNIQUE INDEX IF NOT EXISTS ux_organizations_single_default
        ON organizations(is_default) WHERE is_default = 1;

      -- 全库最多一个系统团队。
      CREATE UNIQUE INDEX IF NOT EXISTS ux_organizations_single_system
        ON organizations(is_system) WHERE is_system = 1;

      CREATE TABLE IF NOT EXISTS bots (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        initials TEXT NOT NULL,
        title TEXT NOT NULL DEFAULT '',
        responsibilities TEXT NOT NULL DEFAULT '',
        organization_id TEXT REFERENCES organizations(id) ON DELETE SET NULL,
        is_chief INTEGER NOT NULL DEFAULT 0 CHECK (is_chief IN (0, 1)),
        is_main INTEGER NOT NULL DEFAULT 0 CHECK (is_main IN (0, 1)),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        -- 系统管家是独立 bot：不属于任何团队。
        CHECK (is_main = 0 OR organization_id IS NULL),
        -- 团队 Chief 必须在某个团队里。
        CHECK (is_chief = 0 OR organization_id IS NOT NULL)
      );

      CREATE UNIQUE INDEX IF NOT EXISTS ux_bots_single_main ON bots(is_main) WHERE is_main = 1;

      CREATE UNIQUE INDEX IF NOT EXISTS ux_bots_one_chief_per_org
        ON bots(organization_id) WHERE is_chief = 1;

      CREATE TABLE IF NOT EXISTS tasks (
        id TEXT PRIMARY KEY,
        organization_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
        parent_task_id TEXT REFERENCES tasks(id) ON DELETE SET NULL,
        dispatcher_kind TEXT NOT NULL CHECK (dispatcher_kind IN ('user', 'bot')),
        dispatcher_bot_id TEXT REFERENCES bots(id) ON DELETE SET NULL,
        dispatcher_name TEXT NOT NULL,
        executor_bot_id TEXT REFERENCES bots(id) ON DELETE SET NULL,
        executor_name TEXT NOT NULL,
        title TEXT NOT NULL,
        instructions TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'dispatched'
          CHECK (status IN ('dispatched', 'working', 'reported', 'archived', 'failed')),
        conversation_id TEXT NOT NULL UNIQUE,
        session_file TEXT,
        archive_id TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        reported_at TEXT,
        archived_at TEXT,
        CHECK (dispatcher_kind = 'user' OR dispatcher_bot_id IS NOT NULL)
      );

      CREATE INDEX IF NOT EXISTS ix_tasks_org_created ON tasks(organization_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS ix_tasks_dispatcher ON tasks(dispatcher_bot_id, created_at DESC);

      CREATE TABLE IF NOT EXISTS task_messages (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        role TEXT NOT NULL,
        text TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS ix_task_messages_task ON task_messages(task_id, created_at ASC);

      CREATE TABLE IF NOT EXISTS task_events (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        organization_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
        kind TEXT NOT NULL,
        message TEXT NOT NULL,
        dispatcher_conversation_id TEXT NOT NULL,
        dispatcher_name TEXT NOT NULL,
        executor_name TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS ix_task_events_created ON task_events(created_at DESC);
      CREATE INDEX IF NOT EXISTS ix_task_events_dispatcher
        ON task_events(dispatcher_conversation_id, created_at DESC);

      CREATE TABLE IF NOT EXISTS archives (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL UNIQUE REFERENCES tasks(id) ON DELETE CASCADE,
        organization_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
        title TEXT NOT NULL,
        summary TEXT NOT NULL DEFAULT '',
        file_path TEXT NOT NULL,
        archived_by_user INTEGER NOT NULL DEFAULT 0 CHECK (archived_by_user IN (0, 1)),
        archived_by_bot_id TEXT REFERENCES bots(id) ON DELETE SET NULL,
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS ix_archives_created ON archives(created_at DESC);

      CREATE TABLE IF NOT EXISTS conversations (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL CHECK (kind IN ('main', 'app_dev', 'chief', 'task')),
        organization_id TEXT REFERENCES organizations(id) ON DELETE CASCADE,
        session_file TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        CHECK (
          (kind IN ('main', 'app_dev') AND organization_id IS NULL)
          OR (kind IN ('chief', 'task') AND organization_id IS NOT NULL)
        )
      );

      CREATE INDEX IF NOT EXISTS ix_conversations_org ON conversations(organization_id, updated_at DESC);

      CREATE TABLE IF NOT EXISTS conversation_messages (
        id TEXT PRIMARY KEY,
        conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
        role TEXT NOT NULL,
        text TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL,
        tools_json TEXT,
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS ix_conversation_messages_conv
        ON conversation_messages(conversation_id, created_at ASC);

      CREATE TABLE IF NOT EXISTS proposals (
        id TEXT PRIMARY KEY,
        conversation_id TEXT NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN (
          'create_bot', 'update_bot', 'delete_bot',
          'create_organization', 'update_organization',
          'move_member', 'copy_member', 'delete_member',
          'copy_organization', 'delete_organization', 'model_settings',
          'grant_app', 'revoke_app', 'create_app', 'update_app'
        )),
        title TEXT NOT NULL,
        summary TEXT NOT NULL,
        changes_json TEXT NOT NULL,
        warnings_json TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN (
          'pending', 'applied', 'rejected', 'failed', 'cancelled'
        )),
        created_at TEXT NOT NULL,
        resolved_at TEXT,
        result_text TEXT,
        confirm_text TEXT,
        has_secret INTEGER NOT NULL DEFAULT 0
      );

      CREATE INDEX IF NOT EXISTS ix_proposals_conv
        ON proposals(conversation_id, created_at ASC);

      CREATE TABLE IF NOT EXISTS apps (
        id TEXT PRIMARY KEY,
        command TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        kind TEXT NOT NULL CHECK (kind IN ('builtin', 'custom')),
        status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled')),
        entry TEXT NOT NULL,
        version TEXT NOT NULL DEFAULT '1',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS app_registrations (
        app_id TEXT NOT NULL REFERENCES apps(id) ON DELETE CASCADE,
        bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
        status TEXT NOT NULL CHECK (status IN ('active', 'revoked')),
        granted_at TEXT NOT NULL,
        granted_by TEXT NOT NULL,
        revoked_at TEXT,
        revoked_by TEXT,
        PRIMARY KEY (app_id, bot_id)
      );

      CREATE INDEX IF NOT EXISTS ix_app_registrations_bot
        ON app_registrations(bot_id, status);
    `)
    db.exec(`PRAGMA user_version = ${SCHEMA_VERSION};`)
    db.exec('COMMIT;')
  } catch (error) {
    try {
      db.exec('ROLLBACK;')
    } catch {
      // 保留原始错误。
    }
    throw error
  }
}

/** 首次启动只种系统管家；业务团队一律由用户自己建，空库就是空团队。 */
function seedIfNeeded(db: DatabaseSync): void {
  seedMainBot(db)
}

/** 系统管家：独立 bot，不属于任何团队；存在即保持。 */
function seedMainBot(db: DatabaseSync): void {
  const now = nowIso()
  db.prepare(
    `INSERT INTO bots
      (id, name, initials, title, responsibilities, organization_id,
       is_chief, is_main, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, NULL, 0, 1, ?, ?)
     ON CONFLICT(id) DO NOTHING`
  ).run(
    MAIN_BOT_ID,
    '系统管家',
    'SM',
    '系统管理',
    '用系统命令管理供应商、模型、应用与团队，并直接执行系统操作',
    now,
    now
  )
}
