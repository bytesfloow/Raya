/**
 * 会话/消息持久化的服务路径验证：
 * - 空库建立当前结构，user_version 等于 SCHEMA_VERSION
 * - Main / Chief 消息写入、重开库后顺序与发送者仍在
 * - 新对话清空消息并丢掉旧 session_file
 * - 任务消息、任务状态、归档索引不被会话持久化影响
 */
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createOrganizationRepository, SCHEMA_VERSION } from '../src/persistence/index.ts'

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
    'schema-version',
    Number(versionRow.user_version) === SCHEMA_VERSION,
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

  // 空库不再种任何业务团队：脚本自己建探针团队，后续对话 / 任务都挂在它名下。
  record(
    'empty-database-has-no-seeded-teams',
    repo.listOrganizations().length === 0,
    `teams=${repo.listOrganizations().map((org) => org.name).join(',') || '(none)'}`
  )
  const defaultOrg = repo.createOrganization({
    name: '会话持久化探针团队',
    description: '回归：会话 / 消息 / 任务持久化',
    newChief: { name: '持久化首席', responsibilities: '汇总与派发' },
    newMembers: [{ name: '持久化执行', responsibilities: '执行任务' }]
  })
  record(
    'probe-team-created-and-current',
    defaultOrg.bots.length === 2 &&
      defaultOrg.isSystem === false &&
      repo.getCurrentOrganizationId() === defaultOrg.id,
    `team=${defaultOrg.name} bots=${defaultOrg.bots.length} current=${String(
      repo.getCurrentOrganizationId()
    )}`
  )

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

  // 任务消息走原表，确认与会话持久化互不干扰。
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
