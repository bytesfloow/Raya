/**
 * 系统命令（raya-*）的端到端验收：真进程 + 真桥 + 隔离 SQLite。
 *
 * 覆盖：
 *   - 只读查询返回团队快照；空库（0 团队）时 team list 只说「当前没有任何团队」，
 *     team list --json 返回 []，team show default 给可读错误；建好第一个团队后
 *     default 回落到这个当前团队；
 *   - 变更生成确认卡片，确认后生效、拒绝后数据不变；
 *   - 权限：团队 bot 不能读取系统设置，自定义应用不能发起变更；
 *   - 用法错误退回退出码 2，复合命令不猜测应用归属。
 *
 * 不启动 Electron、不调用真实模型、不读 AppData。
 *
 * 运行：
 *   node_modules/.bin/esbuild scripts/verify-system-cli.ts --bundle --platform=node \
 *     --format=esm --outfile=tmp/verify-system-cli/run.mjs
 *   node tmp/verify-system-cli/run.mjs
 */
import { spawn } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createOrganizationRepository } from '../src/persistence/index.ts'
import { ProposalService } from '../src/runtime/organization/proposals.ts'
import { createBridgeHost } from '../src/runtime/bridge/server.ts'
import type { BridgeCaller } from '../src/runtime/bridge/registry.ts'
import type { AgentIdentity } from '../src/runtime/agent-tools/support.ts'

interface Check {
  name: string
  ok: boolean
  detail: unknown
}

