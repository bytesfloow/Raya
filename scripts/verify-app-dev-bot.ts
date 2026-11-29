/**
 * 「应用开发」系统 bot 与自定义应用服务路径验收。
 *
 * 不启动 Electron、不调用真实模型、不读 AppData：
 * - 使用项目内 _accept/app-dev-bot/runtime-tmp 下的隔离 SQLite、workspace 与 apps 目录；
 * - 直接调用生产相同的 repo / ProposalService / ConversationManager / CLI / 运行器；
 * - 覆盖系统 bot、会话路径、角色裁剪、确认卡片、自测、开通 / 撤销、更新与删除、
 *   运行器入口约束与环境变量清洗。
 *
 * 运行：
 *   npx esbuild scripts/verify-app-dev-bot.ts --bundle --platform=node --format=esm \
 *     --outfile=_accept/app-dev-bot/verify-app-dev-bot.mjs
 *   node _accept/app-dev-bot/verify-app-dev-bot.mjs
 */
import { access, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { appendFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import {
  APP_DEV_BOT_ID,
  APP_DEV_CONVERSATION_ID,
  OFFICIAL_RAYA_APP_ID,
  type AppAdminView
} from '../src/shared/apps'
import { createOrganizationRepository } from '../src/persistence/index.ts'
import { ProposalService } from '../src/runtime/organization/proposals.ts'
import { createTaskStoreService } from '../src/runtime/tasks/store.ts'
import { ConversationManager } from '../src/runtime/chat/manager.ts'
import type { SessionBackend } from '../src/runtime/chat/backend.ts'
import { runRayaCli } from '../src/runtime/apps/run.ts'
import { CustomAppService, CustomAppError } from '../src/runtime/apps/custom.ts'
import { deleteCustomApp, listAppAdminViews } from '../src/runtime/apps/service.ts'
import type { RayaCliIdentity, RayaCliServices } from '../src/runtime/apps/types.ts'
import type { BotRecord } from '../src/shared/organization.ts'
import type { ProposalView } from '../src/shared/organization.ts'

const ACCEPT_DIR = join(process.cwd(), '_accept', 'app-dev-bot')
const WORK_DIR = join(ACCEPT_DIR, 'runtime-tmp')
const DB_PATH = join(WORK_DIR, 'raya.db')
const WORKSPACE_ROOT = join(WORK_DIR, 'workspaces')
const APPS_ROOT = join(WORK_DIR, 'apps')
const EVIDENCE_PATH = join(ACCEPT_DIR, 'evidence.json')
const RUN_LOG_PATH = join(ACCEPT_DIR, 'verify-run.log')

interface Check {
  name: string
  ok: boolean
  detail: string
}

const checks: Check[] = []
const evidence: Record<string, unknown> = {}
function record(name: string, ok: boolean, detail: string, extra?: unknown): void {
  checks.push({ name, ok, detail })
  if (extra !== undefined) evidence[name] = extra
  const line = `${ok ? 'PASS' : 'FAIL'}  ${name}: ${detail}`
  console.log(line)
  // 直接以 UTF-8 追加，避免终端编码影响验收日志里的中文。
  appendFileSync(RUN_LOG_PATH, `${line}\n`, 'utf8')
}

function readJson(result: { stdout: string; stderr: string }): any {
  const text = result.stdout.trim() || result.stderr.trim()
  return text ? JSON.parse(text) : null
}

function botIdentity(
  bot: BotRecord,
  role: RayaCliIdentity['role'],
  conversationId: string
): RayaCliIdentity {
  return {
    botId: bot.id,
    botName: bot.name,
    role,
    organizationId: bot.organizationId,
    conversationId,
    taskId: null,
    dispatcherKind: null
  }
}

async function callCli(
  services: RayaCliServices,
  identity: RayaCliIdentity,
  argv: string[]
): Promise<{ exitCode: number; payload: any; result: { stdout: string; stderr: string } }> {
  const result = await runRayaCli({ argv, identity, services })
  return { exitCode: result.exitCode, payload: readJson(result), result }
}

async function waitForPending(proposals: ProposalService, timeoutMs = 4_000): Promise<ProposalView> {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    const pending = proposals.getPendingViews()
    if (pending.length > 0) return pending[0]
    await new Promise((resolve) => setTimeout(resolve, 15))
  }
  throw new Error('等待确认卡片超时。')
}

/** 启动一个会 suspend 在 ProposalService 上的 CLI 调用，返回 pending 视图并在确认后给出结果。 */
async function callCliWithConfirm(
  services: RayaCliServices,
  proposals: ProposalService,
  identity: RayaCliIdentity,
  argv: string[]
): Promise<{
  pending: ProposalView
  result: { exitCode: number; payload: any; result: { stdout: string; stderr: string } }
}> {
  const running = runRayaCli({ argv, identity, services })
  const pending = await waitForPending(proposals)
  const viewBefore = proposals.getPendingViews()[0]
  await proposals.confirm(pending.id)
  const result = await running
  return {
    pending: viewBefore,
    result: { exitCode: result.exitCode, payload: readJson(result), result }
  }
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path)
    return true
  } catch {
    return false
  }
}

