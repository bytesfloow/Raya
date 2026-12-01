/**
 * 四个角色的常驻工具验收：装配、隔离、应用注册表读取与提案路径。
 *
 * 不启动 Electron、不调用真实模型、不读 AppData：
 * - 使用项目内 tmp/verify-agent-tools/runtime-tmp 下的隔离 SQLite、workspace 与 apps 目录；
 * - 工具从生产同一入口 createToolsForRole 取，会话工具的接线从 ConversationManager 取；
 * - 写操作全部落在 ProposalService 的确认卡片上，确认 / 拒绝由本脚本模拟。
 *
 * 运行：
 *   npx esbuild scripts/verify-agent-tools.ts --bundle --platform=node --format=esm \
 *     --outfile=tmp/verify-agent-tools/verify-agent-tools.mjs
 *   node tmp/verify-agent-tools/verify-agent-tools.mjs
 */
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { chiefConversationId } from '../src/shared/chat.ts'
import { APP_DEV_CONVERSATION_ID, OFFICIAL_RAYA_APP_ID } from '../src/shared/apps.ts'
import { createOrganizationRepository } from '../src/persistence/index.ts'
import { ProposalService } from '../src/runtime/organization/proposals.ts'
import { createTaskStoreService } from '../src/runtime/tasks/store.ts'
import { ConversationManager } from '../src/runtime/chat/manager.ts'
import { AppCatalogService } from '../src/runtime/apps/catalog.ts'
import { CustomAppService } from '../src/runtime/apps/custom.ts'
import { createToolsForRole } from '../src/runtime/computer/toolset.ts'
import { buildMainBotSystemPrompt } from '../src/runtime/main-bot/prompt.ts'
import { buildAppDevSystemPrompt } from '../src/runtime/app-dev/prompt.ts'
import { buildChiefSystemPrompt } from '../src/runtime/chat/prompts.ts'
import type { AgentIdentity, AgentServices } from '../src/runtime/agent-tools/support.ts'
import type { SessionBackend } from '../src/runtime/chat/backend.ts'
import type { ToolResult } from '../src/runtime/agent-tools/result.ts'
import type { BotRecord } from '../src/shared/organization.ts'
import type { ProposalView } from '../src/shared/organization.ts'

