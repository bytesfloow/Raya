/**
 * Main bot 组织管理工具的服务路径验收。
 *
 * 不启动 Electron、不调用真实模型、不读 AppData：
 * - 使用项目内 tmp/verify-organization-tools/runtime-tmp 下的隔离 SQLite 与 workspace；
 * - 工具从生产同一入口 createToolsForRole({ role: 'main' }) 取，装配方式与运行时一致；
 * - 确认 / 拒绝由 ProposalService 模拟用户点确认卡片，写入路径不变。
 *
 * 运行：
 *   npx esbuild scripts/verify-organization-tools.ts --bundle --platform=node --format=esm \
 *     --outfile=tmp/verify-organization-tools/verify-organization-tools.mjs
 *   node tmp/verify-organization-tools/verify-organization-tools.mjs
 */
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createOrganizationRepository } from '../src/persistence/index.ts'
import { ProposalService } from '../src/runtime/organization/proposals.ts'
import { createToolsForRole } from '../src/runtime/computer/toolset.ts'
import { OFFICIAL_RAYA_APP_ID } from '../src/shared/apps.ts'
import type { AgentIdentity } from '../src/runtime/agent-tools/support.ts'
import type { BotRecord, OrganizationView } from '../src/shared/organization.ts'
import type { ToolResult } from '../src/runtime/agent-tools/result.ts'

const OUTPUT_DIR = join(process.cwd(), 'tmp', 'verify-organization-tools')
const WORK_DIR = join(OUTPUT_DIR, 'runtime-tmp')
const DB_PATH = join(WORK_DIR, 'raya.db')
const WORKSPACE_ROOT = join(WORK_DIR, 'workspaces')

/** createToolsForRole({ role: 'main' }) 的装配顺序；写死一份，免得断言跟着实现走。 */
const MAIN_TOOL_ORDER = [
  'read_file',
  'write_file',
  'edit_file',
  'find_files',
  'read_image',
  'read_organization',
  'manage_bot',
  'manage_team',
  'manage_member',
  'read_apps',
  'manage_app_access',
  'read_models'
]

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

interface Tool {
  name: string
  execute: (
    toolCallId: string,
    params: Record<string, unknown>,
    signal?: AbortSignal
  ) => Promise<ToolResult>
}