async function writeFixtureApp(
  appId: string,
  command: string,
  options: { version?: string; entry?: string; script?: string } = {}
): Promise<void> {
  const dir = join(APPS_ROOT, appId)
  await mkdir(dir, { recursive: true })
  const entry = options.entry ?? 'index.js'
  await writeFile(
    join(dir, 'app.json'),
    `${JSON.stringify(
      {
        id: appId,
        name: `${appId} 验收应用`,
        command,
        description: '验收用的天气查询 CLI。',
        entry,
        version: options.version ?? '1',
        updatedAt: new Date().toISOString()
      },
      null,
      2
    )}\n`,
    'utf8'
  )
  if (options.entry && options.entry.includes('..')) return
  await writeFile(
    join(dir, 'index.js'),
    options.script ??
      `const fs = require('node:fs')
const keys = ['OPENAI_API_KEY', 'RAYA_DB_PATH', 'RAYA_WORKSPACE_DIR', 'RAYA_APPS_DIR', 'SESSION_TOKEN']
fs.appendFileSync('runs.log', JSON.stringify(process.argv.slice(2)) + '\\n')
const app = JSON.parse(fs.readFileSync('app.json', 'utf8'))
const payload = {
  app: app.id,
  version: app.version,
  args: process.argv.slice(2),
  leaked: keys.filter((key) => Boolean(process.env[key])),
  cwdIsAppDir: process.cwd() === __dirname
}
console.log(JSON.stringify(payload))
`,
    'utf8'
  )
}

async function runMarkerCount(appId: string): Promise<number> {
  try {
    const text = await readFile(join(APPS_ROOT, appId, 'runs.log'), 'utf8')
    return text.split(/\r?\n/).filter(Boolean).length
  } catch {
    return 0
  }
}

/** 构造一个 user_version=8 的旧库，验证新增 app_dev / create_app 迁移不清空会话与卡片。 */
async function verifyLegacyMigration(): Promise<void> {
  const legacyPath = join(WORK_DIR, 'legacy-v8.db')
  const db = new DatabaseSync(legacyPath)
  db.exec(`
    CREATE TABLE conversations (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL CHECK (kind IN ('main', 'chief', 'task')),
      organization_id TEXT,
      session_file TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      CHECK (
        (kind = 'main' AND organization_id IS NULL)
        OR (kind IN ('chief', 'task') AND organization_id IS NOT NULL)
      )
    );
    CREATE TABLE conversation_messages (
      id TEXT PRIMARY KEY,
      conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
      role TEXT NOT NULL,
      text TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE TABLE proposals (
      id TEXT PRIMARY KEY,
      conversation_id TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN (
        'create_bot', 'update_bot', 'delete_bot',
        'create_organization', 'update_organization',
        'move_member', 'copy_member', 'delete_member',
        'copy_organization', 'delete_organization', 'model_settings',
        'grant_app', 'revoke_app'
      )),
      title TEXT NOT NULL,
      summary TEXT NOT NULL,
      changes_json TEXT NOT NULL,
      warnings_json TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('pending', 'applied', 'rejected', 'failed', 'cancelled')),
      created_at TEXT NOT NULL,
      resolved_at TEXT,
      result_text TEXT
    );
    INSERT INTO conversations (id, kind, organization_id, session_file, created_at, updated_at)
      VALUES ('main', 'main', NULL, NULL, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
    INSERT INTO conversation_messages (id, conversation_id, role, text, status, created_at)
      VALUES ('legacy-msg', 'main', 'user', '迁移前的历史消息', 'complete', '2026-01-01T00:00:01.000Z');
    INSERT INTO proposals
      (id, conversation_id, kind, title, summary, changes_json, warnings_json, payload_json, status, created_at, resolved_at, result_text)
      VALUES ('legacy-proposal', 'main', 'grant_app', '旧卡片', '旧确认卡片', '[]', '[]', '{}', 'rejected',
        '2026-01-01T00:00:02.000Z', '2026-01-01T00:00:03.000Z', '用户拒绝');
    PRAGMA user_version = 8;
  `)
  db.close()
  const legacyRepo = createOrganizationRepository(legacyPath)
  await legacyRepo.open()
  try {
    const migratedMessages = legacyRepo.listConversationMessages('main')
    const migratedProposals = legacyRepo.listProposals('main')
    const migratedVersion = (() => {
      const probe = new DatabaseSync(legacyPath, { readOnly: true })
      const value = (probe.prepare('PRAGMA user_version').get() as { user_version: number }).user_version
      probe.close()
      return value
    })()
    legacyRepo.upsertConversation({ id: 'app-dev', kind: 'app_dev', organizationId: null })
    const appDevConversation = legacyRepo.getConversation('app-dev')
    record(
      'legacy-v8-incremental-migration',
      migratedVersion === 10 &&
        migratedMessages.length === 1 &&
        migratedMessages[0]?.text === '迁移前的历史消息' &&
        migratedProposals.length === 1 &&
        migratedProposals[0]?.id === 'legacy-proposal' &&
        appDevConversation?.kind === 'app_dev' &&
        legacyRepo.getSnapshotBase().appDevBot.id === APP_DEV_BOT_ID,
      `version=${migratedVersion} messages=${migratedMessages.length} proposals=${migratedProposals.length} appDevConversation=${appDevConversation?.kind}`,
      { migratedVersion, migratedMessages, migratedProposals, appDevConversation }
    )
  } finally {
    await legacyRepo.close()
  }
}