const OUTPUT_DIR = join(process.cwd(), 'tmp', 'verify-agent-tools')
const WORK_DIR = join(OUTPUT_DIR, 'runtime-tmp')
const DB_PATH = join(WORK_DIR, 'raya.db')
const WORKSPACE_ROOT = join(WORK_DIR, 'workspaces')
const APPS_ROOT = join(WORK_DIR, 'apps')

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
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}: ${detail}`)
}

interface Tool {
  name: string
  execute: (
    toolCallId: string,
    params: Record<string, unknown>,
    signal?: AbortSignal
  ) => Promise<ToolResult>
}

const COMPUTER_NAMES = ['read_file', 'write_file', 'edit_file', 'find_files', 'read_image']
const ORGANIZATION_NAMES = ['read_organization', 'manage_bot', 'manage_team', 'manage_member']
const CHIEF_TASK_NAMES = [
  'dispatch_task',
  'read_tasks',
  'archive_task',
  'read_archives',
  'read_task_workspace'
]
const WORKER_TASK_NAMES = ['report_task', 'read_tasks']
const APP_ADMIN_NAMES = ['read_apps', 'manage_app', 'manage_app_access', 'test_app']
const MODEL_ADMIN_NAMES = ['read_models', 'manage_model']

/** 系统首席只派发与收口：不再挂应用 / 模型 / 组织工具。 */
const CHIEF_NAMES = [...COMPUTER_NAMES, ...CHIEF_TASK_NAMES]
const APP_DEV_NAMES = [...COMPUTER_NAMES, 'read_apps', 'manage_app', 'test_app']
const WORKER_NAMES = [...COMPUTER_NAMES, ...WORKER_TASK_NAMES]
const PROVIDER_ADMIN_NAMES = [...COMPUTER_NAMES, ...MODEL_ADMIN_NAMES, ...WORKER_TASK_NAMES]
const TOOL_ADMIN_NAMES = [...COMPUTER_NAMES, ...APP_ADMIN_NAMES, ...WORKER_TASK_NAMES]
const ORG_ADMIN_NAMES = [...COMPUTER_NAMES, ...ORGANIZATION_NAMES, ...WORKER_TASK_NAMES]

function botIdentity(
  bot: BotRecord,
  role: AgentIdentity['role'],
  conversationId: string,
  task?: { taskId: string; dispatcherKind: 'user' | 'bot' } | null
): AgentIdentity {
  return {
    botId: bot.id,
    botName: bot.name,
    role,
    organizationId: bot.organizationId,
    conversationId,
    taskId: task?.taskId ?? null,
    dispatcherKind: task?.dispatcherKind ?? null
  }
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

async function waitFor(
  predicate: () => boolean,
  label: string,
  timeoutMs = 4_000
): Promise<void> {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    if (predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error(`等待超时：${label}`)
}

/** 可控会话后端：send 挂起，直到用例显式收尾，用来制造「正在生成」的会话。 */
function createControllableBackend(): {
  backend: SessionBackend
  settleNext: (text: string) => Promise<void>
} {
  const pending: Array<(text: string | undefined) => void> = []
  let created = 0
  const backend: SessionBackend = {
    async create() {
      created += 1
      return {
        id: `fake-session-${created}`,
        modelLabel: 'fake/none',
        sessionFile: null,
        send(): Promise<string | undefined> {
          return new Promise<string | undefined>((resolve) => pending.push(resolve))
        },
        async cancel(): Promise<void> {},
        async close(): Promise<void> {}
      }
    }
  }
  return {
    backend,
    async settleNext(text: string): Promise<void> {
      await waitFor(() => pending.length > 0, '等待会话开始生成')
      const resolve = pending.shift()
      resolve?.(text)
      // 让 finishRun / drainInternalQueue / 推迟重建的补做都跑完。
      await new Promise((resolveTick) => setTimeout(resolveTick, 40))
    }
  }
}

async function writeFixtureApp(appId: string, version = '1'): Promise<void> {
  const dir = join(APPS_ROOT, appId)
  await mkdir(dir, { recursive: true })
  await writeFile(
    join(dir, 'app.json'),
    `${JSON.stringify(
      {
        id: appId,
        name: `${appId} 工具验收`,
        command: appId,
        description: '工具验收用的受控应用。',
        entry: 'index.js',
        version
      },
      null,
      2
    )}\n`,
    'utf8'
  )
  await writeFile(join(dir, 'index.js'), 'console.log(JSON.stringify({ ok: true }))\n', 'utf8')
}

/** 带声明参数的应用：用来验证参数类型错也被收口成结构化结果。 */
async function writeParameterizedFixtureApp(appId: string): Promise<void> {
  const dir = join(APPS_ROOT, appId)
  await mkdir(dir, { recursive: true })
  await writeFile(
    join(dir, 'app.json'),
    `${JSON.stringify(
      {
        id: appId,
        name: `${appId} 参数验收`,
        command: appId,
        description: '工具验收用的带参数受控应用。',
        entry: 'index.js',
        version: '1',
        parameters: {
          properties: { city: { type: 'string', description: '城市名。' } },
          required: ['city']
        }
      },
      null,
      2
    )}\n`,
    'utf8'
  )
  await writeFile(join(dir, 'index.js'), 'console.log(JSON.stringify({ ok: true }))\n', 'utf8')
}

async function main(): Promise<void> {
  // 会话重建的 defer / 放弃证据需要收到 console.warn 里。
  const rebuildLogs: string[] = []
  const originalWarn = console.warn.bind(console)
  console.warn = (...args: unknown[]) => {
    rebuildLogs.push(args.map((value) => String(value)).join(' '))
    originalWarn(...args)
  }

  await rm(WORK_DIR, { recursive: true, force: true })
  await mkdir(OUTPUT_DIR, { recursive: true })
  await mkdir(WORK_DIR, { recursive: true })
  await mkdir(WORKSPACE_ROOT, { recursive: true })
  await mkdir(APPS_ROOT, { recursive: true })

  const repo = createOrganizationRepository(DB_PATH)
  await repo.open()
  const customApps = new CustomAppService(APPS_ROOT)
  await customApps.ensureRoot()
  const { backend, settleNext } = createControllableBackend()
  let managerRef: ConversationManager | null = null
  // 与 index.ts 一致：提案生效后由 manager 决定哪些会话重建。
  const proposals = new ProposalService(
    repo,
    () => undefined,
    (payload, applied) => managerRef?.handleProposalApplied(payload, applied),
    undefined,
    customApps
  )
  const taskStore = createTaskStoreService({
    repo,
    workspaceRoot: WORKSPACE_ROOT,
    onChanged: () => undefined
  })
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
  managerRef = manager
  const services: AgentServices = { repo, proposals, tasks: manager, customApps }

  try {
    const snapshot = repo.getSnapshotBase()
    const minimal = snapshot.organizations.find((organization) => organization.name === '最小团队')
    if (!minimal) throw new Error('种子团队缺失。')
    const systemTeam = snapshot.organizations.find((organization) => organization.isSystem)
    if (!systemTeam) throw new Error('系统团队缺失。')
    const mainBot = snapshot.mainBot
    const appDevBot = snapshot.appDevBot
    const orgAdmin = systemTeam.bots.find((bot) => bot.systemRole === 'org_admin')
    if (!orgAdmin) throw new Error('系统管理员缺失。')
    const providerAdmin = systemTeam.bots.find((bot) => bot.systemRole === 'provider_admin')
    const toolAdmin = systemTeam.bots.find((bot) => bot.systemRole === 'tool_admin')
    if (!providerAdmin || !toolAdmin) throw new Error('供应商 / 工具管理员缺失。')
    const chief = minimal.bots.find((bot) => bot.isChief)
    const worker = minimal.bots.find((bot) => !bot.isChief && !bot.isMain)
    if (!chief || !worker) throw new Error('种子成员缺失。')

    /* ------------------------- 角色工具装配 ------------------------- */
    const identities = {
      chief: botIdentity(mainBot, 'chief', 'main'),
      org_admin: botIdentity(orgAdmin, 'org_admin', 'main'),
      provider_admin: botIdentity(providerAdmin, 'provider_admin', 'main'),
      tool_admin: botIdentity(toolAdmin, 'tool_admin', 'main'),
      app_dev: botIdentity(appDevBot, 'app_dev', APP_DEV_CONVERSATION_ID),
      worker: botIdentity(worker, 'worker', `task:verify-${worker.id}`, {
        taskId: `verify-${worker.id}`,
        dispatcherKind: 'user'
      })
    }
    const expected: Record<AgentIdentity['role'], string[]> = {
      chief: CHIEF_NAMES,
      org_admin: ORG_ADMIN_NAMES,
      app_dev: APP_DEV_NAMES,
      worker: WORKER_NAMES,
      provider_admin: PROVIDER_ADMIN_NAMES,
      tool_admin: TOOL_ADMIN_NAMES
    }
    const assembled: Record<string, string[]> = {}
    for (const role of [
      'chief',
      'org_admin',
      'worker',
      'app_dev',
      'provider_admin',
      'tool_admin'
    ] as const) {
      const identity = identities[role]
      const tools = (await createToolsForRole({
        role,
        workspaceDir: role === 'app_dev' ? APPS_ROOT : join(WORKSPACE_ROOT, role),
        access: 'readwrite',
        services,
        identity
      })) as Tool[]
      assembled[role] = tools.map((tool) => tool.name)
    }
    record(
      'role-tool-assembly-and-counts',
      Object.entries(assembled).every(
        ([role, names]) =>
          JSON.stringify(names) === JSON.stringify(expected[role as AgentIdentity['role']])
      ) &&
        assembled.chief.length === 10 &&
        assembled.org_admin.length === 11 &&
        assembled.app_dev.length === 8 &&
        assembled.worker.length === 7 &&
        assembled.provider_admin.length === 9 &&
        assembled.tool_admin.length === 11,
      Object.entries(assembled)
        .map(([role, names]) => `${role}=${names.length}`)
        .join(' '),
      { assembled, expected }
    )

    record(
      'role-tool-isolation',
      !assembled.chief.includes('manage_app') &&
        !assembled.chief.includes('test_app') &&
        !assembled.chief.includes('manage_app_access') &&
        !assembled.chief.includes('read_apps') &&
        !assembled.chief.includes('read_models') &&
        !assembled.chief.includes('manage_model') &&
        !assembled.chief.includes('manage_bot') &&
        !assembled.chief.includes('report_task') &&
        assembled.chief.includes('dispatch_task') &&
        !assembled.org_admin.includes('manage_app') &&
        !assembled.org_admin.includes('read_apps') &&
        !assembled.org_admin.includes('read_models') &&
        !assembled.org_admin.includes('manage_model') &&
        !assembled.org_admin.includes('dispatch_task') &&
        assembled.org_admin.includes('report_task') &&
        assembled.org_admin.includes('manage_bot') &&
        !assembled.app_dev.includes('manage_app_access') &&
        !assembled.app_dev.includes('read_organization') &&
        !assembled.app_dev.includes('read_models') &&
        !assembled.app_dev.includes('manage_model') &&
        !assembled.app_dev.includes('report_task') &&
        !assembled.app_dev.includes('dispatch_task') &&
        !assembled.worker.includes('dispatch_task') &&
        !assembled.worker.includes('archive_task') &&
        !assembled.worker.includes('read_archives') &&
        !assembled.worker.includes('read_task_workspace') &&
        !assembled.worker.includes('manage_app_access') &&
        assembled.worker.includes('report_task') &&
        assembled.provider_admin.includes('read_models') &&
        assembled.provider_admin.includes('manage_model') &&
        !assembled.provider_admin.includes('read_apps') &&
        !assembled.provider_admin.includes('manage_app_access') &&
        !assembled.provider_admin.includes('manage_bot') &&
        !assembled.provider_admin.includes('dispatch_task') &&
        assembled.provider_admin.includes('report_task') &&
        assembled.tool_admin.includes('read_apps') &&
        assembled.tool_admin.includes('manage_app') &&
        assembled.tool_admin.includes('manage_app_access') &&
        assembled.tool_admin.includes('test_app') &&
        !assembled.tool_admin.includes('manage_model') &&
        !assembled.tool_admin.includes('read_models') &&
        !assembled.tool_admin.includes('manage_bot') &&
        !assembled.tool_admin.includes('dispatch_task') &&
        assembled.tool_admin.includes('report_task'),
      'chief 只派发不收写操作；三位管理员各拿自己那域的工具且都能汇报；app_dev 无组织 / 模型 / 开通工具；worker 无派发与归档'
    )

    /* ------------------------- 运行时接线与提示词 ------------------------- */
    const sessionView = (service: any) => ({
      toolNames: service.toolNames as string[],
      customTools: (service.customTools as Array<{ name: string }>).map((tool) => tool.name),
      prompt: service.systemPrompt as string
    })
    const mainService = sessionView(await (manager as any).createService('main'))
    const appDevService = sessionView(
      await (manager as any).createService(APP_DEV_CONVERSATION_ID)
    )
    const chiefService = sessionView(
      await (manager as any).createService(chiefConversationId(minimal.id))
    )
    const userTask = await manager.startUserTask({
      organizationId: minimal.id,
      executorBotId: worker.id,
      title: '工具接线验收',
      instructions: ''
    })
    const taskService = sessionView((manager as any).services.get(userTask.task.conversationId))
    const adminTask = await manager.startUserTask({
      organizationId: systemTeam.id,
      executorBotId: orgAdmin.id,
      title: '系统管理员工具接线验收',
      instructions: ''
    })
    const adminTaskService = sessionView(
      (manager as any).services.get(adminTask.task.conversationId)
    )
    const wiring: Record<string, { toolNames: string[]; customTools: string[] }> = {
      main: mainService,
      app_dev: appDevService,
      chief: chiefService,
      task: taskService,
      admin_task: adminTaskService
    }
    const wiringExpected: Record<string, string[]> = {
      main: CHIEF_NAMES,
      app_dev: APP_DEV_NAMES,
      chief: CHIEF_NAMES,
      task: WORKER_NAMES,
      admin_task: ORG_ADMIN_NAMES
    }
    record(
      'runtime-sessions-wire-role-tools',
      Object.entries(wiring).every(
        ([role, entry]) =>
          JSON.stringify(entry.toolNames) === JSON.stringify(wiringExpected[role]) &&
          JSON.stringify(entry.customTools) === JSON.stringify(entry.toolNames)
      ),
      Object.entries(wiring)
        .map(([role, entry]) => `${role}=${entry.toolNames.length}`)
        .join(' '),
      { wiring }
    )

    const mainPrompt = buildMainBotSystemPrompt(new AppCatalogService(repo).listForBot(mainBot.id))
    const appDevPrompt = buildAppDevSystemPrompt(
      new AppCatalogService(repo).listForBot(appDevBot.id),
      APPS_ROOT
    )
    const chiefPrompt = buildChiefSystemPrompt(
      repo.getOrganization(minimal.id)!,
      chief,
      repo.listTasks(),
      new AppCatalogService(repo).listForBot(chief.id)
    )
    record(
      'prompts-name-tools-without-command-channel',
      // 系统首席的提示词只说「派给谁」，不再描述应用管理 / 模型配置的具体工具。
      ['供应商管理员', '工具管理员', '组织管理员'].every((name) => mainPrompt.includes(name)) &&
        ['read_apps', 'manage_app_access', 'read_models', 'manage_model'].every(
          (name) => !mainPrompt.includes(name)
        ) &&
        ['read_apps', 'manage_app', 'test_app'].every((name) => appDevPrompt.includes(name)) &&
        ['dispatch_task', 'read_task_workspace', 'read_archives'].every((name) =>
          chiefPrompt.includes(name)
        ) &&
        [mainPrompt, appDevPrompt, chiefPrompt].every(
          (prompt) => !prompt.includes('命令行') && !prompt.includes('argv')
        ),
      `main=${mainPrompt.length} appDev=${appDevPrompt.length} chief=${chiefPrompt.length}`
    )

    /* ------------------------- 应用注册表读取 ------------------------- */
    const echoApp = repo.upsertApp({
      command: 'echo-app',
      name: '回显示例应用',
      description: '仅用于验收注册表读取。',
      kind: 'custom',
      entry: 'builtin:echo'
    })
    repo.grantApp(echoApp.id, chief.id, 'verify')
    const catalogService = new AppCatalogService(repo)
    const mainCatalog = catalogService.listForBot(mainBot.id)
    const chiefCatalog = catalogService.listForBot(chief.id)
    const workerCatalog = catalogService.listForBot(worker.id)
    record(
      'app-catalog-only-registered-apps',
      mainCatalog.every((app) => app.command !== 'echo-app') &&
        chiefCatalog.some((app) => app.command === 'echo-app') &&
        workerCatalog.every((app) => app.command !== 'echo-app'),
      `main=${mainCatalog.map((app) => app.command).join(',')} chief=${chiefCatalog
        .map((app) => app.command)
        .join(',')} worker=${workerCatalog.map((app) => app.command).join(',')}`,
      { mainCatalog, chiefCatalog, workerCatalog }
    )
    repo.revokeApp(echoApp.id, chief.id, 'verify')
    record(
      'app-catalog-after-revoke',
      !catalogService.listForBot(chief.id).some((app) => app.command === 'echo-app'),
      `chief=${catalogService
        .listForBot(chief.id)
        .map((app) => app.command)
        .join(',')}`
    )

    // 四个角色的工具合到一张表里驱动调用：chief + 三位系统管理员 + app_dev。
    // 每个工具仍按自己的 identity 校验权限，合并只是为了少写一份装配代码。
    const chiefAssembled = (await createToolsForRole({
      role: 'chief',
      workspaceDir: join(WORKSPACE_ROOT, 'main'),
      access: 'readwrite',
      services,
      identity: identities.chief
    })) as Tool[]
    const orgAdminAssembled = (await createToolsForRole({
      role: 'org_admin',
      workspaceDir: join(WORKSPACE_ROOT, 'main'),
      access: 'readwrite',
      services,
      identity: identities.org_admin
    })) as Tool[]
    const toolAdminAssembled = (await createToolsForRole({
      role: 'tool_admin',
      workspaceDir: join(WORKSPACE_ROOT, 'main'),
      access: 'readwrite',
      services,
      identity: identities.tool_admin
    })) as Tool[]
    const providerAdminAssembled = (await createToolsForRole({
      role: 'provider_admin',
      workspaceDir: join(WORKSPACE_ROOT, 'main'),
      access: 'readwrite',
      services,
      identity: identities.provider_admin
    })) as Tool[]
    const mainTools = new Map(
      [...chiefAssembled, ...orgAdminAssembled, ...toolAdminAssembled, ...providerAdminAssembled].map(
        (tool) => [tool.name, tool]
      )
    )
    const appDevTools = new Map(
      (
        (await createToolsForRole({
          role: 'app_dev',
          workspaceDir: APPS_ROOT,
          access: 'readwrite',
          services,
          identity: identities.app_dev
        })) as Tool[]
      ).map((tool) => [tool.name, tool])
    )

    async function call(
      tools: Map<string, Tool>,
      name: string,
      params: Record<string, unknown>,
      decision: 'confirm' | 'reject' | null = null
    ): Promise<{ result: ToolResult; data: any; pendingKind: string | null }> {
      const tool = tools.get(name)
      if (!tool) throw new Error(`工具不存在：${name}`)
      const pendingCall = tool.execute(`call-${name}`, params)
      let pendingKind: string | null = null
      if (decision) {
        const view = await waitForPending(proposals)
        pendingKind = view.kind
        if (decision === 'confirm') await proposals.confirm(view.id)
        else await proposals.reject(view.id)
      }
      const result = await pendingCall
      const text = result.content[0]?.text ?? ''
      let data: unknown = text
      try {
        data = JSON.parse(text)
      } catch {
        data = text
      }
      return { result, data, pendingKind }
    }

    const appList = await call(mainTools, 'read_apps', { action: 'list' })
    record(
      'read-apps-registry-list',
      appList.result.isError !== true &&
        appList.data.apps?.some(
          (app: any) => app.id === OFFICIAL_RAYA_APP_ID && app.isSystem && app.canDelete === false
        ) &&
        appList.data.apps?.some((app: any) => app.id === echoApp.id && app.canDelete === true),
      `apps=${JSON.stringify(appList.data.apps?.map((app: any) => app.id))}`,
      { appList: appList.data }
    )

    await writeFixtureApp('weather-cli')
    const appShow = await call(appDevTools, 'read_apps', { action: 'show', app: 'weather-cli' })
    const officialShow = await call(appDevTools, 'read_apps', {
      action: 'show',
      app: OFFICIAL_RAYA_APP_ID
    })
    record(
      'read-apps-shows-controlled-manifest',
      appShow.result.isError !== true &&
        appShow.data.controlled === true &&
        appShow.data.manifest?.command === 'weather-cli' &&
        officialShow.data.isSystem === true &&
        officialShow.data.controlled === false,
      `controlled=${String(appShow.data.controlled)} officialSystem=${String(officialShow.data.isSystem)}`,
      { appShow: appShow.data, officialShow: officialShow.data }
    )
    const missingShow = await call(appDevTools, 'read_apps', {
      action: 'show',
      app: 'not-in-controlled-dir'
    })
    record(
      'read-apps-missing-target-is-tool-error',
      missingShow.result.isError === true && missingShow.result.details.error === 'not_found',
      `isError=${String(missingShow.result.isError)} error=${String(missingShow.result.details.error)}`
    )

    /* ------------------------- 提案路径：组织与开通 ------------------------- */
    const botCreated = await call(
      mainTools,
      'manage_bot',
      {
        action: 'create',
        name: '工具验收 bot',
        responsibilities: '仅用于工具验收，确认后才写入。',
        unassigned: true
      },
      'confirm'
    )
    const createdBot = repo
      .getSnapshotBase()
      .unassignedBots.find((bot) => bot.name === '工具验收 bot')
    record(
      'manage-bot-proposal-confirm',
      botCreated.result.isError !== true &&
        botCreated.result.details.status === 'applied' &&
        botCreated.pendingKind === 'create_bot' &&
        Boolean(createdBot),
      `kind=${botCreated.pendingKind} status=${String(botCreated.result.details.status)} bot=${createdBot?.id ?? 'none'}`,
      { botCreated: botCreated.result.details, createdBot }
    )

    const rejectedTeam = await call(
      mainTools,
      'manage_team',
      {
        action: 'create',
        name: '工具验收拒绝团队',
        description: '不应被创建。',
        newChief: { name: '拒绝 Chief', responsibilities: '不应存在' }
      },
      'reject'
    )
    record(
      'rejected-proposal-is-not-tool-error',
      rejectedTeam.result.isError === false &&
        rejectedTeam.result.details.status === 'rejected' &&
        rejectedTeam.result.details.changesApplied === false &&
        repo.listOrganizations().every((organization) => organization.name !== '工具验收拒绝团队'),
      `isError=${String(rejectedTeam.result.isError)} status=${String(rejectedTeam.result.details.status)}`
    )

    const grantFlow = await call(
      mainTools,
      'manage_app_access',
      { action: 'grant', app: echoApp.command, bot: worker.name },
      'confirm'
    )
    const granted = repo
      .listAppRegistrations(echoApp.id)
      .some((item) => item.botId === worker.id && item.status === 'active')
    record(
      'manage-app-access-grant-proposal',
      grantFlow.result.isError !== true &&
        grantFlow.pendingKind === 'grant_app' &&
        grantFlow.result.details.status === 'applied' &&
        granted,
      `kind=${grantFlow.pendingKind} status=${String(grantFlow.result.details.status)} granted=${granted}`
    )
    const revokeFlow = await call(
      mainTools,
      'manage_app_access',
      { action: 'revoke', app: echoApp.command, bot: worker.name },
      'confirm'
    )
    const revoked = repo
      .listAppRegistrations(echoApp.id)
      .some((item) => item.botId === worker.id && item.status === 'active')
    record(
      'manage-app-access-revoke-proposal',
      revokeFlow.result.isError !== true &&
        revokeFlow.pendingKind === 'revoke_app' &&
        revokeFlow.result.details.status === 'applied' &&
        !revoked,
      `kind=${revokeFlow.pendingKind} status=${String(revokeFlow.result.details.status)} granted=${revoked}`
    )

    /* ------------------------- 提案路径：应用绑定与自测 ------------------------- */
    const bindFlow = await call(
      appDevTools,
      'manage_app',
      { action: 'create', app: 'weather-cli' },
      'confirm'
    )
    const boundApp = repo.getApp('weather-cli')
    record(
      'manage-app-binding-proposal',
      bindFlow.result.isError !== true &&
        bindFlow.pendingKind === 'create_app' &&
        bindFlow.result.details.status === 'applied' &&
        boundApp?.entry === 'custom:weather-cli' &&
        repo.listAppRegistrations('weather-cli').length === 0,
      `kind=${bindFlow.pendingKind} status=${String(bindFlow.result.details.status)} entry=${boundApp?.entry ?? 'none'}`
    )

    const testApp = await call(appDevTools, 'test_app', { app: 'weather-cli' })
    record(
      'test-app-runs-in-controlled-dir',
      testApp.result.isError !== true &&
        testApp.data.exitCode === 0 &&
        testApp.data.appId === 'weather-cli',
      `exit=${String(testApp.data.exitCode)} appId=${String(testApp.data.appId)}`
    )

    const forbiddenMember = await call(mainTools, 'manage_member', {
      action: 'delete',
      bot: mainBot.name
    })
    record(
      'manage-member-forbidden-target',
      forbiddenMember.result.isError === true &&
        forbiddenMember.result.details.error === 'forbidden',
      `isError=${String(forbiddenMember.result.isError)} error=${String(forbiddenMember.result.details.error)}`
    )

    /* ---------------- 会话重建：忙碌推迟、回合结束后补做、语义判定 ---------------- */
    const anyManager = manager as any
    const conversationServices = anyManager.services as Map<string, any>
    const conversationTools = (service: any): string[] => service.toolNames as string[]
    const chiefConversation = chiefConversationId(minimal.id)

    // 只有受控目录里真实存在的应用才会生成直连工具。
    await writeFixtureApp('rebuild-probe')
    repo.upsertApp({
      id: 'rebuild-probe',
      command: 'rebuild-probe',
      name: '重建验收应用',
      description: '仅用于会话重建验收。',
      kind: 'custom',
      entry: 'custom:rebuild-probe',
      version: '1'
    })

    const chiefSessionBefore = await anyManager.getService(chiefConversation)
    await chiefSessionBefore.startSend('会话重建验收：这一轮保持流式。')
    const grantWhileStreaming = await call(
      mainTools,
      'manage_app_access',
      { action: 'grant', app: 'rebuild-probe', bot: chief.name },
      'confirm'
    )
    const stillOldSession = conversationServices.get(chiefConversation) === chiefSessionBefore
    const oldToolsDuringStream = conversationTools(chiefSessionBefore)
    record(
      'deferred-rebuild-while-streaming-keeps-old-tools',
      chiefSessionBefore.getState().phase === 'streaming' &&
        grantWhileStreaming.result.details.status === 'applied' &&
        stillOldSession &&
        !oldToolsDuringStream.includes('app_rebuild_probe') &&
        rebuildLogs.some(
          (line) =>
            line.includes('[raya:chat] defer session rebuild') &&
            line.includes(chiefConversation)
        ),
      `phase=${chiefSessionBefore.getState().phase} applied=${String(grantWhileStreaming.result.details.status)} sameService=${stillOldSession} oldTools=${oldToolsDuringStream.length}`,
      { oldToolsDuringStream }
    )

    await settleNext('这一轮结束。')
    await waitFor(() => !conversationServices.has(chiefConversation), '回合结束后自动重建')
    const chiefSessionAfterGrant = await anyManager.getService(chiefConversation)
    const toolsAfterGrant = conversationTools(chiefSessionAfterGrant)
    record(
      'deferred-rebuild-runs-once-after-turn-ends',
      chiefSessionAfterGrant !== chiefSessionBefore &&
        toolsAfterGrant.includes('app_rebuild_probe'),
      `sameService=${chiefSessionAfterGrant === chiefSessionBefore} hasAppTool=${toolsAfterGrant.includes('app_rebuild_probe')}`
    )

    // 持续 busy：最多等 3 个回合，之后必须明确放弃并保留告警。
    await chiefSessionAfterGrant.startSend('第二轮：故意保持流式。')
    for (const index of [1, 2, 3]) {
      await chiefSessionAfterGrant.injectInternalPrompt(`内部提示 ${index}`, `系统通知 ${index}`)
    }
    const revokeWhileStreaming = await call(
      mainTools,
      'manage_app_access',
      { action: 'revoke', app: 'rebuild-probe', bot: chief.name },
      'confirm'
    )
    for (let round = 1; round <= 4; round += 1) {
      await settleNext(`第 ${round} 轮结束。`)
    }
    const abandonLog = rebuildLogs.find((line) => line.includes('session rebuild abandoned'))
    record(
      'repeatedly-busy-rebuild-is-abandoned-with-warning',
      revokeWhileStreaming.result.details.status === 'applied' &&
        conversationServices.get(chiefConversation) === chiefSessionAfterGrant &&
        conversationTools(chiefSessionAfterGrant).includes('app_rebuild_probe') &&
        Boolean(abandonLog) &&
        abandonLog!.includes('已放弃'),
      `sameService=${conversationServices.get(chiefConversation) === chiefSessionAfterGrant} abandonLog=${abandonLog ?? 'none'}`
    )

    // 换 Chief：整个团队的角色变了，Chief 会话必须按新 Chief 重建并拿到任务工具。
    const chiefSessionBeforeSwap = conversationServices.get(chiefConversation)
    const swapChief = await call(
      mainTools,
      'manage_team',
      { action: 'update', team: minimal.name, chief: '架构师' },
      'confirm'
    )
    await waitFor(
      () => conversationServices.get(chiefConversation) !== chiefSessionBeforeSwap,
      '换 Chief 后重建 Chief 会话'
    )
    const chiefSessionAfterSwap = await anyManager.getService(chiefConversation)
    const swapTools = conversationTools(chiefSessionAfterSwap)
    record(
      'update-organization-chief-change-rebuilds-session',
      swapChief.result.details.status === 'applied' &&
        swapChief.pendingKind === 'update_organization' &&
        chiefSessionAfterSwap.getState().subjectName === '架构师' &&
        swapTools.includes('dispatch_task'),
      `kind=${swapChief.pendingKind} subject=${chiefSessionAfterSwap.getState().subjectName} hasTaskTools=${swapTools.includes('dispatch_task')}`
    )

    // 移动成员：原团队与目标团队的 Chief 名册都变了，两边的工作会话都要重建。
    const targetOrganization = repo.createOrganization({
      name: '验收目标团队',
      newChief: { name: '目标 Chief', responsibilities: '接收被移动的成员。' }
    })
    const targetChiefConversation = chiefConversationId(targetOrganization.id)
    const targetChiefSession = await anyManager.getService(targetChiefConversation)
    const sourceChiefSession = await anyManager.getService(chiefConversation)
    const moveResult = await call(
      mainTools,
      'manage_member',
      { action: 'move', bot: '审查', to: '验收目标团队' },
      'confirm'
    )
    await waitFor(
      () =>
        !conversationServices.has(targetChiefConversation) &&
        !conversationServices.has(chiefConversation),
      '移动成员后重建两个团队的 Chief 会话'
    )
    record(
      'move-member-rebuilds-both-chief-sessions',
      moveResult.result.details.status === 'applied' &&
        moveResult.pendingKind === 'move_member' &&
        Boolean(sourceChiefSession) &&
        Boolean(targetChiefSession) &&
        repo.getOrganization(targetOrganization.id)?.bots.some((bot) => bot.name === '审查') === true,
      `kind=${moveResult.pendingKind} status=${String(moveResult.result.details.status)} rebuiltSource=${!conversationServices.has(chiefConversation)} rebuiltTarget=${!conversationServices.has(targetChiefConversation)}`
    )

    // 无关变更（新开团队不影响任何现役 bot 的角色或工具集）：不重建。
    await anyManager.getService(chiefConversation)
    await anyManager.getService(targetChiefConversation)
    const stableSessions = new Map<string, unknown>([
      [chiefConversation, conversationServices.get(chiefConversation)],
      [targetChiefConversation, conversationServices.get(targetChiefConversation)]
    ])
    const unrelatedChange = await call(
      mainTools,
      'manage_team',
      {
        action: 'create',
        name: '验收无关团队',
        newChief: { name: '无关 Chief', responsibilities: '仅用于无关变更验收。' }
      },
      'confirm'
    )
    record(
      'unrelated-change-does-not-rebuild-sessions',
      unrelatedChange.result.details.status === 'applied' &&
        unrelatedChange.pendingKind === 'create_organization' &&
        Array.from(stableSessions.entries()).every(
          ([conversationId, instance]) =>
            Boolean(instance) && conversationServices.get(conversationId) === instance
        ),
      `kind=${unrelatedChange.pendingKind} sessionsKept=${Array.from(stableSessions.keys())
        .map((conversationId) => `${conversationId}:${conversationServices.get(conversationId) === stableSessions.get(conversationId)}`)
        .join(',')}`
    )
    /* --------- 系统团队的语义判定：改成员 / 成员进出 / 换首席 都要重建整队 --------- */
    // 系统团队在仓库层是固定的（不能单独移动、不能换 Chief），所以这里直接对语义判定函数
    // 喂入三种变更形状，确认它不会漏掉系统团队里任何一个拿 system_role 的 bot。
    const roleOrToolsChange = (
      anyManager.botsWhoseRoleOrToolsChange as (
        payload: unknown,
        affectedOrganizationIds: string[]
      ) => Set<string>
    ).bind(anyManager)
    const systemBotIds = repo
      .listOrganizations()
      .find((organization) => organization.isSystem)!
      .bots.map((bot) => bot.id)
    const systemCases: Array<{ name: string; payload: unknown; affected: string[] }> = [
      {
        name: 'update_bot(system_role)',
        payload: { kind: 'update_bot', input: { botId: providerAdmin.id } },
        affected: []
      },
      {
        name: 'move_member(into-system-team)',
        payload: {
          kind: 'move_member',
          input: { botId: worker.id, toOrganizationId: systemTeam.id }
        },
        affected: [systemTeam.id]
      },
      {
        name: 'move_member(out-of-system-team)',
        payload: {
          kind: 'move_member',
          input: { botId: providerAdmin.id, toOrganizationId: minimal.id }
        },
        affected: [systemTeam.id]
      },
      {
        name: 'update_organization(swap-system-chief)',
        payload: {
          kind: 'update_organization',
          input: { organizationId: systemTeam.id, chiefBotId: orgAdmin.id }
        },
        affected: [systemTeam.id]
      }
    ]
    const systemCaseDetails = systemCases.map((item) => {
      const ids = roleOrToolsChange(item.payload, item.affected)
      const missing = systemBotIds.filter((botId) => !ids.has(botId))
      return { name: item.name, rebuilt: Array.from(ids), missing }
    })
    record(
      'system-team-role-change-rebuilds-whole-team',
      systemCaseDetails.every((item) => item.missing.length === 0),
      systemCaseDetails
        .map((item) =>
          item.missing.length === 0
            ? `${item.name}=${item.rebuilt.length}`
            : `${item.name} missing=${item.missing.join('|')}`
        )
        .join(' '),
      { systemRows: systemCaseDetails }
    )

    evidence.sessionRebuildLogs = rebuildLogs.filter(
      (line) =>
        line.includes('defer session rebuild') ||
        line.includes('session rebuild still waiting') ||
        line.includes('session rebuild abandoned') ||
        line.includes('session rebuilt')
    )

    /* ----------------- 非法参数矩阵：任何错误路径都必须回结构化结果 ----------------- */
    await writeParameterizedFixtureApp('param-probe')
    const paramApp = repo.upsertApp({
      id: 'param-probe',
      command: 'param-probe',
      name: '参数验收应用',
      description: '仅用于非法参数矩阵。',
      kind: 'custom',
      entry: 'custom:param-probe',
      version: '1'
    })
    repo.grantApp(paramApp.id, identities.chief.botId, 'verify')

    const matrixWorkspace = join(WORKSPACE_ROOT, 'matrix')
    await mkdir(matrixWorkspace, { recursive: true })
    const chiefMatrixTools = new Map(
      (
        (await createToolsForRole({
          role: 'chief',
          workspaceDir: matrixWorkspace,
          access: 'readonly',
          services,
          identity: identities.chief
        })) as Tool[]
      ).map((tool) => [tool.name, tool])
    )
    const workerMatrixTools = new Map(
      (
        (await createToolsForRole({
          role: 'worker',
          workspaceDir: matrixWorkspace,
          access: 'readwrite',
          services,
          identity: botIdentity(worker, 'worker', 'task:matrix-worker', {
            taskId: 'matrix-worker',
            dispatcherKind: 'bot'
          })
        })) as Tool[]
      ).map((tool) => [tool.name, tool])
    )

    interface MatrixCase {
      tools: Map<string, Tool>
      tool: string
      params: Record<string, unknown>
      why: string
      expectsError: boolean
    }

    const matrix: MatrixCase[] = [
      { tools: mainTools, tool: 'read_organization', params: {}, why: '无需参数', expectsError: false },
      { tools: mainTools, tool: 'manage_bot', params: {}, why: '缺 action', expectsError: true },
      { tools: mainTools, tool: 'manage_bot', params: { action: 'bogus' }, why: 'action 非法', expectsError: true },
      { tools: mainTools, tool: 'manage_bot', params: { action: 'create', name: 42 }, why: '类型错', expectsError: true },
      { tools: mainTools, tool: 'manage_bot', params: { action: 'update', bot: '不存在的 bot', name: 'x' }, why: '目标不存在', expectsError: true },
      { tools: mainTools, tool: 'manage_team', params: { action: 'bogus' }, why: 'action 非法', expectsError: true },
      { tools: mainTools, tool: 'manage_team', params: { action: 'create', name: 'x' }, why: '缺 Chief', expectsError: true },
      { tools: mainTools, tool: 'manage_team', params: { action: 'update', team: '不存在的团队', name: 'x' }, why: '目标不存在', expectsError: true },
      { tools: mainTools, tool: 'manage_member', params: {}, why: '缺 action', expectsError: true },
      { tools: mainTools, tool: 'manage_member', params: { action: 'delete', bot: 42 }, why: '类型错', expectsError: true },
      { tools: mainTools, tool: 'manage_member', params: { action: 'move', bot: '审查', to: '不存在的团队' }, why: '目标不存在', expectsError: true },
      { tools: mainTools, tool: 'read_apps', params: {}, why: '缺 action', expectsError: true },
      { tools: mainTools, tool: 'read_apps', params: { action: 'bogus' }, why: 'action 非法', expectsError: true },
      { tools: mainTools, tool: 'read_apps', params: { action: 'show' }, why: '缺必填 app', expectsError: true },
      { tools: mainTools, tool: 'read_apps', params: { action: 'show', app: 42 }, why: '类型错', expectsError: true },
      { tools: mainTools, tool: 'read_apps', params: { action: 'show', app: '不存在的应用' }, why: '目标不存在', expectsError: true },
      { tools: mainTools, tool: 'manage_app_access', params: { action: 'bogus' }, why: 'action 非法', expectsError: true },
      { tools: mainTools, tool: 'manage_app_access', params: { action: 'grant', app: 'raya' }, why: '缺必填 bot', expectsError: true },
      { tools: mainTools, tool: 'manage_app_access', params: { action: 'grant', app: '不存在的应用', bot: 'x' }, why: '目标不存在', expectsError: true },
      { tools: mainTools, tool: 'read_models', params: {}, why: '缺 action', expectsError: true },
      { tools: mainTools, tool: 'read_models', params: { action: 'bogus' }, why: 'action 非法', expectsError: true },
      { tools: appDevTools, tool: 'manage_app', params: {}, why: '缺 action', expectsError: true },
      { tools: appDevTools, tool: 'manage_app', params: { action: 'bogus' }, why: 'action 非法', expectsError: true },
      { tools: appDevTools, tool: 'manage_app', params: { action: 'create', app: '不存在的应用' }, why: '目标不存在', expectsError: true },
      { tools: appDevTools, tool: 'test_app', params: {}, why: '缺必填 app', expectsError: true },
      { tools: appDevTools, tool: 'test_app', params: { app: '不存在的应用' }, why: '目标不存在', expectsError: true },
      { tools: appDevTools, tool: 'test_app', params: { app: 'weather-cli', args: [1] }, why: '类型错', expectsError: true },
      { tools: appDevTools, tool: 'read_apps', params: { action: 'bogus' }, why: 'action 非法', expectsError: true },
      { tools: chiefMatrixTools, tool: 'read_tasks', params: {}, why: '无需参数', expectsError: false },
      { tools: chiefMatrixTools, tool: 'read_tasks', params: { scope: 'bogus' }, why: 'scope 非法', expectsError: true },
      { tools: chiefMatrixTools, tool: 'dispatch_task', params: {}, why: '缺必填', expectsError: true },
      { tools: chiefMatrixTools, tool: 'dispatch_task', params: { to: '不存在的成员', title: 't', instructions: 'i' }, why: '目标不存在', expectsError: true },
      { tools: chiefMatrixTools, tool: 'dispatch_task', params: { to: 'x', title: 't', instructions: 'i', append: 'yes' }, why: '类型错', expectsError: true },
      { tools: chiefMatrixTools, tool: 'archive_task', params: {}, why: '缺必填', expectsError: true },
      { tools: chiefMatrixTools, tool: 'archive_task', params: { task: 'no-such-task' }, why: '目标不存在', expectsError: true },
      { tools: chiefMatrixTools, tool: 'read_archives', params: {}, why: '缺 action', expectsError: true },
      { tools: chiefMatrixTools, tool: 'read_archives', params: { action: 'view', archive: 'no-such-archive' }, why: '目标不存在', expectsError: true },
      { tools: chiefMatrixTools, tool: 'read_task_workspace', params: { action: 'bogus' }, why: 'action 非法', expectsError: true },
      { tools: chiefMatrixTools, tool: 'read_task_workspace', params: { action: 'read', task: 'no-such-task', path: 'a.txt' }, why: '目标不存在', expectsError: true },
      { tools: chiefMatrixTools, tool: 'read_task_workspace', params: { action: 'read', task: 'any-task', path: 'a.txt', offset: 0 }, why: '整数越界', expectsError: true },
      { tools: chiefMatrixTools, tool: 'read_file', params: {}, why: '缺必填 path', expectsError: true },
      { tools: chiefMatrixTools, tool: 'edit_file', params: {}, why: '缺必填 path', expectsError: true },
      { tools: chiefMatrixTools, tool: 'read_image', params: { path: 'missing.png' }, why: '目标不存在', expectsError: true },
      { tools: chiefMatrixTools, tool: 'app_param_probe', params: { city: 42 }, why: '应用参数类型错', expectsError: true },
      { tools: workerMatrixTools, tool: 'report_task', params: {}, why: '缺必填 summary', expectsError: true },
      { tools: workerMatrixTools, tool: 'report_task', params: { summary: 42 }, why: '类型错', expectsError: true },
      { tools: workerMatrixTools, tool: 'read_tasks', params: { status: 'bogus' }, why: 'status 非法', expectsError: true }
    ]

    const matrixRows: Array<{ tool: string; why: string; ok: boolean; detail: string }> = []
    for (const testCase of matrix) {
      const tool = testCase.tools.get(testCase.tool)
      let result: ToolResult | null = null
      let thrown: string | null = null
      try {
        result = tool ? await tool.execute('matrix', testCase.params) : null
      } catch (error) {
        thrown = error instanceof Error ? `${error.name}: ${error.message}` : String(error)
      }
      const structured =
        result !== null &&
        Array.isArray(result.content) &&
        typeof result.content[0]?.text === 'string' &&
        typeof result.details === 'object' &&
        result.details !== null
      const errorCode = result?.details?.error
      const behaved = testCase.expectsError
        ? result?.isError === true && typeof errorCode === 'string'
        : result?.isError !== true
      matrixRows.push({
        tool: testCase.tool,
        why: testCase.why,
        ok: Boolean(tool) && thrown === null && structured && behaved,
        detail:
          thrown !== null
            ? `抛出异常：${thrown}`
            : `isError=${String(result?.isError)} error=${String(errorCode)}`
      })
    }

    console.log('\n非法参数矩阵：')
    for (const row of matrixRows) {
      console.log(
        `  ${row.ok ? 'PASS' : 'FAIL'}  ${row.tool.padEnd(20)} ${row.why.padEnd(16)} ${row.detail}`
      )
    }
    const matrixFailed = matrixRows.filter((row) => !row.ok)
    record(
      'invalid-argument-matrix-stays-structured',
      matrixFailed.length === 0,
      `${matrixRows.length - matrixFailed.length}/${matrixRows.length} 个调用返回结构化结果，details.error 均为稳定 code`,
      { matrix: matrixRows }
    )

    /* ------------- 供应商管理员的工具契约：没有任何写密钥的入口 ------------- */
    const manageModelTool = mainTools.get('manage_model') as any
    const modelSchema = manageModelTool?.parameters ?? {}
    const modelSchemaKeys = Object.keys(modelSchema.properties ?? {}).sort()
    const modelActions = modelSchema.properties?.action?.enum ?? []
    const keyWritingNames = ['save_key', 'remove_provider', 'bind_provider', 'manage_provider']
    record(
      'manage-model-has-no-key-channel',
      JSON.stringify(modelSchemaKeys) ===
        JSON.stringify(['action', 'bot', 'model', 'provider']) &&
        modelSchema.additionalProperties === false &&
        JSON.stringify(modelActions) === JSON.stringify(['set_default', 'set_override']) &&
        String(manageModelTool?.description ?? '').includes('设置页面') &&
        keyWritingNames.every((name) => !assembled.provider_admin.includes(name)) &&
        assembled.provider_admin.filter((name) => name.includes('model')).join(',') ===
          'read_models,manage_model',
      `schemaKeys=${modelSchemaKeys.join(',')} actions=${modelActions.join(',')} providerAdminModelTools=${assembled.provider_admin
        .filter((name) => name.includes('model'))
        .join(',')}`,
      { modelSchema, providerAdminTools: assembled.provider_admin }
    )

    /* ------ 职责闭环：系统首席向供应商管理员派发，管理员用 report_task 汇报 ------ */
    const dispatchToAdmin = await call(mainTools, 'dispatch_task', {
      to: providerAdmin.name,
      title: '系统团队派发验收',
      instructions: '把应用默认模型换成另一个预选模型，再用 report_task 把结论汇报回来。'
    })
    const dispatchedTask = repo
      .listTasks()
      .find((task) => task.title === '系统团队派发验收')
    if (dispatchedTask) {
      await waitFor(
        () => conversationServices.has(dispatchedTask.conversationId),
        '任务会话建立'
      )
    }
    const adminTaskTools = dispatchedTask
      ? (conversationTools(conversationServices.get(dispatchedTask.conversationId)) as string[])
      : []
    record(
      'system-chief-dispatch-to-admin',
      dispatchToAdmin.result.isError !== true &&
        dispatchedTask?.organizationId === systemTeam.id &&
        dispatchedTask?.dispatcherBotId === mainBot.id &&
        dispatchedTask?.executorBotId === providerAdmin.id &&
        JSON.stringify(adminTaskTools) === JSON.stringify(PROVIDER_ADMIN_NAMES),
      `isError=${String(dispatchToAdmin.result.isError)} task=${dispatchedTask?.id ?? 'none'} executor=${String(dispatchedTask?.executorBotId)} adminTaskTools=${adminTaskTools.length}`,
      { dispatch: dispatchToAdmin.result.details, data: dispatchToAdmin.data, adminTaskTools }
    )

    if (dispatchedTask) {
      const providerAdminTaskTools = new Map(
        (
          (await createToolsForRole({
            role: 'provider_admin',
            workspaceDir: WORKSPACE_ROOT,
            access: 'readwrite',
            services,
            identity: {
              ...identities.provider_admin,
              conversationId: dispatchedTask.conversationId,
              taskId: dispatchedTask.id,
              dispatcherKind: 'bot'
            }
          })) as Tool[]
        ).map((tool) => [tool.name, tool])
      )
      const report = await call(providerAdminTaskTools, 'report_task', {
        summary: '默认模型已切到另一个预选模型；密钥未改动，仍需在设置页维护。'
      })
      const reportedTask = repo.getTask(dispatchedTask.id)
      record(
        'system-admin-reports-back-to-chief',
        report.result.isError !== true &&
          reportedTask?.status === 'reported' &&
          report.data.status === 'reported' &&
          report.data.dispatcher === mainBot.name,
        `isError=${String(report.result.isError)} status=${String(report.data.status)} dispatcher=${String(report.data.dispatcher)} taskStatus=${String(reportedTask?.status)}`,
        { report: report.result.details, data: report.data }
      )
    } else {
      record('system-admin-reports-back-to-chief', false, '任务没有建立，无法验证汇报')
    }

    await writeFile(
      join(OUTPUT_DIR, 'verification.json'),
      JSON.stringify(
        {
          verdict: checks.every((check) => check.ok) ? 'pass' : 'fail',
          generatedAt: new Date().toISOString(),
          checks,
          wiring,
          evidence,
          isolation: {
            databasePath: DB_PATH,
            workspaceRoot: WORKSPACE_ROOT,
            appsRoot: APPS_ROOT,
            note: '仅使用项目内隔离目录，不读取或修改 AppData。'
          }
        },
        null,
        2
      ),
      'utf8'
    )
    const failed = checks.filter((check) => !check.ok)
    console.log(`\nSUMMARY total=${checks.length} passed=${checks.length - failed.length} failed=${failed.length}`)
    if (failed.length > 0) process.exitCode = 1
  } finally {
    console.warn = originalWarn
    await manager.closeAll().catch(() => undefined)
    await repo.close()
  }
}

void main().catch((error: unknown) => {
  console.error(error)
  evidence.fatal = error instanceof Error ? error.stack ?? error.message : String(error)
  process.exitCode = 1
})