function show(name: string, result: ToolResult): Record<string, unknown> {
  const view = {
    tool: name,
    isError: result.isError === true,
    details: result.details,
    text: result.content.map((part) => part.text).join('\n')
  }
  console.log(`\n--- ${name}\n${JSON.stringify(view, null, 2)}`)
  return view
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

  try {
    const snapshot = repo.getSnapshotBase()
    const mainBot = snapshot.mainBot
    const minimal = snapshot.organizations.find((organization) => organization.name === '最小团队')!
    record(
      'seed-minimal-team',
      Boolean(minimal),
      `teams=${snapshot.organizations.map((organization) => organization.name).join(',')}`
    )

    const identity: AgentIdentity = {
      botId: mainBot.id,
      botName: mainBot.name,
      role: 'main',
      organizationId: null,
      conversationId: 'main',
      taskId: null,
      dispatcherKind: null
    }
    const modelKeyMarker = 'fixture-plaintext-key-should-never-reach-the-model'
    const modelSettings = {
      getCatalog: () => ({
        providers: [
          {
            id: 'deepseek',
            name: 'DeepSeek',
            keyRequired: true,
            configured: true,
            apiKey: modelKeyMarker,
            models: [{ id: 'deepseek-v4-pro', name: 'DeepSeek V4 Pro' }]
          },
          {
            id: 'openai',
            name: 'OpenAI',
            keyRequired: true,
            configured: false,
            apiKey: modelKeyMarker,
            models: [{ id: 'gpt-5', name: 'GPT-5' }]
          }
        ],
        source: '本机 PI SDK（验收替身）'
      }),
      getView: () => ({
        defaultProviderId: 'deepseek',
        defaultModelId: 'deepseek-v4-pro',
        customized: true,
        overrides: {},
        boundProviders: [
          { providerId: 'deepseek', name: 'DeepSeek', keyConfigured: true, preselected: true }
        ],
        candidates: ['DeepSeek / DeepSeek V4 Pro'],
        apiKey: modelKeyMarker
      }),
      describeForBot: () => ({
        default: { providerId: 'deepseek', modelId: 'deepseek-v4-pro' },
        overrides: {},
        boundProviders: [
          { providerId: 'deepseek', name: 'DeepSeek', keyConfigured: true, preselected: true }
        ],
        candidates: ['DeepSeek / DeepSeek V4 Pro'],
        providers: [
          { id: 'deepseek', name: 'DeepSeek', keyRequired: true, configured: true, models: ['deepseek-v4-pro'] }
        ],
        note: '密钥只显示已配置 / 未配置，不返回明文。'
      })
    }
    const assembled = (await createToolsForRole({
      role: 'main',
      workspaceDir: join(WORKSPACE_ROOT, 'main'),
      access: 'readwrite',
      services: { repo, proposals, modelSettings: modelSettings as never },
      identity
    })) as Tool[]
    const tools = new Map(assembled.map((tool) => [tool.name, tool]))
    const names = assembled.map((tool) => tool.name)
    record(
      'main-tools-assembled',
      names.join(',') === MAIN_TOOL_ORDER.join(',') &&
        [
          'read_organization',
          'manage_bot',
          'manage_team',
          'manage_member',
          'read_apps',
          'manage_app_access',
          'read_models'
        ].every((name) => names.includes(name)) &&
        !names.includes('manage_app') &&
        !names.includes('test_app'),
      `tools=${names.join(',')}`
    )

    /** 调工具；decision 非空时模拟用户在确认卡片上点确认 / 拒绝。 */
    async function call(
      name: string,
      params: Record<string, unknown>,
      decision: 'confirm' | 'reject' | null = null
    ): Promise<ToolResult> {
      const tool = tools.get(name)
      if (!tool) throw new Error(`工具不存在：${name}`)
      const pendingCall = tool.execute(`call-${name}`, params)
      if (decision) {
        await new Promise((resolve) => setTimeout(resolve, 0))
        const pending = proposals.getPendingViews()
        if (pending.length !== 1) return pendingCall
        if (decision === 'confirm') await proposals.confirm(pending[0].id)
        else await proposals.reject(pending[0].id)
      }
      return pendingCall
    }

    function organization(name: string): OrganizationView | null {
      return repo.listOrganizations().find((item) => item.name === name) ?? null
    }

    function chiefOf(team: OrganizationView | null): BotRecord | null {
      return team?.bots.find((bot) => bot.isChief) ?? null
    }

    const evidence: Record<string, unknown> = {}

    /* ------------------- 1. 读取现状 ------------------- */
    const readInitial = await call('read_organization', {})
    evidence.readInitial = show('read_organization', readInitial)
    record(
      'step1-read-organization',
      readInitial.isError !== true && readInitial.content[0].text.includes('最小团队'),
      `isError=${readInitial.isError === true}`
    )

    /* ------------------- 2. 创建团队 → 用户拒绝 ------------------- */
    const rejected = await call(
      'manage_team',
      {
        action: 'create',
        name: '验收拒绝团队',
        description: '本团队不应被创建。',
        newChief: { name: '拒绝 Chief', responsibilities: '不应存在的 Chief' }
      },
      'reject'
    )
    evidence.rejectedCreate = show('manage_team(create,reject)', rejected)
    record(
      'step2-rejected-is-not-tool-error',
      rejected.isError === false &&
        rejected.details.status === 'rejected' &&
        rejected.details.changesApplied === false &&
        organization('验收拒绝团队') === null,
      `isError=${rejected.isError} status=${String(rejected.details.status)} teamExists=${organization('验收拒绝团队') !== null}`
    )

    /* ------------------- 3. 创建团队 → 确认 ------------------- */
    const created = await call(
      'manage_team',
      {
        action: 'create',
        name: '验收组织团队',
        description: '组织管理工具验收用团队。',
        newChief: { name: '验收 Chief', title: '团队负责人', responsibilities: '统筹与派发任务' },
        newMembers: [{ name: '验收执行', title: '执行', responsibilities: '执行任务' }]
      },
      'confirm'
    )
    evidence.createdTeam = show('manage_team(create,confirm)', created)
    const createdTeam = organization('验收组织团队')
    const readAfterCreate = await call('read_organization', {})
    evidence.readAfterCreate = show('read_organization', readAfterCreate)
    record(
      'step3-create-team-applied',
      created.details.status === 'applied' &&
        created.isError === false &&
        createdTeam !== null &&
        readAfterCreate.content[0].text.includes('验收组织团队'),
      `status=${String(created.details.status)} teamId=${createdTeam?.id ?? 'none'} chief=${chiefOf(createdTeam)?.name ?? 'none'} readShows=${readAfterCreate.content[0].text.includes('验收组织团队')}`
    )

    /* ------------------- 4. 创建 bot → 移动进团队 ------------------- */
    const botCreated = await call(
      'manage_bot',
      {
        action: 'create',
        name: '验收数据管家',
        title: '数据',
        responsibilities: '整理指标与报表',
        unassigned: true
      },
      'confirm'
    )
    evidence.createdBot = show('manage_bot(create,confirm)', botCreated)
    const unassignedAfterBot = repo.getSnapshotBase().unassignedBots
    const createdBot = unassignedAfterBot.find((bot) => bot.name === '验收数据管家') ?? null
    record(
      'step4a-create-bot-unassigned',
      botCreated.details.status === 'applied' && createdBot !== null,
      `status=${String(botCreated.details.status)} unassigned=${unassignedAfterBot
        .map((bot) => bot.name)
        .join(',')}`
    )

    const moved = await call(
      'manage_member',
      { action: 'move', bot: '验收执行', to: '最小团队' },
      'confirm'
    )
    evidence.movedMember = show('manage_member(move,confirm)', moved)
    const movedBot = repo
      .getSnapshotBase()
      .organizations.find((item) => item.name === '最小团队')!
      .bots.find((bot) => bot.name === '验收执行')
    record(
      'step4b-move-member-applied',
      moved.details.status === 'applied' && Boolean(movedBot),
      `status=${String(moved.details.status)} to=${movedBot?.organizationId ?? 'none'}`
    )

    const added = await call(
      'manage_team',
      { action: 'update', team: '验收组织团队', addMembers: [createdBot!.name] },
      'confirm'
    )
    evidence.addedMember = show('manage_team(update addMembers,confirm)', added)
    const teamAfterAdd = organization('验收组织团队')
    record(
      'step4c-add-unassigned-member-applied',
      added.details.status === 'applied' &&
        (teamAfterAdd?.bots.some((bot) => bot.id === createdBot!.id) ?? false),
      `status=${String(added.details.status)} members=${teamAfterAdd?.bots.map((bot) => bot.name).join(',')}`
    )

    /* ------------------- 5. 更换 Chief ------------------- */
    const updated = await call(
      'manage_team',
      { action: 'update', team: '验收组织团队', chief: createdBot!.name },
      'confirm'
    )
    evidence.updatedChief = show('manage_team(update,confirm)', updated)
    const teamAfterUpdate = organization('验收组织团队')
    record(
      'step5-switch-chief-applied',
      updated.details.status === 'applied' &&
        chiefOf(teamAfterUpdate)?.id === createdBot!.id,
      `status=${String(updated.details.status)} chief=${chiefOf(teamAfterUpdate)?.name ?? 'none'}`
    )

    /* ------------------- 6. 删除团队 ------------------- */
    const deleted = await call('manage_team', { action: 'delete', team: '验收组织团队' }, 'confirm')
    evidence.deletedTeam = show('manage_team(delete,confirm)', deleted)
    record(
      'step6-delete-team-applied',
      deleted.details.status === 'applied' && organization('验收组织团队') === null,
      `status=${String(deleted.details.status)} teamExists=${organization('验收组织团队') !== null}`
    )

    /* ------------------- 7. 应用开通关系（确认卡片） ------------------- */
    const verifyApp = repo.upsertApp({
      command: 'org-tools-app',
      name: '组织工具验收应用',
      description: '仅用于验证 manage_app_access 的确认路径。',
      kind: 'custom',
      entry: 'builtin:verify'
    })
    const readApps = await call('read_apps', { action: 'list' })
    const appList = (JSON.parse(readApps.content[0].text).apps ?? []) as Array<
      Record<string, unknown>
    >
    record(
      'step7-read-apps-list',
      readApps.isError !== true &&
        appList.some((app) => app.id === OFFICIAL_RAYA_APP_ID && app.isSystem === true) &&
        appList.some((app) => app.id === verifyApp.id && app.canDelete === true),
      `apps=${appList.map((app) => String(app.id)).join(',')}`
    )
    const readAppShowWithoutService = await call('read_apps', {
      action: 'show',
      app: verifyApp.command
    })
    record(
      'step7-read-apps-show-needs-controlled-dir',
      readAppShowWithoutService.isError === true &&
        readAppShowWithoutService.content[0].text.includes('受控应用目录'),
      `isError=${readAppShowWithoutService.isError === true}`
    )

    const grantTarget = repo
      .listOrganizations()
      .find((item) => item.name === '最小团队')!
      .bots.find((bot) => !bot.isChief)!
    const activeGrants = (): number =>
      repo.listAppRegistrations(verifyApp.id).filter((item) => item.status === 'active').length
    const deniedGrant = await call(
      'manage_app_access',
      { action: 'grant', app: verifyApp.command, bot: grantTarget.name },
      'reject'
    )
    evidence.deniedGrant = show('manage_app_access(grant,reject)', deniedGrant)
    record(
      'step7-grant-rejected-is-not-tool-error',
      deniedGrant.isError === false &&
        deniedGrant.details.status === 'rejected' &&
        deniedGrant.details.changesApplied === false &&
        activeGrants() === 0,
      `isError=${deniedGrant.isError} status=${String(deniedGrant.details.status)} active=${activeGrants()}`
    )
    const granted = await call(
      'manage_app_access',
      { action: 'grant', app: verifyApp.command, bot: grantTarget.name },
      'confirm'
    )
    evidence.granted = show('manage_app_access(grant,confirm)', granted)
    const grantedBotId = repo
      .listAppRegistrations(verifyApp.id)
      .find((item) => item.status === 'active')?.botId
    record(
      'step7-grant-applied',
      granted.details.status === 'applied' &&
        granted.details.changesApplied === true &&
        grantedBotId === grantTarget.id,
      `status=${String(granted.details.status)} bot=${grantedBotId ?? 'none'}`
    )
    const revoked = await call(
      'manage_app_access',
      { action: 'revoke', app: verifyApp.id, bot: grantTarget.id },
      'confirm'
    )
    evidence.revoked = show('manage_app_access(revoke,confirm)', revoked)
    record(
      'step7-revoke-applied',
      revoked.details.status === 'applied' && activeGrants() === 0,
      `status=${String(revoked.details.status)} active=${activeGrants()}`
    )

    /* ------------------- 8. 模型只读视图：只回布尔，不回密钥 ------------------- */
    const catalogResult = await call('read_models', { action: 'catalog' })
    const catalogText = catalogResult.content[0].text
    const catalogData = JSON.parse(catalogText)
    evidence.modelsCatalog = show('read_models(catalog)', catalogResult)
    record(
      'step8-read-models-catalog-booleans-only',
      catalogResult.isError !== true &&
        catalogData.providers?.length === 2 &&
        catalogData.providers[0].configured === true &&
        catalogData.providers[0].keyRequired === true &&
        catalogData.providers[0].modelCount === 1 &&
        catalogData.providers[1].configured === false &&
        !catalogText.includes(modelKeyMarker) &&
        !catalogText.includes('apiKey'),
      `providers=${JSON.stringify(
        (catalogData.providers ?? []).map((provider: Record<string, unknown>) => ({
          id: provider.id,
          configured: provider.configured
        }))
      )} leaksKey=${catalogText.includes(modelKeyMarker)}`
    )
    const modelsGet = await call('read_models', { action: 'get' })
    const modelsGetText = modelsGet.content[0].text
    const modelsGetData = JSON.parse(modelsGetText)
    evidence.modelsGet = show('read_models(get)', modelsGet)
    record(
      'step8-read-models-get-default-and-key-flags',
      modelsGet.isError !== true &&
        modelsGetData.default?.providerId === 'deepseek' &&
        modelsGetData.default?.modelId === 'deepseek-v4-pro' &&
        modelsGetData.boundProviders?.[0]?.keyConfigured === true &&
        !modelsGetText.includes(modelKeyMarker),
      `default=${JSON.stringify(modelsGetData.default)} keyConfigured=${String(
        modelsGetData.boundProviders?.[0]?.keyConfigured
      )} leaksKey=${modelsGetText.includes(modelKeyMarker)}`
    )

    /* ------------------- 错误路径仍是工具错误 ------------------- */
    const missingTarget = await call('manage_member', { action: 'move', bot: '不存在的 bot', to: '最小团队' })
    record(
      'unknown-target-is-error',
      missingTarget.isError === true && missingTarget.details.error === 'not_found',
      `isError=${missingTarget.isError} error=${String(missingTarget.details.error)}`
    )

    const badParams = await call('manage_bot', { action: 'create', name: '缺职责的 bot' })
    record(
      'invalid-params-is-error',
      badParams.isError === true && badParams.details.error === 'invalid_argument',
      `isError=${badParams.isError} error=${String(badParams.details.error)}`
    )

    const forbidden = await call('manage_member', { action: 'delete', bot: chiefOf(minimal)!.name })
    record(
      'chief-cannot-be-deleted-directly',
      forbidden.isError === true && forbidden.details.error === 'forbidden',
      `isError=${forbidden.isError} error=${String(forbidden.details.error)}`
    )

    const unassignedBot = await call(
      'manage_bot',
      { action: 'create', name: '验收游离 bot', responsibilities: '临时角色', unassigned: true },
      'confirm'
    )
    const freeBot = repo.getSnapshotBase().unassignedBots[0]
    const unassignedMove = await call('manage_member', {
      action: 'move',
      bot: freeBot.name,
      to: '最小团队'
    })
    record(
      'unassigned-member-move-refused-by-repo',
      unassignedBot.details.status === 'applied' &&
        unassignedMove.isError === true &&
        unassignedMove.content[0].text.includes('还没有所属团队'),
      `moveIsError=${unassignedMove.isError === true} text=${unassignedMove.content[0].text}`
    )

    await writeFile(
      join(OUTPUT_DIR, 'evidence.json'),
      JSON.stringify({ tools: names, checks, flow: evidence }, null, 2),
      'utf8'
    )
  } finally {
    await repo.close()
  }

  const passed = checks.filter((check) => check.ok).length
  const failed = checks.length - passed
  console.log(`\nSUMMARY total=${checks.length} passed=${passed} failed=${failed}`)
  if (failed > 0) process.exitCode = 1
}

await main()