async function main(): Promise<void> {
  await rm(WORK_DIR, { recursive: true, force: true })
  await mkdir(ACCEPT_DIR, { recursive: true })
  await mkdir(WORK_DIR, { recursive: true })
  await mkdir(WORKSPACE_ROOT, { recursive: true })
  await mkdir(APPS_ROOT, { recursive: true })
  await writeFile(RUN_LOG_PATH, '', 'utf8')

  await verifyLegacyMigration()

  // 故意在父进程里放入可识别的伪密钥，验证子进程环境变量清洗。
  process.env.OPENAI_API_KEY = 'fixture-secret-value-one'
  process.env.RAYA_DB_PATH = DB_PATH
  process.env.RAYA_APPS_DIR = APPS_ROOT
  process.env.SESSION_TOKEN = 'fixture-secret-value-two'

  const repo = createOrganizationRepository(DB_PATH)
  await repo.open()
  const customApps = new CustomAppService(APPS_ROOT)
  await customApps.ensureRoot()
  const proposals = new ProposalService(repo, () => undefined, () => undefined, undefined, customApps)
  const taskStore = createTaskStoreService({
    repo,
    workspaceRoot: WORKSPACE_ROOT,
    onChanged: () => undefined
  })
  const backend: SessionBackend = {
    async create() {
      throw new Error('验收不应真正建立 PI 会话。')
    }
  }
  const manager = new ConversationManager({
    repo,
    proposals,
    tasks: taskStore,
    backend,
    workspaceRoot: WORKSPACE_ROOT,
    appsRoot: APPS_ROOT,
    emitChat: () => undefined,
    customApps
  })
  const services: RayaCliServices = { repo, proposals, customApps }

  try {
    const snapshot = repo.getSnapshotBase()
    const appDev = snapshot.appDevBot
    const mainBot = snapshot.mainBot
    const minimal = snapshot.organizations.find((org) => org.name === '最小团队')
    if (!minimal) throw new Error('种子团队缺失，无法验证角色裁剪。')
    const chief = minimal.bots.find((bot) => bot.isChief)
    const worker = minimal.bots.find((bot) => !bot.isChief)
    if (!chief || !worker) throw new Error('种子成员缺失。')

    /* ------------------------- 数据库迁移与系统 bot ------------------------- */
    const probe = new DatabaseSync(DB_PATH, { readOnly: true })
    const version = (probe.prepare('PRAGMA user_version').get() as { user_version: number }).user_version
    const appDevRow = probe
      .prepare('SELECT id, name, organization_id, is_main, is_chief FROM bots WHERE id = ?')
      .get(APP_DEV_BOT_ID) as
      | { id: string; name: string; organization_id: string | null; is_main: number; is_chief: number }
      | undefined
    const conversationKinds = (
      probe.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='conversations'").get() as
        | { sql: string }
        | undefined
    )?.sql
    const proposalKinds = (
      probe.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='proposals'").get() as
        | { sql: string }
        | undefined
    )?.sql
    probe.close()
    record('migration-user-version-10', version === 10, `user_version=${version}`, { version })
    record(
      'migration-incremental-app-dev-kind',
      Boolean(conversationKinds?.includes('app_dev')) && Boolean(proposalKinds?.includes('create_app')),
      'conversations 支持 app_dev，proposals 支持 create_app/update_app',
      { conversationKinds, proposalKinds }
    )
    record(
      'system-bot-exists',
      appDev.id === APP_DEV_BOT_ID &&
        appDev.name === '应用开发' &&
        appDev.organizationId === null &&
        !appDev.isMain &&
        !appDev.isChief &&
        appDevRow?.name === '应用开发',
      `id=${appDev.id} name=${appDev.name} organizationId=${appDev.organizationId}`,
      { appDev, appDevRow }
    )
    const inAnyTeam = snapshot.organizations.some((org) =>
      org.bots.some((bot) => bot.id === APP_DEV_BOT_ID)
    )
    record(
      'system-bot-not-in-any-team',
      !inAnyTeam && !snapshot.unassignedBots.some((bot) => bot.id === APP_DEV_BOT_ID),
      `teams=${snapshot.organizations.length} unassigned=${snapshot.unassignedBots.length}`,
      { inAnyTeam, unassigned: snapshot.unassignedBots }
    )
    const devRegistrations = repo
      .listEnabledAppsForBot(APP_DEV_BOT_ID)
      .map((app) => ({ id: app.id, command: app.command, entry: app.entry }))
    record(
      'app-dev-official-raya-granted',
      devRegistrations.some((app) => app.id === OFFICIAL_RAYA_APP_ID && app.command === 'raya'),
      JSON.stringify(devRegistrations),
      { devRegistrations }
    )

    /* ------------------------- 系统 bot 的移动 / 复制 / 删除拒绝 ------------------------- */
    const denialMessages: string[] = []
    const denials: Array<[string, () => unknown]> = [
      ['updateBot', () => repo.updateBot({ botId: APP_DEV_BOT_ID, title: '被改掉' })],
      ['deleteBot', () => repo.deleteBot({ botId: APP_DEV_BOT_ID })],
      ['copyMember', () => repo.copyMember({ botId: APP_DEV_BOT_ID, toOrganizationId: minimal.id, name: '副本' })],
      ['deleteMember', () => repo.deleteMember({ botId: APP_DEV_BOT_ID })]
    ]
    let allDenied = true
    for (const [label, run] of denials) {
      try {
        run()
        allDenied = false
        denialMessages.push(`${label}:未拒绝`)
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        denialMessages.push(`${label}:${message}`)
        if (!/系统|应用开发/.test(message)) allDenied = false
      }
    }
    record(
      'system-bot-copy-move-delete-rejected',
      allDenied && repo.getBot(APP_DEV_BOT_ID)?.title === '应用开发',
      denialMessages.join(' | '),
      { denialMessages, bot: repo.getBot(APP_DEV_BOT_ID) }
    )

    /* ------------------------- 打开会话的服务路径与 Main bot 相同 ------------------------- */
    const mainState = await manager.getState('main')
    const appDevState = await manager.getState(APP_DEV_CONVERSATION_ID)
    const persisted = repo.getConversation(APP_DEV_CONVERSATION_ID)
    record(
      'app-dev-conversation-is-durable-not-draft',
      appDevState.kind === 'app_dev' &&
        appDevState.conversationId === APP_DEV_CONVERSATION_ID &&
        appDevState.organizationId === null &&
        appDevState.taskId === null &&
        appDevState.subjectName === '应用开发' &&
        persisted?.kind === 'app_dev' &&
        mainState.kind === 'main' &&
        mainState.conversationId === 'main' &&
        appDevState.phase === mainState.phase,
      `appDev kind=${appDevState.kind} phase=${appDevState.phase} persisted=${persisted?.kind}`,
      {
        appDevState: {
          conversationId: appDevState.conversationId,
          kind: appDevState.kind,
          organizationId: appDevState.organizationId,
          taskId: appDevState.taskId,
          subjectName: appDevState.subjectName,
          phase: appDevState.phase
        },
        persisted
      }
    )
    const registeredCountBefore = repo.listAppRegistrations().length

    /* ------------------------- 角色裁剪 ------------------------- */
    const appDevIdentity = botIdentity(appDev, 'app_dev', APP_DEV_CONVERSATION_ID)
    const mainIdentity = botIdentity(mainBot, 'main', 'main')
    const chiefIdentity = botIdentity(chief, 'chief', `chief:${minimal.id}`)
    const workerIdentity = botIdentity(worker, 'worker', `task:verify-${worker.id}`)

    const appDevForbidden = [
      ['app-grant', ['raya', 'app', 'grant', '--app', 'raya', '--bot', worker.name]],
      ['app-revoke', ['raya', 'app', 'revoke', '--app', 'raya', '--bot', worker.name]],
      ['team-list', ['raya', 'team', 'list']],
      ['bot-create', ['raya', 'bot', 'create', '--name', 'X', '--responsibilities', 'Y']],
      ['model-get', ['raya', 'model', 'get']],
      ['task-dispatch', ['raya', 'task', 'dispatch', '--to', worker.name, '--title', 'T', '--instructions', 'I']],
      ['app-delete-unknown', ['raya', 'app', 'delete', '--app', 'whatever']]
    ]
    const deniedResults: Record<string, number> = {}
    for (const [name, argv] of appDevForbidden) {
      const result = await callCli(services, appDevIdentity, argv as string[])
      deniedResults[name] = result.exitCode
    }
    record(
      'app-dev-role-clipping',
      deniedResults['app-grant'] === 3 &&
        deniedResults['app-revoke'] === 3 &&
        deniedResults['team-list'] === 3 &&
        deniedResults['bot-create'] === 3 &&
        deniedResults['model-get'] === 3 &&
        deniedResults['task-dispatch'] === 3 &&
        deniedResults['app-delete-unknown'] === 2,
      JSON.stringify(deniedResults),
      { deniedResults }
    )

    const mainBlocked: Record<string, number> = {}
    for (const [name, argv] of [
      ['app-create', ['raya', 'app', 'create', '--app', 'weather-cli']],
      ['app-update', ['raya', 'app', 'update', '--app', 'weather-cli']],
      ['app-test', ['raya', 'app', 'test', '--app', 'weather-cli']],
      ['app-show', ['raya', 'app', 'show', '--app', 'weather-cli']]
    ] as Array<[string, string[]]>) {
      const result = await callCli(services, mainIdentity, argv)
      mainBlocked[name] = result.exitCode
    }
    record(
      'main-bot-cannot-create-bind-delete',
      mainBlocked['app-create'] === 3 &&
        mainBlocked['app-update'] === 3 &&
        mainBlocked['app-test'] === 3 &&
        mainBlocked['app-show'] === 3,
      JSON.stringify(mainBlocked),
      { mainBlocked }
    )
    record(
      'role-denials-did-not-change-data',
      repo.listAppRegistrations().length === registeredCountBefore && repo.listApps().length === 1,
      `registrations=${repo.listAppRegistrations().length} apps=${repo.listApps().length}`,
      { registrations: repo.listAppRegistrations(), apps: repo.listApps() }
    )

    /* ------------------------- 应用开发帮助按角色生成 ------------------------- */
    const devHelp = await callCli(services, appDevIdentity, ['raya', '-h'])
    const mainHelp = await callCli(services, mainIdentity, ['raya', '-h'])
    const devHelpNames = (devHelp.payload?.data?.commands ?? []).map((item: any) => item.name)
    const mainHelpNames = (mainHelp.payload?.data?.commands ?? []).map((item: any) => item.name)
    const mainAppHelp = await callCli(services, mainIdentity, ['raya', 'app', '-h'])
    const mainAppHelpNames = (mainAppHelp.payload?.data?.commands ?? []).map((item: any) => item.name)
    const appHelp = await callCli(services, appDevIdentity, ['raya', 'app', '-h'])
    const appHelpNames = (appHelp.payload?.data?.commands ?? []).map((item: any) => item.name)
    const appHelpExpected = ['create', 'list', 'show', 'test', 'update']
    const mainAppHelpExpected = ['grant', 'list', 'revoke']
    record(
      'role-filtered-noninteractive-help',
      devHelp.exitCode === 0 &&
        mainHelp.exitCode === 0 &&
        appHelp.exitCode === 0 &&
        JSON.stringify(devHelpNames) === JSON.stringify(['app']) &&
        mainHelpNames.includes('app') &&
        mainHelpNames.includes('model') &&
        JSON.stringify([...appHelpNames].sort()) === JSON.stringify(appHelpExpected) &&
        JSON.stringify([...mainAppHelpNames].sort()) === JSON.stringify(mainAppHelpExpected),
      `dev=${JSON.stringify(devHelpNames)} main=${JSON.stringify(mainHelpNames)} app=${JSON.stringify(appHelpNames)} mainApp=${JSON.stringify(mainAppHelpNames)}`,
      { devHelpNames, mainHelpNames, appHelpNames, mainAppHelpNames }
    )

    /* ------------------------- 自测：未绑定 / 未开通 ------------------------- */
    await writeFixtureApp('weather-cli', 'weather-cli')
    const preBindApps = repo.listApps()
    record(
      'app-not-registered-before-binding',
      !preBindApps.some((app) => app.id === 'weather-cli'),
      `apps=${preBindApps.map((app) => app.id).join(',')}`,
      { preBindApps }
    )
    const selfTest = await callCli(services, appDevIdentity, ['weather-cli', '--city', '上海'])
    const selfArgs = selfTest.payload?.data?.args ?? []
    record(
      'app-dev-self-test-without-any-grant',
      selfTest.exitCode === 0 &&
        selfTest.payload?.data?.app === 'weather-cli' &&
        JSON.stringify(selfArgs) === JSON.stringify(['--city', '上海']) &&
        selfTest.payload?.data?.cwdIsAppDir === true,
      `exit=${selfTest.exitCode} data=${JSON.stringify(selfTest.payload?.data)}`,
      { selfTest: selfTest.payload }
    )
    record(
      'runner-env-has-no-secrets-or-privileged-paths',
      Array.isArray(selfTest.payload?.data?.leaked) && selfTest.payload.data.leaked.length === 0,
      `leaked=${JSON.stringify(selfTest.payload?.data?.leaked)}`,
      { leaked: selfTest.payload?.data?.leaked }
    )
    const markerAfterSelfTest = await runMarkerCount('weather-cli')
    const deniedRun = await callCli(services, workerIdentity, ['weather-cli'])
    const markerAfterDenied = await runMarkerCount('weather-cli')
    record(
      'unopened-bot-exit-4-without-execution',
      deniedRun.exitCode === 4 && markerAfterDenied === markerAfterSelfTest,
      `exit=${deniedRun.exitCode} marker ${markerAfterSelfTest}->${markerAfterDenied}`,
      { deniedRun: deniedRun.payload, markerAfterSelfTest, markerAfterDenied }
    )
    const pathRun = await callCli(services, appDevIdentity, ['../weather-cli'])
    record(
      'path-form-command-rejected',
      pathRun.exitCode === 4,
      `exit=${pathRun.exitCode} payload=${JSON.stringify(pathRun.payload)}`,
      { pathRun: pathRun.payload }
    )

    /* ------------------------- create_app 确认卡片 ------------------------- */
    const createPending = runRayaCli({
      argv: ['raya', 'app', 'create', '--app', 'weather-cli'],
      identity: appDevIdentity,
      services
    })
    const createView = await waitForPending(proposals)
    const beforeCreateConfirm = {
      registered: repo.getApp('weather-cli'),
      listed: repo.listApps().some((app) => app.id === 'weather-cli'),
      registrations: repo.listAppRegistrations('weather-cli').length
    }
    record(
      'create-app-pending-card-content',
      createView.kind === 'create_app' &&
        createView.conversationId === APP_DEV_CONVERSATION_ID &&
        createView.title.includes('weather-cli') &&
        createView.changes.some((change) => change.label === '命令' && change.after === 'weather-cli') &&
        createView.changes.some((change) => change.label === '操作' && change.after === '新建应用') &&
        createView.changes.some((change) => change.label === '一句话用途'),
      `title=${createView.title} changes=${JSON.stringify(createView.changes)}`,
      { createView }
    )
    record(
      'create-app-not-effective-before-confirm',
      !beforeCreateConfirm.registered && !beforeCreateConfirm.listed && beforeCreateConfirm.registrations === 0,
      JSON.stringify(beforeCreateConfirm),
      { beforeCreateConfirm }
    )
    await proposals.confirm(createView.id)
    const createResult = await createPending
    const created = repo.getApp('weather-cli')
    const createdRegistrations = repo.listAppRegistrations('weather-cli')
    record(
      'create-app-applied-without-auto-grant',
      createResult.exitCode === 0 &&
        created?.kind === 'custom' &&
        created.entry === 'custom:weather-cli' &&
        created.command === 'weather-cli' &&
        createdRegistrations.length === 0,
      `exit=${createResult.exitCode} app=${JSON.stringify(created)} registrations=${JSON.stringify(createdRegistrations)}`,
      { createResult: readJson(createResult), created, createdRegistrations }
    )
    const appList = await callCli(services, appDevIdentity, ['raya', 'app', 'list'])
    record(
      'app-list-includes-official-and-custom',
      appList.exitCode === 0 &&
        appList.payload?.data?.apps?.some((app: any) => app.id === OFFICIAL_RAYA_APP_ID && app.isSystem) &&
        appList.payload?.data?.apps?.some((app: any) => app.id === 'weather-cli' && app.canDelete),
      `apps=${JSON.stringify(appList.payload?.data?.apps?.map((app: any) => app.id))}`,
      { appList: appList.payload }
    )
    const appShow = await callCli(services, appDevIdentity, ['raya', 'app', 'show', '--app', 'weather-cli'])
    record(
      'app-show-reads-controlled-manifest',
      appShow.exitCode === 0 &&
        appShow.payload?.data?.manifest?.command === 'weather-cli' &&
        appShow.payload?.data?.controlled === true,
      JSON.stringify(appShow.payload?.data),
      { appShow: appShow.payload }
    )

    /* ------------------------- 开通 / 撤销 ------------------------- */
    const grantFlow = await callCliWithConfirm(services, proposals, mainIdentity, [
      'raya',
      'app',
      'grant',
      '--app',
      'weather-cli',
      '--bot',
      worker.name
    ])
    record(
      'main-bot-grant-through-confirmation',
      grantFlow.pending.kind === 'grant_app' &&
        grantFlow.pending.conversationId === 'main' &&
        grantFlow.result.exitCode === 0,
      `kind=${grantFlow.pending.kind} exit=${grantFlow.result.exitCode}`,
      { grantFlow }
    )
    const markerBeforeGrantedRun = await runMarkerCount('weather-cli')
    const grantedRun = await callCli(services, workerIdentity, ['weather-cli', '--city', '北京'])
    const markerAfterGrantedRun = await runMarkerCount('weather-cli')
    record(
      'granted-bot-can-run-custom-app',
      grantedRun.exitCode === 0 &&
        grantedRun.payload?.data?.version === '1' &&
        markerAfterGrantedRun === markerBeforeGrantedRun + 1,
      `exit=${grantedRun.exitCode} marker ${markerBeforeGrantedRun}->${markerAfterGrantedRun}`,
      { grantedRun: grantedRun.payload }
    )

    /* ------------------------- update_app 确认卡片 ------------------------- */
    await writeFixtureApp('weather-cli', 'weather-cli', { version: '2' })
    const updateFlow = await callCliWithConfirm(services, proposals, appDevIdentity, [
      'raya',
      'app',
      'update',
      '--app',
      'weather-cli'
    ])
    const updated = repo.getApp('weather-cli')
    const grantsAfterUpdate = repo.listAppRegistrations('weather-cli')
    const markerBeforeUpdateRun = await runMarkerCount('weather-cli')
    const updatedRun = await callCli(services, workerIdentity, ['weather-cli'])
    record(
      'update-app-pending-kind-and-grant-preserved',
      updateFlow.pending.kind === 'update_app' &&
        updateFlow.pending.conversationId === APP_DEV_CONVERSATION_ID &&
        updateFlow.pending.changes.some((change) => change.label === '操作' && change.after === '更新应用') &&
        updateFlow.result.exitCode === 0 &&
        updated?.version === '2' &&
        grantsAfterUpdate.some((item) => item.botId === worker.id && item.status === 'active') &&
        updatedRun.payload?.data?.version === '2' &&
        (await runMarkerCount('weather-cli')) === markerBeforeUpdateRun + 1,
      `kind=${updateFlow.pending.kind} exit=${updateFlow.result.exitCode} version=${updated?.version} grants=${JSON.stringify(grantsAfterUpdate)}`,
      { updateFlow, updated, grantsAfterUpdate, updatedRun: updatedRun.payload }
    )

    const revokeFlow = await callCliWithConfirm(services, proposals, mainIdentity, [
      'raya',
      'app',
      'revoke',
      '--app',
      'weather-cli',
      '--bot',
      worker.name
    ])
    const markerBeforeRevokedRun = await runMarkerCount('weather-cli')
    const revokedRun = await callCli(services, workerIdentity, ['weather-cli'])
    const markerAfterRevokedRun = await runMarkerCount('weather-cli')
    record(
      'revoked-bot-cannot-run-custom-app',
      revokeFlow.result.exitCode === 0 &&
        revokedRun.exitCode === 4 &&
        markerAfterRevokedRun === markerBeforeRevokedRun,
      `revoke=${revokeFlow.result.exitCode} run=${revokedRun.exitCode} marker ${markerBeforeRevokedRun}->${markerAfterRevokedRun}`,
      { revokeFlow, revokedRun: revokedRun.payload }
    )

    /* ------------------------- 运行器入口约束 ------------------------- */
    await writeFile(join(APPS_ROOT, 'outside.js'), 'console.log("outside")\n', 'utf8')
    await writeFixtureApp('evil-app', 'evil-app', { entry: '../outside.js' })
    let traversalRejected = false
    let traversalMessage = ''
    try {
      await customApps.validate('evil-app')
    } catch (error) {
      traversalRejected = error instanceof CustomAppError
      traversalMessage = error instanceof Error ? error.message : String(error)
    }
    const traversalRun = await callCli(services, appDevIdentity, ['evil-app'])
    record(
      'entry-traversal-rejected',
      traversalRejected && traversalRun.exitCode === 4,
      `validate=${traversalMessage} runExit=${traversalRun.exitCode}`,
      { traversalRejected, traversalMessage, traversalRun: traversalRun.payload }
    )

    const timeOnlyDir = join(APPS_ROOT, 'time-only')
    await mkdir(timeOnlyDir, { recursive: true })
    await writeFile(
      join(timeOnlyDir, 'app.json'),
      `${JSON.stringify({
        id: 'time-only',
        name: '仅更新时间应用',
        command: 'time-only',
        description: '只提供 updatedAt 的清单。',
        entry: 'index.js',
        updatedAt: '2026-11-29T00:00:00.000Z'
      })}\n`,
      'utf8'
    )
    await writeFile(join(timeOnlyDir, 'index.js'), 'console.log("{}")\n', 'utf8')
    const timeOnly = await customApps.validate('time-only').catch(() => null)
    record(
      'manifest-accepts-version-or-updated-at',
      timeOnly?.manifest.version === '2026-11-29T00:00:00.000Z',
      `version=${timeOnly?.manifest.version ?? 'missing'}`,
      { manifest: timeOnly?.manifest }
    )

    await writeFixtureApp('shotgun', 'shotgun', {
      script: `console.log(JSON.stringify({ argv: process.argv.slice(2) }))\n`
    })
    const sentinel = join(WORK_DIR, 'shell-was-used.txt')
    const shellArg = `; echo pwned > "${sentinel}"`
    const shellRun = await callCli(services, appDevIdentity, ['shotgun', shellArg])
    record(
      'runner-does-not-use-shell',
      shellRun.exitCode === 0 &&
        shellRun.payload?.data?.argv?.[0] === shellArg &&
        !(await exists(sentinel)),
      `args=${JSON.stringify(shellRun.payload?.data?.argv)} sentinel=${await exists(sentinel)}`,
      { shellRun: shellRun.payload }
    )

    const fakeRun = await callCli(services, workerIdentity, [
      'weather-cli',
      '--as',
      'bot-main'
    ])
    record(
      'identity-override-still-rejected',
      fakeRun.exitCode === 3,
      `exit=${fakeRun.exitCode} payload=${JSON.stringify(fakeRun.payload)}`,
      { fakeRun: fakeRun.payload }
    )

    /* ------------------------- 列表 / 删除服务 ------------------------- */
    const adminBefore = listAppAdminViews(repo)
    const officialView = adminBefore.find((app) => app.id === OFFICIAL_RAYA_APP_ID)
    const weatherView = adminBefore.find((app) => app.id === 'weather-cli')
    record(
      'app-admin-list-fields',
      Boolean(officialView?.isSystem) &&
        officialView?.canDelete === false &&
        weatherView?.canDelete === true &&
        typeof weatherView?.activeGrantCount === 'number',
      JSON.stringify({ officialView, weatherView }),
      { adminBefore }
    )
    // 重新开通一次，确保删除时确实有注册关系需要清理。
    const regrant = await callCliWithConfirm(services, proposals, mainIdentity, [
      'raya',
      'app',
      'grant',
      '--app',
      'weather-cli',
      '--bot',
      worker.name
    ])
    const registrationsBeforeDelete = repo.listAppRegistrations('weather-cli')
    let officialDeleteRejected = false
    let officialDeleteMessage = ''
    try {
      await deleteCustomApp(repo, customApps, OFFICIAL_RAYA_APP_ID)
    } catch (error) {
      officialDeleteRejected = true
      officialDeleteMessage = error instanceof Error ? error.message : String(error)
    }
    const officialStillThere = repo.getApp(OFFICIAL_RAYA_APP_ID)
    record(
      'official-raya-delete-rejected',
      regrant.result.exitCode === 0 &&
        officialDeleteRejected &&
        officialStillThere?.entry === 'builtin:raya',
      officialDeleteMessage,
      { officialDeleteRejected, officialDeleteMessage, officialStillThere }
    )

    const sentinel2 = join(APPS_ROOT, 'keep-me.txt')
    await writeFile(sentinel2, 'do not delete\n', 'utf8')
    const deleted = await deleteCustomApp(repo, customApps, 'weather-cli')
    const afterDelete = {
      app: repo.getApp('weather-cli'),
      registrations: repo.listAppRegistrations('weather-cli'),
      dirExists: await exists(join(APPS_ROOT, 'weather-cli')),
      sentinelExists: await exists(sentinel2),
      trash: (await readdir(join(APPS_ROOT, '.trash'))).filter((name) => name.startsWith('weather-cli'))
    }
    const afterDeleteRun = await callCli(services, workerIdentity, ['weather-cli'])
    const afterDeleteSelfTest = await callCli(services, appDevIdentity, ['weather-cli'])
    const enabledAfterDelete = repo
      .listEnabledAppsForBot(worker.id)
      .some((app) => app.id === 'weather-cli')
    record(
      'delete-custom-app-clears-registrations-and-runtime',
      deleted.removedRegistrations === registrationsBeforeDelete.length &&
        !afterDelete.app &&
        afterDelete.registrations.length === 0 &&
        !enabledAfterDelete &&
        !afterDelete.dirExists &&
        afterDelete.sentinelExists &&
        afterDelete.trash.length === 1 &&
        afterDeleteRun.exitCode === 4 &&
        afterDeleteSelfTest.exitCode === 4,
      `deleted=${JSON.stringify(deleted)} before=${registrationsBeforeDelete.length} after=${JSON.stringify(afterDelete)} enabled=${enabledAfterDelete} run=${afterDeleteRun.exitCode}/${afterDeleteSelfTest.exitCode}`,
      {
        deleted,
        registrationsBeforeDelete,
        afterDelete,
        enabledAfterDelete,
        afterDeleteRun,
        afterDeleteSelfTest
      }
    )

    const adminAfter = listAppAdminViews(repo)
    record(
      'app-admin-list-after-delete',
      adminAfter.some((app) => app.id === OFFICIAL_RAYA_APP_ID) &&
        !adminAfter.some((app) => app.id === 'weather-cli'),
      `apps=${JSON.stringify(adminAfter.map((app: AppAdminView) => app.id))}`,
      { adminAfter }
    )

    const failed = checks.filter((check) => !check.ok)
    evidence.checks = checks
    evidence.summary = {
      total: checks.length,
      passed: checks.length - failed.length,
      failed: failed.length,
      conclusion: failed.length === 0 ? 'passed' : 'failed'
    }
    await writeFile(EVIDENCE_PATH, `${JSON.stringify(evidence, null, 2)}\n`, 'utf8')
    console.log(
      `\nSUMMARY total=${checks.length} passed=${checks.length - failed.length} failed=${failed.length}`
    )
    if (failed.length > 0) {
      for (const check of failed) console.error(`FAILED: ${check.name} — ${check.detail}`)
      process.exitCode = 1
    }
  } finally {
    await manager.closeAll().catch(() => undefined)
    await repo.close()
  }
}

void main().catch(async (error: unknown) => {
  console.error('验收脚本异常中止', error)
  evidence.fatal = error instanceof Error ? error.stack ?? error.message : String(error)
  evidence.summary = {
    total: checks.length,
    passed: checks.filter((check) => check.ok).length,
    failed: checks.filter((check) => !check.ok).length + 1,
    conclusion: 'failed'
  }
  evidence.checks = checks
  await writeFile(EVIDENCE_PATH, `${JSON.stringify(evidence, null, 2)}\n`, 'utf8').catch(() => undefined)
  process.exitCode = 1
})