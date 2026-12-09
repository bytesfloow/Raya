import type { DatabaseSync } from 'node:sqlite'
import { MAIN_BOT_ID, nowIso } from './db'

export const SCHEMA_VERSION = 11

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

  // 老库只做必要迁移；确认卡与工具包机制已移除，旧表直接清掉。
  applyAdditiveMigrations(db)
  db.exec('DROP TABLE IF EXISTS proposals;')
  db.exec('DROP TABLE IF EXISTS app_registrations;')
  db.exec('DROP TABLE IF EXISTS apps;')
  db.exec(`PRAGMA user_version = ${SCHEMA_VERSION};`)
  console.log(`[raya:db] schema upgraded ${version} -> ${SCHEMA_VERSION} (${databasePath})`)
}

/** 增量列：老库缺列就补，已有则跳过；可重复执行。 */
function applyAdditiveMigrations(db: DatabaseSync): void {
  // 工具调用记录：重启后历史对话里仍能看到当时做了什么。
  addColumnIfMissing(db, 'conversation_messages', 'tools_json', 'tools_json TEXT')
  // 有序输出块：保留正文与工具的相对顺序（思考段不落库）。
  addColumnIfMissing(db, 'conversation_messages', 'parts_json', 'parts_json TEXT')
  // 成员级补充指令：追加在角色模板与内置角色提示词之后。
  addColumnIfMissing(db, 'bots', 'system_prompt', "system_prompt TEXT NOT NULL DEFAULT ''")
  // 角色模板：可复用的结构化岗位提示词。
  createPromptProfilesTable(db)
  addColumnIfMissing(
    db,
    'bots',
    'prompt_profile_id',
    'prompt_profile_id TEXT REFERENCES prompt_profiles(id) ON DELETE SET NULL'
  )
  db.exec(
    'CREATE INDEX IF NOT EXISTS ix_bots_prompt_profile ON bots(prompt_profile_id);'
  )
  // 技能可见关系：技能内容在磁盘上，这里只存「谁可以看到」。
  createSkillGrantsTable(db)
  // 工具授权覆盖：只存与角色默认不同的项。
  createToolGrantsTable(db)
}

function createPromptProfilesTable(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS prompt_profiles (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      applies_to TEXT NOT NULL DEFAULT 'any' CHECK (applies_to IN ('chief', 'worker', 'any')),
      mission TEXT NOT NULL DEFAULT '',
      responsibilities_json TEXT NOT NULL DEFAULT '[]',
      methods_json TEXT NOT NULL DEFAULT '[]',
      output_contract TEXT NOT NULL DEFAULT '',
      boundaries_json TEXT NOT NULL DEFAULT '[]',
      style TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE UNIQUE INDEX IF NOT EXISTS ux_prompt_profiles_name ON prompt_profiles(name);
  `)
}

function createSkillGrantsTable(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS skill_grants (
      skill_id TEXT NOT NULL,
      bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
      created_at TEXT NOT NULL,
      PRIMARY KEY (skill_id, bot_id)
    );

    CREATE INDEX IF NOT EXISTS ix_skill_grants_skill ON skill_grants(skill_id);
    CREATE INDEX IF NOT EXISTS ix_skill_grants_bot ON skill_grants(bot_id);
  `)
}

function createToolGrantsTable(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS tool_grants (
      tool_id TEXT NOT NULL,
      bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
      granted INTEGER NOT NULL CHECK (granted IN (0, 1)),
      updated_at TEXT NOT NULL,
      PRIMARY KEY (tool_id, bot_id)
    );

    CREATE INDEX IF NOT EXISTS ix_tool_grants_bot ON tool_grants(bot_id);
  `)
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

      -- 角色模板：可复用的结构化岗位提示词；内置平台 / 角色规则仍在代码里。
      CREATE TABLE IF NOT EXISTS prompt_profiles (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        applies_to TEXT NOT NULL DEFAULT 'any' CHECK (applies_to IN ('chief', 'worker', 'any')),
        mission TEXT NOT NULL DEFAULT '',
        responsibilities_json TEXT NOT NULL DEFAULT '[]',
        methods_json TEXT NOT NULL DEFAULT '[]',
        output_contract TEXT NOT NULL DEFAULT '',
        boundaries_json TEXT NOT NULL DEFAULT '[]',
        style TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE UNIQUE INDEX IF NOT EXISTS ux_prompt_profiles_name ON prompt_profiles(name);

      CREATE TABLE IF NOT EXISTS bots (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        initials TEXT NOT NULL,
        title TEXT NOT NULL DEFAULT '',
        responsibilities TEXT NOT NULL DEFAULT '',
        system_prompt TEXT NOT NULL DEFAULT '',
        prompt_profile_id TEXT REFERENCES prompt_profiles(id) ON DELETE SET NULL,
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

      CREATE INDEX IF NOT EXISTS ix_bots_prompt_profile ON bots(prompt_profile_id);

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
        parts_json TEXT,
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS ix_conversation_messages_conv
        ON conversation_messages(conversation_id, created_at ASC);

      -- 技能可见关系：技能内容在磁盘上，这里只存「哪个 bot 能看到哪个技能」。
      CREATE TABLE IF NOT EXISTS skill_grants (
        skill_id TEXT NOT NULL,
        bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
        created_at TEXT NOT NULL,
        PRIMARY KEY (skill_id, bot_id)
      );

      CREATE INDEX IF NOT EXISTS ix_skill_grants_skill ON skill_grants(skill_id);
      CREATE INDEX IF NOT EXISTS ix_skill_grants_bot ON skill_grants(bot_id);

      -- 工具授权覆盖：只存与角色默认不同的项，删除记录即恢复默认。
      CREATE TABLE IF NOT EXISTS tool_grants (
        tool_id TEXT NOT NULL,
        bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
        granted INTEGER NOT NULL CHECK (granted IN (0, 1)),
        updated_at TEXT NOT NULL,
        PRIMARY KEY (tool_id, bot_id)
      );

      CREATE INDEX IF NOT EXISTS ix_tool_grants_bot ON tool_grants(bot_id);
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
    '用系统命令查询并管理模型提供商、绑定与模型分配',
    now,
    now
  )
  // 只替换旧版默认文案；用户手动改过的描述不动。
  db.prepare(
    'UPDATE bots SET responsibilities = ?, updated_at = ? WHERE id = ? AND responsibilities = ?'
  ).run(
    '用系统命令查询并管理模型提供商、绑定与模型分配',
    now,
    MAIN_BOT_ID,
    '用系统命令查询模型提供商与模型分配；系统变更命令会逐步开放'
  )
}
