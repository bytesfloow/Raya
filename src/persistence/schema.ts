import type { DatabaseSync } from 'node:sqlite'
import {
  APP_DEV_BOT_ID,
  APP_DEV_BOT_INITIALS,
  APP_DEV_BOT_NAME,
  APP_DEV_BOT_RESPONSIBILITIES,
  APP_DEV_BOT_TITLE,
  OFFICIAL_RAYA_APP_ID,
  OFFICIAL_RAYA_COMMAND,
  OFFICIAL_RAYA_DESCRIPTION,
  OFFICIAL_RAYA_ENTRY,
  OFFICIAL_RAYA_NAME
} from '../shared/apps'
import {
  DEFAULT_CURRENT_ORG_KEY,
  DEFAULT_ORG_ID,
  DEFAULT_ORG_NAME,
  MAIN_BOT_ID,
  ORG_ADMIN_BOT_ID,
  PROVIDER_ADMIN_BOT_ID,
  SYSTEM_ORG_ID,
  SYSTEM_ORG_NAME,
  TOOL_ADMIN_BOT_ID,
  nowIso,
  transaction
} from './db'
import type { SystemRole } from '../shared/organization'

export const SCHEMA_VERSION = 2

export function initializeDatabase(db: DatabaseSync, databasePath: string): void {
  migrate(db, databasePath)
  seedOfficialApp(db)
  seedIfNeeded(db)
}

