import type { DatabaseSync } from 'node:sqlite'
import { MAIN_BOT_ID, nowIso } from './db'

export const SCHEMA_VERSION = 14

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

  // 任务模型已整体换成会话模型：任务、归档与全部对话历史不迁移，直接清掉重建。
  // 团队、成员、技能可见关系、工具授权与 app_state 保留。
  applyAdditiveMigrations(db)
  rebuildSessionModel(db)
  db.exec(`PRAGMA user_version = ${SCHEMA_VERSION};`)
  console.log(`[raya:db] schema upgraded ${version} -> ${SCHEMA_VERSION} (${databasePath})`)
}

/** 增量列：老库缺列就补，已有则跳过；可重复执行。 */
function applyAdditiveMigrations(db: DatabaseSync): void {
  // 成员级补充指令：追加在内置角色提示词之后（已迁移到 custom_chapters）。
  addColumnIfMissing(db, 'bots', 'system_prompt', "system_prompt TEXT NOT NULL DEFAULT ''")
  // 自定义提示词章节 JSON：[{ id, title, body }, ...]
  addColumnIfMissing(db, 'bots', 'custom_chapters', "custom_chapters TEXT NOT NULL DEFAULT '[]'")
  createPromptChapterRevisionsTable(db)
  migrateSystemPromptToCustomChapters(db)
  // 技能可见关系：技能内容在磁盘上，这里只存「谁可以看到」。
  createSkillGrantsTable(db)
  // 工具授权覆盖：只存与角色默认不同的项。
  createToolGrantsTable(db)
}

function createPromptChapterRevisionsTable(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS prompt_chapter_revisions (
      id TEXT PRIMARY KEY,
      bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
      organization_id TEXT REFERENCES organizations(id) ON DELETE SET NULL,
      actor_bot_id TEXT REFERENCES bots(id) ON DELETE SET NULL,
      actor_name TEXT NOT NULL,
      chapter_id TEXT NOT NULL,
      chapter_title TEXT NOT NULL,
      action TEXT NOT NULL CHECK (action IN ('add', 'update', 'delete')),
      before_body TEXT,
      after_body TEXT,
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS ix_prompt_chapter_revisions_bot
      ON prompt_chapter_revisions(bot_id, created_at DESC);
  `)
}

/**
 * 把旧 system_prompt 迁成一个「补充说明」自定义章节。
 * 可重复执行：仅当 custom_chapters 为空且 system_prompt 非空时迁移。
 */
function migrateSystemPromptToCustomChapters(db: DatabaseSync): void {
  const exists = db
    .prepare("SELECT 1 AS hit FROM sqlite_master WHERE type = 'table' AND name = 'bots'")
    .get() as { hit: number } | undefined
  if (!exists) return
  const columns = db.prepare('PRAGMA table_info(bots)').all() as Array<{ name: string }>
  if (!columns.some((item) => item.name === 'custom_chapters')) return
  if (!columns.some((item) => item.name === 'system_prompt')) return

  const rows = db
    .prepare('SELECT id, system_prompt, custom_chapters FROM bots')
    .all() as Array<{ id: string; system_prompt: string; custom_chapters: string }>
  const update = db.prepare(
    'UPDATE bots SET custom_chapters = ?, system_prompt = ?, updated_at = ? WHERE id = ?'
  )
  const now = nowIso()
  for (const row of rows) {
    const legacy = (row.system_prompt ?? '').trim()
    if (!legacy) continue
    let chapters: unknown
    try {
      chapters = JSON.parse(row.custom_chapters || '[]')
    } catch {
      chapters = []
    }
    if (Array.isArray(chapters) && chapters.length > 0) continue
    const next = [
      {
        id: `chapter-migrated-${row.id}`,
        title: '补充说明',
        body: legacy
      }
    ]
    update.run(JSON.stringify(next), '', now, row.id)
  }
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

/** SQLite 不支持删除不存在的列；重复执行迁移时先查列是否存在。 */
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

/**
 * 旧库升级：先删子表再删父表，避免外键级联把仍然有用的行一起带走。
 * 团队与成员不动；会话、消息、事件、归档全部按新结构重建。
 */
function rebuildSessionModel(db: DatabaseSync): void {
  db.exec('BEGIN IMMEDIATE;')
  try {
    for (const table of [
      'conversation_messages',
      'conversations',
      'task_messages',
      'task_events',
      'archives',
      'tasks'
    ]) {
      db.exec(`DROP TABLE IF EXISTS ${table};`)
    }
    createSessionTables(db)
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

function createSessionTables(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS sessions (
      id TEXT PRIMARY KEY,
      organization_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
      chief_bot_id TEXT REFERENCES bots(id) ON DELETE SET NULL,
      chief_name TEXT NOT NULL,
      member_bot_id TEXT REFERENCES bots(id) ON DELETE SET NULL,
      member_name TEXT NOT NULL,
      title TEXT NOT NULL,
      instructions TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'closed', 'failed')),
      conversation_id TEXT NOT NULL UNIQUE,
      session_file TEXT,
      rounds INTEGER NOT NULL DEFAULT 0,
      archive_id TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      closed_at TEXT
    );

    CREATE INDEX IF NOT EXISTS ix_sessions_org_created ON sessions(organization_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS ix_sessions_member ON sessions(member_bot_id, created_at DESC);

    CREATE TABLE IF NOT EXISTS session_messages (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      role TEXT NOT NULL,
      text TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL,
      tools_json TEXT,
      parts_json TEXT,
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS ix_session_messages_session
      ON session_messages(session_id, created_at ASC);

    CREATE TABLE IF NOT EXISTS session_events (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      organization_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
      kind TEXT NOT NULL,
      message TEXT NOT NULL,
      chief_conversation_id TEXT NOT NULL,
      chief_name TEXT NOT NULL,
      member_name TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS ix_session_events_created ON session_events(created_at DESC);
    CREATE INDEX IF NOT EXISTS ix_session_events_chief
      ON session_events(chief_conversation_id, created_at DESC);

    CREATE TABLE IF NOT EXISTS archives (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL UNIQUE REFERENCES sessions(id) ON DELETE CASCADE,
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
      kind TEXT NOT NULL CHECK (kind IN ('main', 'chief', 'session')),
      organization_id TEXT REFERENCES organizations(id) ON DELETE CASCADE,
      session_file TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      CHECK (
        (kind = 'main' AND organization_id IS NULL)
        OR (kind IN ('chief', 'session') AND organization_id IS NOT NULL)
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
  `)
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
        system_prompt TEXT NOT NULL DEFAULT '',
        custom_chapters TEXT NOT NULL DEFAULT '[]',
        organization_id TEXT REFERENCES organizations(id) ON DELETE SET NULL,
        is_chief INTEGER NOT NULL DEFAULT 0 CHECK (is_chief IN (0, 1)),
        is_main INTEGER NOT NULL DEFAULT 0 CHECK (is_main IN (0, 1)),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        -- 系统管家是独立 bot：不属于任何团队。
        CHECK (is_main = 0 OR organization_id IS NULL),
        -- 团队幕僚长必须在某个团队里。
        CHECK (is_chief = 0 OR organization_id IS NOT NULL)
      );

      CREATE UNIQUE INDEX IF NOT EXISTS ux_bots_single_main ON bots(is_main) WHERE is_main = 1;

      CREATE UNIQUE INDEX IF NOT EXISTS ux_bots_one_chief_per_org
        ON bots(organization_id) WHERE is_chief = 1;
    `)
    createSkillGrantsTable(db)
    createToolGrantsTable(db)
    createPromptChapterRevisionsTable(db)
    createSessionTables(db)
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
