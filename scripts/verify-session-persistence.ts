/**
 * 会话/消息持久化的服务路径验证：
 * - 空库迁移到当前 user_version（现为 5）
 * - Main / Chief 消息写入、重开库后顺序与发送者仍在
 * - 新对话清空消息并丢掉旧 session_file
 * - 既有任务消息、任务状态、归档索引不被这次迁移破坏
 */
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createOrganizationRepository } from '../src/persistence/index.ts'

interface CheckResult {
  name: string
  ok: boolean
  detail: string
}

const checks: CheckResult[] = []

function record(name: string, ok: boolean, detail: string): void {
  checks.push({ name, ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}  ${detail}`)
}

function nowIso(): string {
  return new Date().toISOString()
}

const workDir = await mkdtemp(join(tmpdir(), 'raya-session-persist-'))
const dbPath = join(workDir, 'raya.db')

try {
  const repo = createOrganizationRepository(dbPath)
  await repo.open()

  const probe = new DatabaseSync(dbPath, { readOnly: true })
  const versionRow = probe.prepare('PRAGMA user_version').get() as { user_version: number }
  const tables = probe
    .prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")
    .all() as Array<{ name: string }>
  probe.close()

  record(
    'migrate-user-version-4',
    Number(versionRow.user_version) === 5,
    `user_version=${versionRow.user_version}`
  )
  const tableNames = tables.map((row) => row.name)
  record(
    'conversations-tables-exist',
    tableNames.includes('conversations') && tableNames.includes('conversation_messages'),
    `tables=${tableNames.join(',')}`
  )
  record(
    'task-tables-still-exist',
    tableNames.includes('tasks') &&
      tableNames.includes('task_messages') &&
      tableNames.includes('archives'),
    'tasks / task_messages / archives 仍在'
  )

  const orgs = repo.listOrganizations()
  const defaultOrg = orgs.find((org) => org.isDefault) ?? orgs[0]
  if (!defaultOrg) throw new Error('种子团队不存在')

  const main = repo.upsertConversation({ id: 'main', kind: 'main', organizationId: null })
  const chiefId = `chief:${defaultOrg.id}`
  const chief = repo.upsertConversation({
    id: chiefId,
    kind: 'chief',
    organizationId: defaultOrg.id
  })
  record(
    'upsert-main-and-chief',
    main.kind === 'main' && main.organizationId === null && chief.kind === 'chief',
    `main=${main.id} chief=${chief.id}`
  )

  const stamp = 'PERS-20261128-MAIN'
  const chiefStamp = 'PERS-20261128-CHIEF'
  repo.upsertConversationMessage('main', {
    id: 'user-main-1',
    role: 'user',
    text: stamp,
    status: 'complete',
    createdAt: '2026-11-28T04:00:00.000Z'
  })
  repo.upsertConversationMessage('main', {
    id: 'assistant-main-1',
    role: 'assistant',
    text: '收到 Main 标记消息。',
    status: 'complete',
    createdAt: '2026-11-28T04:00:01.000Z'
  })
  repo.upsertConversationMessage(chiefId, {
    id: 'user-chief-1',
    role: 'user',
    text: chiefStamp,
    status: 'complete',
    createdAt: '2026-11-28T04:01:00.000Z'
  })
  repo.upsertConversationMessage(chiefId, {
    id: 'system-chief-1',
    role: 'system',
    text: '系统通知：这是一条可见系统消息。',
    status: 'complete',
    createdAt: '2026-11-28T04:01:02.000Z'
  })
  repo.upsertConversationMessage('main', {
    id: 'assistant-main-streaming',
    role: 'assistant',
    text: 'should-not-persist',
    status: 'streaming',
    createdAt: '2026-11-28T04:00:03.000Z'
  })

  const beforeCloseMain = repo.listConversationMessages('main')
  record(
    'skip-streaming-message',
    beforeCloseMain.length === 2 && !beforeCloseMain.some((item) => item.status === 'streaming'),
    `mainCount=${beforeCloseMain.length}`
  )

  // 任务消息走原表，确认不被新迁移破坏。
  const task = repo.createTask({
    organizationId: defaultOrg.id,
    parentTaskId: null,
    dispatcherKind: 'user',
    dispatcherBotId: null,
    dispatcherName: '用户',
    executorBotId: defaultOrg.bots.find((bot) => !bot.isChief)?.id ?? defaultOrg.bots[0].id,
    executorName: defaultOrg.bots.find((bot) => !bot.isChief)?.name ?? '执行者',
    title: '用户直达持久化探针',
    instructions: 'PERS-20261128-TASK',
    conversationId: 'task-persist-probe'
  })
  repo.upsertTaskMessage(task.id, {
    id: 'user-task-1',
    role: 'user',
    text: 'PERS-20261128-TASK',
    status: 'complete',
    createdAt: '2026-11-28T04:02:00.000Z'
  })
  const archiveDir = join(workDir, 'archives')
  await mkdir(archiveDir, { recursive: true })
  const archivePath = join(archiveDir, `${task.id}.md`)
  await writeFile(archivePath, '# 探针归档\n\n正文仍在。\n', 'utf8')
  const archive = repo.createArchive({
    taskId: task.id,
    organizationId: defaultOrg.id,
    title: '探针归档',
    summary: '正文仍在。',
    filePath: archivePath,
    archivedByUserId: true,
    archivedByBotId: null
  })
  repo.updateTask(task.id, {
    status: 'archived',
    archiveId: archive.id,
    archivedAt: nowIso()
  })

  await repo.close()

  const repo2 = createOrganizationRepository(dbPath)
  await repo2.open()
  const mainAfter = repo2.listConversationMessages('main')
  const chiefAfter = repo2.listConversationMessages(chiefId)
  record(
    'reopen-main-order-and-roles',
    mainAfter.map((item) => `${item.role}:${item.text}`).join('|') ===
      `user:${stamp}|assistant:收到 Main 标记消息。`,
    JSON.stringify(mainAfter.map((item) => ({ role: item.role, text: item.text })))
  )
  record(
    'reopen-chief-order-and-roles',
    chiefAfter.map((item) => `${item.role}:${item.text}`).join('|') ===
      `user:${chiefStamp}|system:系统通知：这是一条可见系统消息。`,
    JSON.stringify(chiefAfter.map((item) => ({ role: item.role, text: item.text })))
  )

  const taskAfter = repo2.getTask(task.id)
  const taskMessages = repo2.listTaskMessages(task.id)
  const archiveAfter = repo2.getArchive(archive.id)
  record(
    'task-status-and-archive-intact',
    taskAfter?.status === 'archived' &&
      taskAfter.archiveId === archive.id &&
      taskMessages[0]?.text === 'PERS-20261128-TASK' &&
      Boolean(archiveAfter),
    `status=${taskAfter?.status} messages=${taskMessages.length} archive=${archiveAfter?.id ?? 'missing'}`
  )

  const versionAfterOpen = new DatabaseSync(dbPath, { readOnly: true })
  const edges = versionAfterOpen.prepare('SELECT COUNT(*) AS count FROM dispatch_edges').get() as {
    count: number
  }
  const version2 = versionAfterOpen.prepare('PRAGMA user_version').get() as { user_version: number }
  versionAfterOpen.close()
  record(
    'dispatch-edges-still-empty',
    Number(edges.count) === 0 && Number(version2.user_version) === 5,
    `edges=${edges.count} user_version=${version2.user_version}`
  )

  repo2.setConversationSessionFile('main', join(workDir, 'old-session.jsonl'))
  repo2.clearConversationMessages('main')
  repo2.setConversationSessionFile('main', null)
  const cleared = repo2.listConversationMessages('main')
  const mainRecord = repo2.getConversation('main')
  record(
    'clear-messages-and-session-file',
    cleared.length === 0 && mainRecord?.sessionFile === null,
    `remaining=${cleared.length} sessionFile=${mainRecord?.sessionFile}`
  )

  // Chief 历史在清空 Main 后仍在
  record(
    'clear-is-per-conversation',
    repo2.listConversationMessages(chiefId).length === 2,
    `chiefRemaining=${repo2.listConversationMessages(chiefId).length}`
  )

  await repo2.close()

  // 模拟从 v3 库升级：先建一个只有旧表的库，再交给仓库迁移。
  const legacyDir = await mkdtemp(join(tmpdir(), 'raya-legacy-v3-'))
  const legacyPath = join(legacyDir, 'raya.db')
  const legacy = new DatabaseSync(legacyPath)
  legacy.exec(`
    PRAGMA user_version = 3;
    CREATE TABLE app_state (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE organizations (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      is_default INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE bots (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      initials TEXT NOT NULL,
      title TEXT NOT NULL DEFAULT '',
      responsibilities TEXT NOT NULL DEFAULT '',
      organization_id TEXT,
      is_chief INTEGER NOT NULL DEFAULT 0,
      is_main INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE dispatch_edges (
      id TEXT PRIMARY KEY,
      organization_id TEXT NOT NULL,
      from_bot_id TEXT NOT NULL,
      to_bot_id TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE TABLE tasks (
      id TEXT PRIMARY KEY,
      organization_id TEXT NOT NULL,
      parent_task_id TEXT,
      dispatcher_kind TEXT NOT NULL,
      dispatcher_bot_id TEXT,
      dispatcher_name TEXT NOT NULL,
      executor_bot_id TEXT,
      executor_name TEXT NOT NULL,
      title TEXT NOT NULL,
      instructions TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'dispatched',
      conversation_id TEXT NOT NULL UNIQUE,
      session_file TEXT,
      archive_id TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      reported_at TEXT,
      archived_at TEXT
    );
    CREATE TABLE task_messages (
      id TEXT PRIMARY KEY,
      task_id TEXT NOT NULL,
      role TEXT NOT NULL,
      text TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE TABLE task_events (
      id TEXT PRIMARY KEY,
      task_id TEXT NOT NULL,
      organization_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      message TEXT NOT NULL,
      dispatcher_conversation_id TEXT NOT NULL,
      dispatcher_name TEXT NOT NULL,
      executor_name TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE TABLE archives (
      id TEXT PRIMARY KEY,
      task_id TEXT NOT NULL UNIQUE,
      organization_id TEXT NOT NULL,
      title TEXT NOT NULL,
      summary TEXT NOT NULL DEFAULT '',
      file_path TEXT NOT NULL,
      archived_by_user INTEGER NOT NULL DEFAULT 0,
      archived_by_bot_id TEXT,
      created_at TEXT NOT NULL
    );
    INSERT INTO organizations VALUES ('org-minimal','最小团队','',1,'2026-11-27T00:00:00.000Z','2026-11-27T00:00:00.000Z');
    INSERT INTO bots VALUES ('bot-main','Main bot','MB','系统管理','管理 Raya 的团队',NULL,0,1,'2026-11-27T00:00:00.000Z','2026-11-27T00:00:00.000Z');
    INSERT INTO tasks VALUES (
      'task-legacy','org-minimal',NULL,'user',NULL,'用户','bot-dev','开发','旧任务','旧说明','reported',
      'task:task-legacy',NULL,NULL,'2026-11-27T00:00:00.000Z','2026-11-27T00:00:00.000Z','2026-11-27T00:00:01.000Z',NULL
    );
    INSERT INTO task_messages VALUES (
      'msg-legacy','task-legacy','user','旧任务用户消息','complete','2026-11-27T00:00:00.000Z'
    );
  `)
  // bots unique indexes expected by the app may be missing; migration only adds new tables + version.
  // The repository also creates missing tables via IF NOT EXISTS and may seed Main if missing.
  // Add required bot for executor optionally. Keep as-is.
  legacy.close()

  const legacyRepo = createOrganizationRepository(legacyPath)
  await legacyRepo.open()
  const legacyDb = new DatabaseSync(legacyPath, { readOnly: true })
  const legacyVersion = legacyDb.prepare('PRAGMA user_version').get() as { user_version: number }
  const hasConversations = Boolean(
    legacyDb.prepare("SELECT name FROM sqlite_master WHERE name='conversations'").get()
  )
  legacyDb.close()
  const legacyTaskMessages = legacyRepo.listTaskMessages('task-legacy')
  const legacyTask = legacyRepo.getTask('task-legacy')
  record(
    'upgrade-v3-to-v4-keeps-tasks',
    Number(legacyVersion.user_version) === 5 &&
      hasConversations &&
      legacyTask?.status === 'reported' &&
      legacyTaskMessages[0]?.text === '旧任务用户消息',
    `user_version=${legacyVersion.user_version} status=${legacyTask?.status} msg=${legacyTaskMessages[0]?.text ?? 'none'}`
  )
  await legacyRepo.close()
  await rm(legacyDir, { recursive: true, force: true })
} catch (error) {
  record('unexpected-error', false, error instanceof Error ? error.message : String(error))
} finally {
  await rm(workDir, { recursive: true, force: true }).catch(() => undefined)
}

const failed = checks.filter((item) => !item.ok)
console.log(`\n${checks.length - failed.length}/${checks.length} passed`)
if (failed.length > 0) {
  process.exitCode = 1
}

export {}