function migrate(db: DatabaseSync, databasePath: string): void {
  const version = Number(
    (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version ?? 0
  )
  if (version === SCHEMA_VERSION) return

  const tableCount = db
    .prepare(
      "SELECT COUNT(*) AS count FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'"
    )
    .get() as { count: number }
  if (version !== 0 || tableCount.count > 0) {
    throw new Error(
      `数据库结构不匹配：${databasePath} 的 user_version 为 ${version}，本程序要求 ${SCHEMA_VERSION}。请删除该数据库文件后重启。`
    )
  }

  createSchema(db)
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
        system_role TEXT CHECK (
          system_role IS NULL OR system_role IN ('provider_admin', 'tool_admin', 'org_admin')
        ),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        -- 系统首席一定是某个团队（系统团队）的 Chief。
        CHECK (is_main = 0 OR is_chief = 1),
        -- 系统管理员必须属于某个团队（系统团队）。
        CHECK (system_role IS NULL OR organization_id IS NOT NULL)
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
        result_text TEXT
      );

      CREATE INDEX IF NOT EXISTS ix_proposals_conv
        ON proposals(conversation_id, created_at ASC);

      CREATE TABLE IF NOT EXISTS apps (
        id TEXT PRIMARY KEY,
        command TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        kind TEXT NOT NULL CHECK (kind IN ('official', 'custom')),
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

/** 官方 raya 是内置系统应用：存在即更新元数据，不允许删除。 */
function seedOfficialApp(db: DatabaseSync): void {
  const now = nowIso()
  db.prepare(
    `INSERT INTO apps
       (id, command, name, description, kind, status, entry, version, created_at, updated_at)
     VALUES (?, ?, ?, ?, 'official', 'active', ?, '1', ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       command = excluded.command,
       name = excluded.name,
       description = excluded.description,
       entry = excluded.entry,
       updated_at = excluded.updated_at`
  ).run(
    OFFICIAL_RAYA_APP_ID,
    OFFICIAL_RAYA_COMMAND,
    OFFICIAL_RAYA_NAME,
    OFFICIAL_RAYA_DESCRIPTION,
    OFFICIAL_RAYA_ENTRY,
    now,
    now
  )
}

function seedIfNeeded(db: DatabaseSync): void {
  // 只在真正首次初始化（库里还没有任何团队）时种最小团队。
  // 用户把业务团队删光后重启，不得又自动建回一个。
  const hadAnyOrganization = Boolean(
    db.prepare('SELECT 1 AS found FROM organizations LIMIT 1').get() as
      | { found: number }
      | undefined
  )
  seedSystemTeam(db)
  seedAppDevBot(db)

  if (hadAnyOrganization) return
  seedMinimalTeam(db)
}

interface SystemTeamMemberSeed {
  id: string
  name: string
  initials: string
  title: string
  responsibilities: string
  isMain: boolean
  systemRole: SystemRole | null
}

/** 系统团队的固定编制：首席 + 三位管理员。 */
const SYSTEM_TEAM_MEMBERS: SystemTeamMemberSeed[] = [
  {
    id: MAIN_BOT_ID,
    name: '系统管家',
    initials: 'SM',
    title: '系统首席',
    responsibilities: '协调系统事务，向管理员派发任务',
    isMain: true,
    systemRole: null
  },
  {
    id: PROVIDER_ADMIN_BOT_ID,
    name: '供应商管理员',
    initials: 'PA',
    title: '模型供应商',
    responsibilities: '管理模型供应商与模型分配',
    isMain: false,
    systemRole: 'provider_admin'
  },
  {
    id: TOOL_ADMIN_BOT_ID,
    name: '工具管理员',
    initials: 'TA',
    title: '应用与工具',
    responsibilities: '管理应用的创建、配置与开通',
    isMain: false,
    systemRole: 'tool_admin'
  },
  {
    id: ORG_ADMIN_BOT_ID,
    name: '组织管理员',
    initials: 'OA',
    title: '团队与成员',
    responsibilities: '管理团队与成员结构',
    isMain: false,
    systemRole: 'org_admin'
  }
]

/** 系统团队是内置团队：全库唯一，成员固定，删不掉。 */
function seedSystemTeam(db: DatabaseSync): void {
  const existing = db.prepare('SELECT id FROM organizations WHERE is_system = 1 LIMIT 1').get() as
    | { id: string }
    | undefined
  if (existing) return

  transaction(db, () => {
    const now = nowIso()
    db.prepare(
      `INSERT INTO organizations (id, name, description, is_default, is_system, created_at, updated_at)
       VALUES (?, ?, ?, 0, 1, ?, ?)`
    ).run(
      SYSTEM_ORG_ID,
      SYSTEM_ORG_NAME,
      '系统首席协调，供应商、工具、组织三位管理员各管一域。',
      now,
      now
    )

    for (const member of SYSTEM_TEAM_MEMBERS) {
      db.prepare(
        `INSERT INTO bots
          (id, name, initials, title, responsibilities, organization_id,
           is_chief, is_main, system_role, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        member.id,
        member.name,
        member.initials,
        member.title,
        member.responsibilities,
        SYSTEM_ORG_ID,
        member.isMain ? 1 : 0,
        member.isMain ? 1 : 0,
        member.systemRole,
        now,
        now
      )
    }
  })
}

/** 「应用开发」是稳定系统 bot，不属于任何团队；存在即保持，不复制团队时也不复制它。 */
function seedAppDevBot(db: DatabaseSync): void {
  const now = nowIso()
  db.prepare(
    `INSERT INTO bots
      (id, name, initials, title, responsibilities, organization_id,
       is_chief, is_main, system_role, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, NULL, 0, 0, NULL, ?, ?)
     ON CONFLICT(id) DO NOTHING`
  ).run(
    APP_DEV_BOT_ID,
    APP_DEV_BOT_NAME,
    APP_DEV_BOT_INITIALS,
    APP_DEV_BOT_TITLE,
    APP_DEV_BOT_RESPONSIBILITIES,
    now,
    now
  )
}

/** 最小团队：普通业务团队，不再是系统首席的归属。 */
function seedMinimalTeam(db: DatabaseSync): void {
  transaction(db, () => {
    const now = nowIso()
    db.prepare(
      `INSERT INTO organizations (id, name, description, is_default, is_system, created_at, updated_at)
       VALUES (?, ?, ?, 1, 0, ?, ?)`
    ).run(
      DEFAULT_ORG_ID,
      DEFAULT_ORG_NAME,
      'Chief 统筹，专业角色各守一席。',
      now,
      now
    )

    const seededBots: Array<{
      id: string
      name: string
      initials: string
      title: string
      responsibilities: string
      isChief: boolean
    }> = [
      {
        id: 'bot-minimal-chief',
        name: 'Chief',
        initials: 'CH',
        title: '总指挥',
        responsibilities: '拆解目标、派发任务、收口汇报',
        isChief: true
      },
      {
        id: 'bot-minimal-architect',
        name: '架构师',
        initials: 'AR',
        title: '方案设计',
        responsibilities: '系统设计、技术选型、风险预判',
        isChief: false
      },
      {
        id: 'bot-minimal-developer',
        name: '开发',
        initials: 'DV',
        title: '工程实现',
        responsibilities: '编码实现、构建验证、交付变更',
        isChief: false
      },
      {
        id: 'bot-minimal-reviewer',
        name: '审查',
        initials: 'RV',
        title: '质量审查',
        responsibilities: '代码审查、测试验证、问题回溯',
        isChief: false
      }
    ]

    for (const bot of seededBots) {
      db.prepare(
        `INSERT INTO bots
          (id, name, initials, title, responsibilities, organization_id,
           is_chief, is_main, system_role, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 0, NULL, ?, ?)`
      ).run(
        bot.id,
        bot.name,
        bot.initials,
        bot.title,
        bot.responsibilities,
        DEFAULT_ORG_ID,
        bot.isChief ? 1 : 0,
        now,
        now
      )
    }

    db.prepare(
      `INSERT INTO app_state (key, value) VALUES (?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`
    ).run(DEFAULT_CURRENT_ORG_KEY, DEFAULT_ORG_ID)
  })
}
