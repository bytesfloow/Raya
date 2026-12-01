/**
 * 工具暴露修订的服务路径验收。
 *
 * 不启动 Electron、不调用真实模型、不读 AppData：
 * - 使用项目内隔离 SQLite；
 * - 直接调用与生产相同的 repo / ProposalService / ConversationManager / CLI / 工具；
 * - 覆盖帮助、短目录、未注册命令、角色裁剪、身份伪造、确认写操作、常驻工具收窄、
 *   以及既有团队数据在隔离库中的保留。
 *
 * 运行：
 *   npx esbuild scripts/verify-tools-apps-cli.ts --bundle --platform=node --format=esm \
 *     --outfile=tmp/verify-tools-apps-cli/verify-tools-apps-cli.mjs
 *   node tmp/verify-tools-apps-cli/verify-tools-apps-cli.mjs
 */
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { chiefConversationId } from '../src/shared/chat'
import { APP_DEV_CONVERSATION_ID, OFFICIAL_RAYA_APP_ID } from '../src/shared/apps'
import { createOrganizationRepository, SCHEMA_VERSION } from '../src/persistence/index.ts'
import { ProposalService } from '../src/runtime/organization/proposals.ts'
import { createTaskStoreService } from '../src/runtime/tasks/store.ts'
import { taskWorkspaceDir } from '../src/runtime/workspace/paths.ts'
import { ConversationManager } from '../src/runtime/chat/manager.ts'
import { AppCatalogService, renderAppCatalog } from '../src/runtime/apps/catalog.ts'
import { runRayaCli } from '../src/runtime/apps/run.ts'
import { createRunRayaCliTool } from '../src/runtime/apps/tool.ts'
import { runCliApp } from '../src/runtime/apps/cli.ts'
import { createOfficialRayaApp } from '../src/runtime/apps/official/raya.ts'
import { createToolsForRole, toolNamesForRole } from '../src/runtime/computer/toolset.ts'
import { createComputerTools } from '../src/runtime/computer/tools.ts'
import { buildMainBotSystemPrompt } from '../src/runtime/main-bot/prompt.ts'
import { buildAppDevSystemPrompt } from '../src/runtime/app-dev/prompt.ts'
import { buildChiefSystemPrompt } from '../src/runtime/chat/prompts.ts'
import type { AppCatalogEntry } from '../src/shared/apps'
import type { BotRecord, OrganizationView } from '../src/shared/organization'
import type { RayaCliIdentity, RayaCliServices } from '../src/runtime/apps/types.ts'

const OUTPUT_DIR = join(process.cwd(), 'tmp', 'verify-tools-apps-cli')
const WORK_DIR = join(OUTPUT_DIR, 'runtime-tmp')
const DB_PATH = join(WORK_DIR, 'raya.db')
const WORKSPACE_ROOT = join(WORK_DIR, 'workspaces')

interface Check {
  name: string
  ok: boolean
  detail: string
}