const checks: Check[] = []
function record(name: string, ok: boolean, detail?: unknown): void {
  checks.push({ name, ok, detail })
  const text = typeof detail === 'string' ? detail : JSON.stringify(detail ?? '')
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}: ${text}`)
}

const root = await mkdtemp(join(tmpdir(), 'raya-verify-system-cli-'))
const repo = createOrganizationRepository(join(root, 'raya.db'))
await repo.open()
const main = repo.getSnapshotBase().mainBot
const proposals = new ProposalService(repo, () => undefined, () => undefined)

const identity: AgentIdentity = {
  botId: main.id,
  botName: main.name,
  role: 'system',
  organizationId: null,
  conversationId: 'main',
  taskId: null,
  dispatcherKind: null
}

const systemBuiltin: BridgeCaller = {
  role: 'system',
  app: { id: 'roy-org', command: 'raya-org', kind: 'builtin' }
}
const systemCustom: BridgeCaller = {
  role: 'system',
  app: { id: 'app-weather', command: 'weather', kind: 'custom' }
}
const workerBuiltin: BridgeCaller = {
  role: 'worker',
  app: { id: 'raya-org', command: 'raya-org', kind: 'builtin' }
}

const modelSettingsStub = {
  getView: () => ({
    defaultProviderId: 'deepseek',
    defaultModelId: 'deepseek-v4',
    overrides: {},
    updatedAt: null,
    boundProviders: [
      {
        providerId: 'deepseek',
        preselected: ['deepseek-v4'],
        name: 'DeepSeek',
        abbr: 'DS',
        keyRequired: true,
        keyConfigured: true,
        available: true,
        preselectedModels: [{ id: 'deepseek-v4', name: 'DeepSeek V4' }],
        models: [{ id: 'deepseek-v4', name: 'DeepSeek V4' }]
      }
    ],
    candidates: [
      {
        providerId: 'deepseek',
        modelId: 'deepseek-v4',
        providerName: 'DeepSeek',
        modelName: 'DeepSeek V4',
        label: 'DeepSeek / DeepSeek V4',
        keyConfigured: true,
        available: true
      }
    ],
    keyConfigured: { deepseek: true },
    defaultAvailable: true,
    customized: true
  })
}

interface RunResult {
  code: number
  stdout: string
  stderr: string
}

async function runCli(
  app: string,
  args: string[],
  options: { decide?: 'confirm' | 'reject'; caller?: BridgeCaller } = {}
): Promise<RunResult> {
  const linkDir = await mkdtemp(join(root, 'link-'))
  await mkdir(join(linkDir, 'requests'), { recursive: true })
  const host = createBridgeHost({
    linkDir,
    caller: options.caller ?? systemBuiltin,
    ctx: { identity, repo, proposals, modelSettings: modelSettingsStub as never }
  })
  host.start()

  const child = spawn(process.execPath, [join('apps', 'builtin', app, 'index.js'), ...args], {
    env: { ...process.env, RAYA_LINK_DIR: linkDir },
    stdio: ['ignore', 'pipe', 'pipe']
  })
  let stdout = ''
  let stderr = ''
  child.stdout.on('data', (chunk: Buffer) => {
    stdout += chunk.toString('utf8')
  })
  child.stderr.on('data', (chunk: Buffer) => {
    stderr += chunk.toString('utf8')
  })

  const decision = setInterval(() => {
    const pending = proposals.getPendingViews().find((view) => view.conversationId === 'main')
    if (!pending) return
    if (options.decide === 'confirm') void proposals.confirm(pending.id)
    if (options.decide === 'reject') void proposals.reject(pending.id)
  }, 80)

  const code = await new Promise<number>((resolve) => {
    child.on('close', (value) => resolve(value ?? -1))
  })
  clearInterval(decision)
  await host.stop()
  return { code, stdout: stdout.trim(), stderr: stderr.trim() }
}

try {
  const help = await runCli('raya-org', ['--help'])
  record('raya-org-help', help.code === 0 && help.stdout.includes('raya-org team create'), help.code)

  // 空库起步：一个团队都没有，list 只说一可读的空文案，不是报错也不摆假数据。
  const teams = await runCli('raya-org', ['team', 'list'])
  record(
    'raya-org-team-list-empty-state',
    teams.code === 0 && teams.stdout.includes('当前没有任何团队。'),
    teams.stdout
  )

  const teamsJson = await runCli('raya-org', ['team', 'list', '--json'])
  const parsedTeams = ((): unknown => {
    try {
      return JSON.parse(teamsJson.stdout)
    } catch {
      // 解析失败就是失败：返回 null 让下面的断言报错，而不是当成空数组混过去。
      return null
    }
  })()
  record(
    'raya-org-team-list-json-is-empty-array',
    teamsJson.code === 0 && Array.isArray(parsedTeams) && parsedTeams.length === 0,
    teamsJson.stdout
  )

  // 没有团队时 default 指向不到任何东西：必须是可读的错误，而不是空指针 / 假团队。
  const defaultWithoutTeams = await runCli('raya-org', ['team', 'show', 'default'])
  record(
    'raya-org-default-alias-without-teams-errors-readably',
    defaultWithoutTeams.code === 1 &&
      defaultWithoutTeams.stderr.includes('还没有任何团队') &&
      defaultWithoutTeams.stderr.includes('default'),
    defaultWithoutTeams.stderr || defaultWithoutTeams.stdout
  )

  const created = await runCli(
    'raya-org',
    ['team', 'create', '--name', '系统命令团队', '--chief', '命令行首席'],
    { decide: 'confirm' }
  )
  record('raya-org-team-create-applied', created.code === 0 && created.stdout.includes('已创建团队'), created)
  record(
    'team-persisted',
    repo.listOrganizations().some((organization) => organization.name === '系统命令团队')
  )

  // 新建团队即当前团队：default 别名回落到它（新的 default 回落语义）。
  const defaultTeam = await runCli('raya-org', ['team', 'show', 'default'])
  record(
    'raya-org-default-alias-falls-back-to-current-team',
    defaultTeam.code === 0 &&
      defaultTeam.stdout.includes('系统命令团队') &&
      defaultTeam.stdout.includes('（当前）'),
    defaultTeam.stdout || defaultTeam.stderr
  )

  const teamsAfterCreate = await runCli('raya-org', ['team', 'list'])
  record(
    'raya-org-team-list-shows-only-created-team',
    teamsAfterCreate.code === 0 &&
      teamsAfterCreate.stdout.includes('系统命令团队') &&
      !teamsAfterCreate.stdout.includes('当前没有任何团队。'),
    teamsAfterCreate.stdout
  )

  const rejected = await runCli('raya-org', ['team', 'delete', '系统命令团队'], { decide: 'reject' })
  record('raya-org-reject-exits-1', rejected.code === 1, rejected.code)
  record(
    'team-untouched-after-reject',
    repo.listOrganizations().some((organization) => organization.name === '系统命令团队')
  )

  const botCreated = await runCli(
    'raya-org',
    ['bot', 'create', '--name', '命令行成员', '--responsibilities', '实现', '--team', '系统命令团队'],
    { decide: 'confirm' }
  )
  record('raya-org-bot-create', botCreated.code === 0, botCreated.stdout)
  record(
    'member-joined-team',
    repo
      .listOrganizations()
      .find((organization) => organization.name === '系统命令团队')
      ?.bots.some((bot) => bot.name === '命令行成员') === true
  )

  const apps = await runCli('raya-apps', ['list'])
  record('raya-apps-list', apps.code === 0, apps.stdout)

  const providers = await runCli('raya-provider', ['list'])
  record(
    'raya-provider-list',
    providers.code === 0 && providers.stdout.includes('deepseek'),
    providers.stdout
  )

  const usage = await runCli('raya-org', ['team', 'create', '--name', 'x'])
  record('usage-error-exits-2', usage.code === 2, usage.stderr)

  const forbidden = await runCli('raya-org', ['team', 'list'], { caller: workerBuiltin })
  record(
    'worker-cannot-query',
    forbidden.code === 1 && forbidden.stderr.includes('不能使用'),
    forbidden.stderr
  )

  const customPropose = await runCli(
    'raya-org',
    ['team', 'create', '--name', '自定义应用团队', '--chief', '伪首席'],
    { caller: systemCustom, decide: 'confirm' }
  )
  record(
    'custom-app-cannot-propose',
    customPropose.code === 1 && customPropose.stderr.includes('只有内置系统命令'),
    customPropose.stderr
  )
  record(
    'custom-app-proposal-not-created',
    !repo.listOrganizations().some((organization) => organization.name === '自定义应用团队')
  )
} finally {
  await repo.close()
  await rm(root, { recursive: true, force: true })
}

const failed = checks.filter((check) => !check.ok)
console.log(`\n${checks.length - failed.length}/${checks.length} passed`)
if (failed.length > 0) {
  console.error(`failed: ${failed.map((check) => check.name).join(', ')}`)
  process.exitCode = 1
}
