/**
 * 会话/消息持久化的服务路径验证：
 * - 空库建立当前结构，user_version 等于 SCHEMA_VERSION
 * - Main / Chief 消息写入、重开库后顺序与发送者仍在
 * - 新对话清空消息并丢掉旧 session_file
 * - 成员会话（sessions / session_messages）、会话归档索引不被主对话持久化影响
 * - 关闭会话即归档：会话状态、归档索引与轮次在重开库后仍然一致
 * - 旧的任务表在升级后已不存在
 *
 * 不启动 Electron，不调用真实模型；使用临时 SQLite。
 * 运行：
 *   npx esbuild scripts/verify-session-persistence.ts --bundle --platform=node \
 *     --format=esm --packages=external --outfile=tmp/verify-session-persistence.mjs
 *   node tmp/verify-session-persistence.mjs
 */
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createOrganizationRepository, SCHEMA_VERSION } from '../src/persistence/index.ts'
import { sessionConversationId } from '../src/shared/chat.ts'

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
    'session-tables-exist',
    tableNames.includes('sessions') &&
      tableNames.includes('session_messages') &&
      tableNames.includes('session_events') &&
      tableNames.includes('archives'),
    'sessions / session_messages / session_events / archives 仍在'
  )
  record(
    'legacy-task-tables-gone',
    !tableNames.includes('tasks') &&
      !tableNames.includes('task_messages') &&
      !tableNames.includes('task_events'),
    'tasks / task_messages / task_events 已随会话模型下线'
  )

  // 空库不再种任何业务团队：脚本自己建探针团队，后续对话 / 会话都挂在它名下。
  record(
    'empty-database-has-no-seeded-teams',
    repo.listOrganizations().length === 0,
    `teams=${repo.listOrganizations().map((org) => org.name).join(',') || '(none)'}`
  )
  const defaultOrg = repo.createOrganization({
    name: '会话持久化探针团队',
    description: '回归：会话 / 消息持久化',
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

  // 成员会话走 sessions 表，确认与主对话持久化互不干扰。
  const chiefBot = defaultOrg.bots.find((bot) => bot.isChief)
  const memberBot = defaultOrg.bots.find((bot) => !bot.isChief)
  if (!chiefBot || !memberBot) throw new Error('探针团队缺少幕僚长或成员。')
  const sessionId = 'session-persist-probe'
  const session = repo.createSession({
    id: sessionId,
    organizationId: defaultOrg.id,
    chiefBotId: chiefBot.id,
    chiefName: chiefBot.name,
    memberBotId: memberBot.id,
    memberName: memberBot.name,
    title: '成员会话持久化探针',
    instructions: 'PERS-20261128-SESSION',
    conversationId: sessionConversationId(sessionId)
  })
  repo.upsertSessionMessage(session.id, {
    id: 'user-session-1',
    role: 'user',
    text: 'PERS-20261128-SESSION',
    status: 'complete',
    createdAt: '2026-11-28T04:02:00.000Z'
  })
  repo.upsertSessionMessage(session.id, {
    id: 'assistant-session-streaming',
    role: 'assistant',
    text: 'should-not-persist',
    status: 'streaming',
    createdAt: '2026-11-28T04:02:01.000Z'
  })
  const sessionMessagesBefore = repo.listSessionMessages(session.id)
  record(
    'session-messages-skip-streaming',
    sessionMessagesBefore.length === 1 &&
      sessionMessagesBefore[0]?.text === 'PERS-20261128-SESSION',
    `sessionCount=${sessionMessagesBefore.length}`
  )
  record(
    'session-links-to-conversation',
    repo.getSessionByConversation(sessionConversationId(sessionId))?.id === session.id,
    `conversationId=${session.conversationId}`
  )

  // 关闭会话即归档：写归档索引，同时把会话置为 closed。
  const archiveDir = join(workDir, 'archives')
  await mkdir(archiveDir, { recursive: true })
  const archivePath = join(archiveDir, `${session.id}.md`)
  await writeFile(archivePath, '# 探针归档\n\n正文仍在。\n', 'utf8')
  const archive = repo.createArchive({
    sessionId: session.id,
    organizationId: defaultOrg.id,
    title: '探针归档',
    summary: '正文仍在。',
    filePath: archivePath,
    archivedByUserId: true,
    archivedByBotId: null
  })
  repo.updateSession(session.id, { rounds: 1 })
  const closedBefore = repo.getSession(session.id)
  record(
    'create-archive-closes-session',
    closedBefore?.status === 'closed' &&
      closedBefore.archiveId === archive.id &&
      closedBefore.closedAt !== null,
    `status=${closedBefore?.status} archiveId=${closedBefore?.archiveId ?? 'none'}`
  )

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

  const sessionAfter = repo2.getSession(session.id)
  const sessionMessages = repo2.listSessionMessages(session.id)
  const archiveAfter = repo2.getArchive(archive.id)
  record(
    'session-status-and-archive-intact',
    sessionAfter?.status === 'closed' &&
      sessionAfter.archiveId === archive.id &&
      sessionAfter.rounds === 1 &&
      sessionMessages[0]?.text === 'PERS-20261128-SESSION' &&
      Boolean(archiveAfter),
    `status=${sessionAfter?.status} rounds=${sessionAfter?.rounds} messages=${sessionMessages.length} archive=${archiveAfter?.id ?? 'missing'}`
  )
  record(
    'archives-list-by-session',
    repo2.listArchives().some((item) => item.sessionId === session.id),
    `archives=${repo2.listArchives().length}`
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

  // 老库升级：造一个仍带旧任务表的 v12 库，重新打开后旧表应被清掉。
  const legacyPath = join(workDir, 'legacy.db')
  const legacyRepo = createOrganizationRepository(legacyPath)
  await legacyRepo.open()
  await legacyRepo.close()
  const legacyDb = new DatabaseSync(legacyPath)
  legacyDb.exec('CREATE TABLE IF NOT EXISTS tasks (id TEXT PRIMARY KEY, title TEXT NOT NULL);')
  legacyDb.exec('CREATE TABLE IF NOT EXISTS task_messages (id TEXT PRIMARY KEY, task_id TEXT NOT NULL);')
  legacyDb.exec('CREATE TABLE IF NOT EXISTS task_events (id TEXT PRIMARY KEY, task_id TEXT NOT NULL);')
  legacyDb.exec('PRAGMA user_version = 12;')
  legacyDb.close()
  const upgraded = createOrganizationRepository(legacyPath)
  await upgraded.open()
  const upgradedProbe = new DatabaseSync(legacyPath, { readOnly: true })
  const upgradedTables = (
    upgradedProbe
      .prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")
      .all() as Array<{ name: string }>
  ).map((row) => row.name)
  const upgradedVersion = (
    upgradedProbe.prepare('PRAGMA user_version').get() as { user_version: number }
  ).user_version
  upgradedProbe.close()
  await upgraded.close()
  record(
    'upgrade-drops-legacy-task-tables',
    !upgradedTables.includes('tasks') &&
      !upgradedTables.includes('task_messages') &&
      !upgradedTables.includes('task_events') &&
      upgradedTables.includes('sessions') &&
      upgradedTables.includes('session_messages') &&
      upgradedTables.includes('archives'),
    `user_version=${upgradedVersion} tables=${upgradedTables.join(',')}`
  )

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