const checks: Check[] = []
function record(name: string, ok: boolean, detail: string): void {
  checks.push({ name, ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}: ${detail}`)
}

function readJson(result: { stdout: string; stderr: string }): any {
  const text = result.stdout.trim() || result.stderr.trim()
  return text ? JSON.parse(text) : null
}

function botIdentity(
  bot: BotRecord,
  role: RayaCliIdentity['role'],
  conversationId: string,
  task?: { taskId: string; dispatcherKind: 'user' | 'bot' } | null
): RayaCliIdentity {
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

async function callCli(
  services: RayaCliServices,
  identity: RayaCliIdentity,
  argv: string[]
): Promise<{ exitCode: number; payload: any; result: { stdout: string; stderr: string } }> {
  const result = await runRayaCli({ argv, identity, services })
  return { exitCode: result.exitCode, payload: readJson(result), result }
}

async function main(): Promise<void> {
  await rm(WORK_DIR, { recursive: true, force: true })
  await mkdir(OUTPUT_DIR, { recursive: true })
  await mkdir(WORK_DIR, { recursive: true })
  await mkdir(WORKSPACE_ROOT, { recursive: true })

  const repo = createOrganizationRepository(DB_PATH)
  await repo.open()
  const proposals = new ProposalService(
    repo,
    () => undefined,
    () => undefined
  )
  const taskStore = createTaskStoreService({
    repo,
    workspaceRoot: WORKSPACE_ROOT,
    onChanged: () => undefined
  })

  try {
    /* ------------------------- 迁移与既有数据 ------------------------- */
    const snapshot = repo.getSnapshotBase()
    const minimal = snapshot.organizations.find((org) => org.name === '最小团队')
    record('seed-minimal-team', Boolean(minimal), `teams=${snapshot.organizations.map((o) => o.name).join(',')}`)

    const product = repo.createOrganization({
      name: '产品研发',
      description: '验收用隔离团队，模拟既有团队。',
      newChief: {
        name: '产品 Chief',
        title: '总指挥',
        responsibilities: '产品规划与派发'
      },
      newMembers: [
        { name: '产品经理', title: '需求', responsibilities: '需求与验收' },
        { name: '设计师', title: '设计', responsibilities: '交互与视觉' }
      ]
    })
    const productBotIds = product.bots.map((bot) => bot.id).sort()
    const minimalBotIds = repo
      .getOrganization(minimal!.id)!
      .bots.map((bot) => bot.id)
      .sort()

    const probe = new DatabaseSync(DB_PATH, { readOnly: true })
    const version = (probe.prepare('PRAGMA user_version').get() as { user_version: number }).user_version
    const tables = (probe
      .prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")
      .all() as Array<{ name: string }>).map((row) => row.name)
    const official = probe
      .prepare('SELECT command, kind, entry FROM apps WHERE id = ?')
      .get(OFFICIAL_RAYA_APP_ID) as { command: string; kind: string; entry: string } | undefined
    const registrationCount = (
      probe.prepare("SELECT COUNT(*) AS count FROM app_registrations WHERE status = 'active'").get() as {
        count: number
      }
    ).count
    const botCount = (probe.prepare('SELECT COUNT(*) AS count FROM bots').get() as { count: number }).count
    const nonOfficialRegistrationCount = (
      probe
        .prepare("SELECT COUNT(*) AS count FROM app_registrations WHERE status = 'active' AND app_id <> ?")
        .get(OFFICIAL_RAYA_APP_ID) as { count: number }
    ).count
    probe.close()
    record('schema-version', version === SCHEMA_VERSION, `user_version=${version}`)
    record(
      'apps-tables',
      tables.includes('apps') && tables.includes('app_registrations'),
      `tables=${tables.filter((name) => name.startsWith('app')).join(',')}`
    )
    record(
      'official-app-seeded',
      official?.command === 'raya' && official.kind === 'official' && official.entry === 'builtin:raya',
      JSON.stringify(official)
    )
    record(
      'registrations-per-bot',
      registrationCount === botCount && nonOfficialRegistrationCount === 0,
      `activeRegistrations=${registrationCount} bots=${botCount} nonOfficialRegistrations=${nonOfficialRegistrationCount}`
    )

    const mainBot = snapshot.mainBot
    const chief = minimal!.bots.find((bot) => bot.isChief)!
    const worker = minimal!.bots.find((bot) => !bot.isChief && !bot.isMain)!
    const productChief = product.bots.find((bot) => bot.isChief)!
    const services: RayaCliServices = { repo, proposals, tasks: undefined }

    /* ------------------------- 应用短目录 ------------------------- */
    const echoApp = repo.upsertApp({
      command: 'echo-app',
      name: '回显示例应用',
      description: '仅用于验收目录注入的示例应用。',
      kind: 'custom',
      entry: 'builtin:echo'
    })
    repo.grantApp(echoApp.id, chief.id, 'verify')
    const catalogService = new AppCatalogService(repo)
    const mainCatalog = catalogService.listForBot(mainBot.id)
    const chiefCatalog = catalogService.listForBot(chief.id)
    const workerCatalog = catalogService.listForBot(worker.id)
    const catalogOk =
      mainCatalog.every((app) => app.command !== 'echo-app') &&
      chiefCatalog.some((app) => app.command === 'echo-app') &&
      workerCatalog.every((app) => app.command !== 'echo-app') &&
      chiefCatalog.every((app) => app.command === 'raya' || app.command === 'echo-app')
    record(
      'catalog-only-registered-apps',
      catalogOk,
      `main=${mainCatalog.map((a) => a.command).join(',')} chief=${chiefCatalog
        .map((a) => a.command)
        .join(',')} worker=${workerCatalog.map((a) => a.command).join(',')}`
    )
    await writeFile(
      join(OUTPUT_DIR, 'catalog.json'),
      JSON.stringify({ main: mainCatalog, chief: chiefCatalog, worker: workerCatalog }, null, 2),
      'utf8'
    )

    const chiefPrompt = buildChiefSystemPrompt(
      repo.getOrganization(minimal!.id)!,
      chief,
      repo.listTasks().filter((task) => task.organizationId === minimal!.id),
      chiefCatalog
    )
    const mainPrompt = buildMainBotSystemPrompt(mainCatalog)
    const appDevPrompt = buildAppDevSystemPrompt(workerCatalog, join(WORKSPACE_ROOT, 'app-dev-prompt'))
    record(
      'prompt-short-catalog',
      chiefPrompt.includes('echo-app') &&
        chiefPrompt.includes('- raya：') &&
        !chiefPrompt.includes('run_raya_cli') &&
        chiefPrompt.includes('dispatch_task') &&
        chiefPrompt.includes('read_task_workspace') &&
        !chiefPrompt.includes('raya task dispatch --to') &&
        !chiefPrompt.includes('raya bot create --name') &&
        !mainPrompt.includes('echo-app'),
      `chiefCatalogLine=${renderAppCatalog(chiefCatalog).split('\n')[0]}`
    )
    record(
      'prompt-points-at-tools-not-cli',
      !mainPrompt.includes('run_raya_cli') &&
        ['read_apps', 'manage_app_access', 'read_models'].every((name) =>
          mainPrompt.includes(name)
        ) &&
        !appDevPrompt.includes('run_raya_cli') &&
        ['read_apps', 'manage_app', 'test_app'].every((name) => appDevPrompt.includes(name)) &&
        !chiefPrompt.includes('run_raya_cli'),
      `main=${['read_apps', 'manage_app_access', 'read_models'].filter((name) => mainPrompt.includes(name)).join(',')} appDev=${['read_apps', 'manage_app', 'test_app'].filter((name) => appDevPrompt.includes(name)).join(',')}`
    )

    repo.revokeApp(echoApp.id, chief.id, 'verify')
    const chiefAfterRevoke = catalogService.listForBot(chief.id)
    record(
      'catalog-after-revoke',
      !chiefAfterRevoke.some((app) => app.command === 'echo-app'),
      `chief=${chiefAfterRevoke.map((a) => a.command).join(',')}`
    )

    /* ------------------------- 帮助与角色裁剪 ------------------------- */
    const mainIdentity = botIdentity(mainBot, 'main', 'main')
    const chiefIdentity = botIdentity(chief, 'chief', chiefConversationId(minimal!.id))
    const workerIdentity = botIdentity(worker, 'worker', `task:seed-${worker.id}`, {
      taskId: `seed-${worker.id}`,
      dispatcherKind: 'user'
    })

    const helpMain = await callCli(services, mainIdentity, ['raya', '-h'])
    const helpChief = await callCli(services, chiefIdentity, ['raya', '-h'])
    const helpWorker = await callCli(services, workerIdentity, ['raya', '-h'])
    const helpBotMain = await callCli(services, mainIdentity, ['raya', 'bot', '-h'])
    const helpTaskChief = await callCli(services, chiefIdentity, ['raya', 'task', '-h'])
    const helpTeamCreate = await callCli(services, mainIdentity, ['raya', 'team', 'create', '-h'])
    const helpTaskDispatch = await callCli(services, chiefIdentity, ['raya', 'task', 'dispatch', '-h'])
    const mainTop = (helpMain.payload?.data?.commands ?? []).map((c: any) => c.name)
    const chiefTop = (helpChief.payload?.data?.commands ?? []).map((c: any) => c.name)
    const workerTop = (helpWorker.payload?.data?.commands ?? []).map((c: any) => c.name)
    record(
      'help-non-interactive-and-role-filtered',
      helpMain.exitCode === 0 &&
        helpChief.exitCode === 0 &&
        helpWorker.exitCode === 0 &&
        helpBotMain.exitCode === 0 &&
        helpTaskChief.exitCode === 0 &&
        helpTeamCreate.exitCode === 0 &&
        helpTaskDispatch.exitCode === 0 &&
        mainTop.includes('bot') &&
        mainTop.includes('team') &&
        mainTop.includes('model') &&
        !mainTop.includes('task') &&
        chiefTop.includes('task') &&
        chiefTop.includes('workspace') &&
        !chiefTop.includes('bot') &&
        workerTop.includes('task') &&
        !workerTop.includes('bot') &&
        !workerTop.includes('workspace'),
      `main=${mainTop.join(',')} chief=${chiefTop.join(',')} worker=${workerTop.join(',')}`
    )
    await writeFile(
      join(OUTPUT_DIR, 'help.json'),
      JSON.stringify(
        {
          main: helpMain.payload,
          chief: helpChief.payload,
          worker: helpWorker.payload,
          mainBot: helpBotMain.payload,
          chiefTask: helpTaskChief.payload,
          teamCreate: helpTeamCreate.payload,
          taskDispatch: helpTaskDispatch.payload
        },
        null,
        2
      ),
      'utf8'
    )

    const modelStub = {
      getCatalog: () => ({
        providers: [
          {
            id: 'stub-provider',
            name: 'Stub Provider',
            keyRequired: true,
            configured: false,
            models: [{ id: 'stub-model', name: 'Stub Model' }]
          }
        ],
        source: 'verification-stub'
      }),
      describeForBot: () => ({
        defaultProviderId: 'stub-provider',
        defaultModelId: 'stub-model',
        overrides: {},
        boundProviders: [],
        candidates: [],
        keyConfigured: { 'stub-provider': false },
        customized: true
      })
    }
    const modelServices: RayaCliServices = {
      ...services,
      modelSettings: modelStub as any
    }
    const modelCatalog = await callCli(modelServices, mainIdentity, ['raya', 'model', 'catalog'])
    const modelGet = await callCli(modelServices, mainIdentity, ['raya', 'model', 'get'])
    const modelSetHelp = await callCli(modelServices, mainIdentity, ['raya', 'model', 'set', '-h'])
    record(
      'cli-model-read-and-help',
      modelCatalog.exitCode === 0 &&
        modelCatalog.payload?.data?.providers?.[0]?.id === 'stub-provider' &&
        modelGet.exitCode === 0 &&
        modelGet.payload?.data?.defaultModelId === 'stub-model' &&
        modelSetHelp.exitCode === 0 &&
        JSON.stringify(modelSetHelp.payload).includes('--operations'),
      `catalog=${modelCatalog.exitCode} get=${modelGet.exitCode} setHelp=${modelSetHelp.exitCode}`
    )

    const roleCases = [
      {
        name: 'worker-cannot-bot-create',
        identity: workerIdentity,
        argv: ['raya', 'bot', 'create', '--name', '越权 bot', '--responsibilities', '不应创建']
      },
      { name: 'worker-cannot-archive', identity: workerIdentity, argv: ['raya', 'task', 'archive', '--task', 'x'] },
      { name: 'chief-cannot-model', identity: chiefIdentity, argv: ['raya', 'model', 'get'] },
      {
        name: 'main-cannot-dispatch',
        identity: mainIdentity,
        argv: ['raya', 'task', 'dispatch', '--to', 'x', '--title', 'x', '--instructions', 'x']
      },
      { name: 'chief-cannot-bot-list', identity: chiefIdentity, argv: ['raya', 'bot', 'list'] },
      {
        name: 'user-direct-worker-cannot-report',
        identity: workerIdentity,
        argv: ['raya', 'task', 'report', '--summary', '不应汇报']
      }
    ]
    const roleResults: Record<string, unknown> = {}
    let roleOk = true
    for (const item of roleCases) {
      const result = await callCli(services, item.identity, item.argv)
      roleResults[item.name] = { exitCode: result.exitCode, payload: result.payload }
      if (result.exitCode !== 3) roleOk = false
    }
    record('role-denials', roleOk, JSON.stringify(Object.fromEntries(Object.entries(roleResults).map(([k, v]: any) => [k, v.exitCode]))))
    await writeFile(join(OUTPUT_DIR, 'role-denials.json'), JSON.stringify(roleResults, null, 2), 'utf8')

    /* ------------------------- 未注册命令与身份伪造 ------------------------- */
    const unknown = await callCli(services, mainIdentity, ['not-registered'])
    const pathCommand = await callCli(services, mainIdentity, ['../evil'])
    const customNotRegistered = await callCli(services, chiefIdentity, ['echo-app'])
    record(
      'unregistered-command-rejected',
      unknown.exitCode === 4 && pathCommand.exitCode === 4 && customNotRegistered.exitCode === 4,
      `unknown=${unknown.exitCode} path=${pathCommand.exitCode} customEntry=${customNotRegistered.exitCode}`
    )

    const forgedAs = await callCli(services, workerIdentity, ['raya', 'task', 'list', '--as', 'chief'])
    const forgedRole = await callCli(services, workerIdentity, ['raya', 'task', 'list', '--role', 'main'])
    const forgedBotId = await callCli(services, mainIdentity, ['raya', 'bot', 'list', '--bot-id', mainBot.id])
    const tool = createRunRayaCliTool(services, workerIdentity) as {
      name: string
      parameters: { properties: Record<string, unknown>; additionalProperties: boolean }
      execute: (id: string, params: Record<string, unknown>) => Promise<any>
    }
    const toolResult = await tool.execute('verify', {
      argv: ['raya', '-h'],
      botId: 'bot-forged'
    })
    const toolPayload = JSON.parse(toolResult.content[0].text)
    record(
      'identity-cannot-be-forged',
      forgedAs.exitCode === 3 &&
        forgedRole.exitCode === 3 &&
        forgedBotId.exitCode === 3 &&
        tool.name === 'run_raya_cli' &&
        Object.keys(tool.parameters.properties).join(',') === 'argv' &&
        tool.parameters.additionalProperties === false &&
        toolPayload.ok === true,
      `as=${forgedAs.exitCode} role=${forgedRole.exitCode} botId=${forgedBotId.exitCode} schema=${Object.keys(tool.parameters.properties).join(',')}`
    )
    await writeFile(
      join(OUTPUT_DIR, 'rejections.json'),
      JSON.stringify(
        {
          unknown: unknown.payload,
          pathCommand: pathCommand.payload,
          customNotRegistered: customNotRegistered.payload,
          forgedAs: forgedAs.payload,
          forgedRole: forgedRole.payload,
          forgedBotId: forgedBotId.payload
        },
        null,
        2
      ),
      'utf8'
    )

    /* ------------------------- 需确认写操作仍走 ProposalService ------------------------- */
    const beforeBots = repo.getSnapshotBase().unassignedBots.length
    const pendingCli = runRayaCli({
      argv: [
        'raya',
        'bot',
        'create',
        '--name',
        '验收确认 bot',
        '--title',
        '验收',
        '--responsibilities',
        '仅用于工具暴露验收，确认后才写入。',
        '--unassigned'
      ],
      identity: mainIdentity,
      services
    })
    await new Promise((resolve) => setTimeout(resolve, 0))
    const pendingViews = proposals.getPendingViews()
    const pendingProposal = pendingViews[0]
    const pendingStored = pendingProposal ? repo.getProposal(pendingProposal.id) : null
    const beforeConfirmBots = repo.getSnapshotBase().unassignedBots.length
    if (!pendingProposal) throw new Error('没有创建确认提案')
    await proposals.confirm(pendingProposal.id)
    const confirmed = await pendingCli
    const confirmedPayload = readJson(confirmed)
    const createdBot = repo
      .getSnapshotBase()
      .unassignedBots.find((bot) => bot.name === '验收确认 bot')
    record(
      'proposal-confirm-write',
      pendingViews.length === 1 &&
        pendingProposal.kind === 'create_bot' &&
        pendingStored?.status === 'pending' &&
        beforeConfirmBots === beforeBots &&
        confirmed.exitCode === 0 &&
        confirmedPayload?.data?.status === 'applied' &&
        Boolean(createdBot),
      `pending=${pendingProposal.kind}/${pendingStored?.status} before=${beforeBots}/${beforeConfirmBots} after=${repo
        .getSnapshotBase()
        .unassignedBots.length} bot=${createdBot?.id ?? 'none'}`
    )
    await writeFile(
      join(OUTPUT_DIR, 'proposal-confirm.json'),
      JSON.stringify(
        {
          pending: { id: pendingProposal.id, kind: pendingProposal.kind, status: pendingStored?.status },
          beforeUnassigned: beforeBots,
          beforeConfirmUnassigned: beforeConfirmBots,
          afterUnassigned: repo.getSnapshotBase().unassignedBots.length,
          result: confirmedPayload,
          createdBot: createdBot
            ? { id: createdBot.id, name: createdBot.name, organizationId: createdBot.organizationId }
            : null
        },
        null,
        2
      ),
      'utf8'
    )

    /* ------------------------- 常驻工具收窄 ------------------------- */
    const manager = new ConversationManager({
      repo,
      proposals,
      tasks: taskStore,
      workspaceRoot: WORKSPACE_ROOT,
      appsRoot: join(WORKSPACE_ROOT, 'apps'),
      backend: {
        async create() {
          return {
            id: 'fake-session',
            modelLabel: 'fake/verification',
            sessionFile: null,
            async send() {
              return 'fake ok'
            },
            async cancel() {},
            async setModel() {},
            async close() {}
          }
        }
      } as any,
      emitChat: () => undefined
    })
    const taskServices: RayaCliServices = { repo, proposals, tasks: manager }
    const resident = createToolsForRole({
      role: 'worker',
      workspaceDir: join(WORKSPACE_ROOT, 'resident-check'),
      access: 'readwrite',
      cliServices: taskServices,
      identity: workerIdentity
    }) as Array<{ name: string; parameters?: unknown }>
    const residentNames = resident.map((item) => item.name)
    const computerNames = ['read_file', 'write_file', 'edit_file', 'find_files', 'read_image']
    const expectedNames = [...computerNames, 'report_task', 'read_tasks']
    const organizationNames = ['read_organization', 'manage_bot', 'manage_team', 'manage_member']
    const mainNames = [
      ...computerNames,
      ...organizationNames,
      'read_apps',
      'manage_app_access',
      'read_models'
    ]
    const appDevNames = [...computerNames, 'read_apps', 'manage_app', 'test_app']
    const chiefNames = [
      ...computerNames,
      'dispatch_task',
      'read_tasks',
      'archive_task',
      'read_archives',
      'read_task_workspace'
    ]
    const oldNames = [
      'raya_run_command',
      'raya_dispatch_task',
      'raya_report_to_dispatcher',
      'raya_archive_task',
      'raya_get_state',
      'raya_propose_create_bot',
      'raya_propose_model_settings',
      'codemode'
    ]
    record(
      'resident-tools-narrowed',
      JSON.stringify(residentNames) === JSON.stringify(expectedNames) &&
        JSON.stringify(toolNamesForRole('worker')) === JSON.stringify(expectedNames) &&
        JSON.stringify(toolNamesForRole('chief')) === JSON.stringify(chiefNames) &&
        JSON.stringify(toolNamesForRole('main')) === JSON.stringify(mainNames) &&
        JSON.stringify(toolNamesForRole('app_dev')) === JSON.stringify(appDevNames) &&
        (['main', 'chief', 'worker', 'app_dev'] as const).every(
          (role) => !toolNamesForRole(role).includes('run_raya_cli')
        ) &&
        !residentNames.some((name) => oldNames.includes(name)),
      `main=${mainNames.join(',')} appDev=${appDevNames.join(',')} chief=${toolNamesForRole('chief').join(',')} worker=${residentNames.join(',')}`
    )

    const computerDir = join(WORKSPACE_ROOT, 'computer-check')
    await mkdir(computerDir, { recursive: true })
    const computer = createComputerTools({ workspaceDir: computerDir, access: 'readwrite' }) as Array<{
      name: string
      execute: (id: string, params: Record<string, unknown>) => Promise<any>
    }>
    const byName = new Map(computer.map((item) => [item.name, item]))
    const writeResult = await byName.get('write_file')!.execute('c1', {
      path: 'notes/hello.md',
      content: '# hello\n第一版\n'
    })
    const readResult = await byName.get('read_file')!.execute('c2', { path: 'notes/hello.md' })
    const editResult = await byName.get('edit_file')!.execute('c3', {
      path: 'notes/hello.md',
      edits: [{ oldText: '第一版', newText: '第二版' }]
    })
    const findResult = await byName.get('find_files')!.execute('c4', { pattern: '**/*.md' })
    const png = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Zl1sAAAAASUVORK5CYII=',
      'base64'
    )
    await writeFile(join(computerDir, 'pixel.png'), png)
    const imageResult = await byName.get('read_image')!.execute('c5', { path: 'pixel.png' })
    const outside = join(WORK_DIR, 'outside-sentinel.txt')
    await writeFile(outside, 'DO-NOT-TOUCH', 'utf8')
    const outsideRead = await byName.get('read_file')!.execute('c6', { path: outside })
    record(
      'computer-tools-work-and-stay-in-workspace',
      writeResult.details.ok === true &&
        readResult.details.ok === true &&
        editResult.details.ok === true &&
        findResult.details.ok === true &&
        findResult.details.files.some((file: any) => file.path === 'notes/hello.md') &&
        imageResult.details.ok === true &&
        imageResult.content.some((part: any) => part.type === 'image') &&
        outsideRead.isError === true &&
        (await readFile(outside, 'utf8')) === 'DO-NOT-TOUCH',
      `write=${writeResult.details.ok} read=${readResult.details.ok} edit=${editResult.details.ok} find=${findResult.details.count} image=${imageResult.details.ok} outsideRejected=${outsideRead.isError}`
    )
    await writeFile(
      join(OUTPUT_DIR, 'resident-tools.json'),
      JSON.stringify(
        {
          names: residentNames,
          expected: expectedNames,
          oldNamesAbsent: oldNames,
          computerChecks: {
            write: writeResult.details,
            read: readResult.details,
            edit: editResult.details,
            find: findResult.details,
            image: imageResult.details,
            outsideRejected: outsideRead.details
          }
        },
        null,
        2
      ),
      'utf8'
    )

    /* ------------------------- 运行时接线：实际 tools 数组 ------------------------- */
    const mainService = await (manager as any).createService('main')
    const chiefService = await (manager as any).createService(chiefConversationId(minimal!.id))
    const userTask = await manager.startUserTask({
      organizationId: minimal!.id,
      executorBotId: worker.id,
      title: '验收工具数组',
      instructions: ''
    })
    const taskService = (manager as any).services.get(userTask.task.conversationId)
    const appDevService = await (manager as any).createService(APP_DEV_CONVERSATION_ID)
    const wiring = {
      main: {
        expected: mainNames,
        toolNames: (mainService as any).toolNames,
        customTools: ((mainService as any).customTools as Array<{ name: string }>).map((item) => item.name),
        promptHasShortCatalog: (mainService as any).systemPrompt.includes('可用应用'),
        promptHasEchoApp: (mainService as any).systemPrompt.includes('echo-app')
      },
      appDev: {
        expected: appDevNames,
        toolNames: (appDevService as any).toolNames,
        customTools: ((appDevService as any).customTools as Array<{ name: string }>).map((item) => item.name),
        promptHasShortCatalog: (appDevService as any).systemPrompt.includes('可用应用'),
        promptHasEchoApp: (appDevService as any).systemPrompt.includes('echo-app')
      },
      chief: {
        expected: chiefNames,
        toolNames: (chiefService as any).toolNames,
        customTools: ((chiefService as any).customTools as Array<{ name: string }>).map((item) => item.name),
        promptHasShortCatalog: (chiefService as any).systemPrompt.includes('可用应用'),
        promptHasEchoApp: (chiefService as any).systemPrompt.includes('echo-app')
      },
      task: {
        expected: expectedNames,
        toolNames: (taskService as any).toolNames,
        customTools: ((taskService as any).customTools as Array<{ name: string }>).map((item) => item.name),
        promptHasShortCatalog: (taskService as any).systemPrompt.includes('可用应用')
      }
    }
    const wiringOk = Object.values(wiring).every(
      (entry) =>
        JSON.stringify(entry.toolNames) === JSON.stringify(entry.expected) &&
        JSON.stringify(entry.customTools) === JSON.stringify(entry.expected) &&
        entry.promptHasShortCatalog
    )
    record(
      'runtime-tools-array',
      wiringOk &&
        wiring.main.promptHasEchoApp === false &&
        wiring.appDev.promptHasEchoApp === false &&
        wiring.chief.promptHasEchoApp === false &&
        ['main', 'appDev', 'chief', 'task'].every(
          (role) => !wiring[role as keyof typeof wiring].customTools.includes('run_raya_cli')
        ) &&
        wiring.main.customTools.includes('read_apps') &&
        wiring.main.customTools.includes('read_models') &&
        wiring.appDev.customTools.includes('manage_app') &&
        wiring.appDev.customTools.includes('test_app') &&
        !wiring.main.customTools.includes('manage_app'),
      `main=${wiring.main.toolNames.join(',')} appDev=${wiring.appDev.toolNames.join(',')} chief=${wiring.chief.toolNames.join(',')} task=${wiring.task.toolNames.join(',')}`
    )
    await writeFile(join(OUTPUT_DIR, 'runtime-tools.json'), JSON.stringify(wiring, null, 2), 'utf8')

    /* ------------------------- 迁移后的业务 CLI（团队 / 应用 / 任务 / 工作区） ------------------------- */
    const cliServices: RayaCliServices = { repo, proposals, tasks: manager }

    const teamCreatePromise = runRayaCli({
      argv: [
        'raya',
        'team',
        'create',
        '--name',
        'CLI 验收团队',
        '--new-chief',
        JSON.stringify({ name: 'CLI Chief', title: '总指挥', responsibilities: '验收团队 Chief' }),
        '--new-members',
        JSON.stringify([{ name: 'CLI 成员', title: '执行', responsibilities: '验收执行者' }])
      ],
      identity: mainIdentity,
      services: cliServices
    })
    await new Promise((resolve) => setTimeout(resolve, 0))
    const teamPending = proposals.getPendingViews()[0]
    if (teamPending) await proposals.confirm(teamPending.id)
    const teamResult = readJson(await teamCreatePromise)
    const cliTeam = repo.listOrganizations().find((org) => org.name === 'CLI 验收团队')
    const cliTeamApps = cliTeam
      ? cliTeam.bots.every((bot) => repo.listEnabledAppsForBot(bot.id).some((app) => app.command === 'raya'))
      : false
    record(
      'cli-team-create-confirm',
      teamResult?.data?.status === 'applied' && Boolean(cliTeam) && cliTeamApps,
      `team=${cliTeam?.id ?? 'none'} bots=${cliTeam?.bots.length ?? 0} registrations=${cliTeamApps}`
    )

    const cliApp = repo.upsertApp({
      command: 'cli-verify-app',
      name: 'CLI 验收应用',
      description: '仅用于验证应用注册确认路径。',
      kind: 'custom',
      entry: 'builtin:verify'
    })
    const grantPromise = runRayaCli({
      argv: ['raya', 'app', 'grant', '--app', cliApp.command, '--bot', chief.name],
      identity: mainIdentity,
      services: cliServices
    })
    await new Promise((resolve) => setTimeout(resolve, 0))
    const grantPending = proposals.getPendingViews()[0]
    if (grantPending) await proposals.confirm(grantPending.id)
    const grantResult = readJson(await grantPromise)
    const grantedCatalog = catalogService.listForBot(chief.id)
    const revokePromise = runRayaCli({
      argv: ['raya', 'app', 'revoke', '--app', cliApp.command, '--bot', chief.name],
      identity: mainIdentity,
      services: cliServices
    })
    await new Promise((resolve) => setTimeout(resolve, 0))
    const revokePending = proposals.getPendingViews()[0]
    if (revokePending) await proposals.confirm(revokePending.id)
    const revokeResult = readJson(await revokePromise)
    const revokedCatalog = catalogService.listForBot(chief.id)
    record(
      'app-grant-revoke-confirm',
      grantResult?.data?.status === 'applied' &&
        grantedCatalog.some((app) => app.command === cliApp.command) &&
        revokeResult?.data?.status === 'applied' &&
        !revokedCatalog.some((app) => app.command === cliApp.command),
      `grant=${grantResult?.data?.status} granted=${grantedCatalog.map((a) => a.command).join(',')} revoke=${revokeResult?.data?.status} revoked=${revokedCatalog.map((a) => a.command).join(',')}`
    )

    const botTask = taskStore.createTask({
      organizationId: minimal!.id,
      parentTaskId: null,
      dispatcherKind: 'bot',
      dispatcherBotId: chief.id,
      dispatcherName: chief.name,
      executorBotId: worker.id,
      executorName: worker.name,
      title: 'CLI 验收汇报与归档',
      instructions: '验证迁移后的任务 CLI。'
    })
    const workerTaskIdentity = botIdentity(worker, 'worker', botTask.conversationId, {
      taskId: botTask.id,
      dispatcherKind: 'bot'
    })
    const reportResult = await callCli(cliServices, workerTaskIdentity, [
      'raya',
      'task',
      'report',
      '--summary',
      'CLI 汇报验收通过。'
    ])
    const archiveResult = await callCli(cliServices, chiefIdentity, [
      'raya',
      'task',
      'archive',
      '--task',
      botTask.id,
      '--note',
      'CLI 验收归档'
    ])
    const listResult = await callCli(cliServices, chiefIdentity, ['raya', 'task', 'list', '--scope', 'all'])
    record(
      'cli-report-archive-list',
      reportResult.exitCode === 0 &&
        archiveResult.exitCode === 0 &&
        listResult.exitCode === 0 &&
        (listResult.payload?.data?.tasks ?? []).some(
          (task: any) => task.id === botTask.id && task.status === 'archived'
        ),
      `report=${reportResult.exitCode} archive=${archiveResult.exitCode} list=${listResult.exitCode}`
    )

    const workspaceTask = taskStore.createTask({
      organizationId: minimal!.id,
      parentTaskId: null,
      dispatcherKind: 'bot',
      dispatcherBotId: chief.id,
      dispatcherName: chief.name,
      executorBotId: worker.id,
      executorName: worker.name,
      title: 'CLI 验收工作区',
      instructions: '验证 Chief 只读查看任务工作区。'
    })
    const workspaceTaskDir = taskWorkspaceDir(WORKSPACE_ROOT, minimal!.id, workspaceTask.id)
    await mkdir(workspaceTaskDir, { recursive: true })
    await writeFile(join(workspaceTaskDir, 'deliverable.md'), '# deliverable\nCLI 工作区验收\n', 'utf8')
    const workspaceList = await callCli(cliServices, chiefIdentity, [
      'raya',
      'workspace',
      'list',
      '--task',
      workspaceTask.id
    ])
    const workspaceRead = await callCli(cliServices, chiefIdentity, [
      'raya',
      'workspace',
      'read',
      '--task',
      workspaceTask.id,
      '--path',
      'deliverable.md'
    ])
    record(
      'cli-chief-workspace-read',
      workspaceList.exitCode === 0 &&
        workspaceRead.exitCode === 0 &&
        (workspaceRead.payload?.data?.content ?? '').includes('CLI 工作区验收'),
      `list=${workspaceList.exitCode} read=${workspaceRead.exitCode}`
    )

    /* ------------------------- 任务工具：覆盖 chief / worker 原有 CLI 能力 ------------------------- */
    const toolCall = async (
      tools: Map<string, any>,
      name: string,
      params: Record<string, unknown>
    ) => {
      const tool = tools.get(name)
      if (!tool) throw new Error(`工具不存在：${name}`)
      const result = await tool.execute(`call-${name}`, params)
      const text = result.content[0]?.text ?? ''
      let data: any = null
      try {
        data = JSON.parse(text)
      } catch {
        data = text
      }
      return { result, data }
    }
    const byNameOf = (role: 'chief' | 'worker', identity: RayaCliIdentity, workspaceDir: string) =>
      new Map(
        (
          createToolsForRole({
            role,
            workspaceDir,
            access: role === 'chief' ? 'readonly' : 'readwrite',
            cliServices: cliServices,
            identity
          }) as Array<{ name: string }>
        ).map((tool) => [tool.name, tool])
      )
    const chiefTools = byNameOf('chief', chiefIdentity, join(WORKSPACE_ROOT, 'chief-tools'))
    const dispatch = await toolCall(chiefTools, 'dispatch_task', {
      to: worker.name,
      title: '工具验收任务',
      instructions: '写一份交付物到工作区。'
    })
    const toolTaskId = dispatch.data?.taskId as string
    const toolTaskDir = taskWorkspaceDir(WORKSPACE_ROOT, minimal!.id, toolTaskId)
    await mkdir(toolTaskDir, { recursive: true })
    await writeFile(join(toolTaskDir, 'deliverable.md'), '# deliverable\n工具工作区验收\n', 'utf8')

    const workerToolIdentity: RayaCliIdentity = {
      ...workerIdentity,
      conversationId: dispatch.data?.conversationId,
      taskId: toolTaskId,
      dispatcherKind: 'bot'
    }
    const workerTools2 = byNameOf(
      'worker',
      workerToolIdentity,
      join(WORKSPACE_ROOT, 'worker-tools')
    )
    const report = await toolCall(workerTools2, 'report_task', { summary: '工具汇报：交付物已写好。' })
    const append = await toolCall(chiefTools, 'dispatch_task', {
      to: worker.name,
      title: '工具验收追加',
      instructions: '在同一任务里补充一行。',
      append: true
    })
    const chiefTasks = await toolCall(chiefTools, 'read_tasks', {})
    const workspaceListing = await toolCall(chiefTools, 'read_task_workspace', {
      action: 'list',
      task: toolTaskId
    })
    const workspaceFile = await toolCall(chiefTools, 'read_task_workspace', {
      action: 'read',
      task: toolTaskId,
      path: 'deliverable.md'
    })
    const archive = await toolCall(chiefTools, 'archive_task', {
      task: toolTaskId,
      note: '工具验收归档'
    })
    const archives = await toolCall(chiefTools, 'read_archives', { action: 'list' })
    const archiveView = await toolCall(chiefTools, 'read_archives', { action: 'view', task: toolTaskId })
    const workerTaskList = await toolCall(workerTools2, 'read_tasks', {})
    record(
      'task-tools-cover-cli-capabilities',
      Boolean(toolTaskId) &&
        dispatch.data?.status === 'dispatched' &&
        report.data?.status === 'reported' &&
        append.data?.taskId === toolTaskId &&
        append.data?.appended === true &&
        chiefTasks.data?.scope === 'dispatched' &&
        chiefTasks.data?.tasks?.some(
          (task: any) =>
            task.taskId === toolTaskId && (task.latestReport ?? '').includes('工具汇报')
        ) &&
        workspaceListing.data?.entries?.some((entry: any) => entry.name === 'deliverable.md') &&
        (workspaceFile.data?.content ?? '').includes('工具工作区验收') &&
        archive.data?.archiveId &&
        archives.data?.archives?.some((item: any) => item.archiveId === archive.data.archiveId) &&
        (archiveView.data?.content ?? '').includes('工具汇报：交付物已写好。') &&
        workerTaskList.data?.scope === 'executing' &&
        workerTaskList.data?.tasks?.some((task: any) => task.taskId === toolTaskId) &&
        !workerTools2.has('dispatch_task') &&
        !chiefTools.has('report_task'),
      `task=${toolTaskId} dispatch=${dispatch.data?.status} report=${report.data?.status} append=${append.data?.taskId === toolTaskId} workspace=${workspaceFile.data?.returnedLines} archive=${archive.data?.archiveId}`
    )
    record(
      'task-tool-role-guards',
      (await toolCall(chiefTools, 'read_tasks', { scope: 'bogus' })).result.isError === true &&
        (await toolCall(chiefTools, 'archive_task', { task: 'not-exist' })).result.isError === true,
      'invalid-scope-and-missing-task-are-errors'
    )

    await writeFile(
      join(OUTPUT_DIR, 'task-tools.json'),
      JSON.stringify(
        {
          chief: [...chiefTools.keys()],
          worker: [...workerTools2.keys()],
          dispatch: dispatch.result.details,
          report: report.result.details,
          append: append.result.details,
          tasks: chiefTasks.data,
          workspaceListing: workspaceListing.result.details,
          workspaceFile: workspaceFile.result.details,
          archive: archive.result.details,
          archives: archives.data,
          archiveView: archiveView.result.details,
          workerTasks: workerTaskList.data
        },
        null,
        2
      ),
      'utf8'
    )

    await writeFile(
      join(OUTPUT_DIR, 'business-cli.json'),
      JSON.stringify(
        {
          teamCreate: teamResult,
          appGrant: grantResult,
          appRevoke: revokeResult,
          report: reportResult.payload,
          archive: archiveResult.payload,
          taskList: listResult.payload,
          workspaceList: workspaceList.payload,
          workspaceRead: workspaceRead.payload
        },
        null,
        2
      ),
      'utf8'
    )
    await manager.closeAll()

    /* ------------------------- 既有团队保留（重开库） ------------------------- */
    const minimalId = minimal!.id
    await repo.close()
    const repo2 = createOrganizationRepository(DB_PATH)
    await repo2.open()
    const after = repo2.getSnapshotBase()
    const afterMinimal = after.organizations.find((org) => org.id === minimalId)
    const afterProduct = after.organizations.find((org) => org.id === product.id)
    const preserved =
      afterMinimal?.name === '最小团队' &&
      afterProduct?.name === '产品研发' &&
      JSON.stringify(afterProduct.bots.map((bot) => bot.id).sort()) ===
        JSON.stringify(productBotIds) &&
      JSON.stringify(afterMinimal?.bots.map((bot) => bot.id).sort()) ===
        JSON.stringify(minimalBotIds)
    record(
      'existing-teams-preserved',
      preserved,
      `teams=${after.organizations.map((org) => org.name).join(',')} productBots=${afterProduct?.bots.length ?? 0} minimalBots=${afterMinimal?.bots.length ?? 0}`
    )
    await writeFile(
      join(OUTPUT_DIR, 'existing-teams.json'),
      JSON.stringify(
        {
          teams: after.organizations.map((org) => ({
            id: org.id,
            name: org.name,
            bots: org.bots.map((bot) => ({ id: bot.id, name: bot.name, isChief: bot.isChief }))
          })),
          expected: {
            productBotIds,
            minimalBotIds
          }
        },
        null,
        2
      ),
      'utf8'
    )
    await repo2.close()

    const passed = checks.every((check) => check.ok)
    await writeFile(
      join(OUTPUT_DIR, 'verification.json'),
      JSON.stringify(
        {
          verdict: passed ? 'pass' : 'fail',
          generatedAt: new Date().toISOString(),
          checks,
          isolation: {
            databasePath: DB_PATH,
            workspaceRoot: WORKSPACE_ROOT,
            note: '仅使用项目内隔离 DB，不读取或修改 AppData / PI 配置。'
          }
        },
        null,
        2
      ),
      'utf8'
    )
    console.log(`\n${passed ? 'PASS' : 'FAIL'}  ${checks.filter((c) => c.ok).length}/${checks.length}`)
    if (!passed) process.exitCode = 1
  } finally {
    await repo.close().catch(() => undefined)
  }
}

void main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})