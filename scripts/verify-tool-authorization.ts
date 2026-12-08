/**
 * 工具授权验收：角色默认 / bot 覆盖 / 恢复默认 / 目录覆盖 / 实际装配过滤。
 *
 * 不启动 Electron，不调用真实模型；使用临时 SQLite。
 * 运行：
 *   npx esbuild scripts/verify-tool-authorization.ts --bundle --platform=node \
 *     --format=esm --packages=external --outfile=tmp/verify-tool-authorization.mjs
 *   node tmp/verify-tool-authorization.mjs
 */
import assert from 'node:assert/strict'
import { mkdir, rm } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { createOrganizationRepository } from '../src/persistence/index.ts'
import { createComputerTools } from '../src/runtime/computer/tools.ts'
import {
  createToolsForRole,
  filterAuthorizedTools
} from '../src/runtime/computer/toolset.ts'
import type { AgentIdentity, AgentServices } from '../src/runtime/agent-tools/support.ts'
import type { ToolCatalogEntry } from '../src/shared/tools.ts'
import { ToolAuthorizationService } from '../src/runtime/tools/authorization.ts'
import {
  TOOL_CATALOG,
  defaultGranted,
  toolNameOf
} from '../src/runtime/tools/catalog.ts'

const BASE = resolve(process.cwd(), 'tmp/verify-tool-authorization/run')
const DB_PATH = join(BASE, 'raya.db')
const WORKSPACE = join(BASE, 'workspace')

let passed = 0
let failed = 0

function ok(name: string, condition: boolean, detail = ''): void {
  if (condition) {
    passed += 1
    console.log(`PASS ${name}${detail ? ` · ${detail}` : ''}`)
    return
  }
  failed += 1
  console.error(`FAIL ${name}${detail ? ` · ${detail}` : ''}`)
}

async function expectRejects(
  name: string,
  run: () => unknown,
  includes: string
): Promise<void> {
  try {
    await run()
    ok(name, false, '没有抛出错误')
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    ok(name, message.includes(includes), message)
  }
}

function grantOf(
  view: ReturnType<ToolAuthorizationService['getView']>,
  botId: string,
  toolId: string
) {
  return view.grants.find((grant) => grant.botId === botId && grant.toolId === toolId)
}

await rm(BASE, { recursive: true, force: true })
await mkdir(BASE, { recursive: true })

const repo = createOrganizationRepository(DB_PATH)
const opened = await repo.open()
assert.equal(opened.status, 'ready', opened.message)

const organization = repo.createOrganization({
  name: '研发组',
  description: '工具授权测试',
  newChief: { name: '研发 Chief', title: '团队负责人', responsibilities: '协调研发' },
  newMembers: [{ name: '研发成员', title: '工程师', responsibilities: '实现功能' }]
})
const chief = organization.bots.find((bot) => bot.isChief)
const worker = organization.bots.find((bot) => !bot.isChief)
assert.ok(chief)
assert.ok(worker)
const mainBot = repo.getSnapshotBase().mainBot

const authorization = new ToolAuthorizationService(repo)
authorization.initialize()
const initial = authorization.getView()

ok(
  'catalog-covers-all-builtins',
  TOOL_CATALOG.length === 28,
  `${TOOL_CATALOG.length} entries`
)
ok(
  'view-includes-main-chief-worker',
  initial.bots.length === 3,
  initial.bots.map((bot) => `${bot.name}:${bot.role}`).join(', ')
)

const mainGrants = initial.grants.filter((grant) => grant.botId === mainBot.id)
const chiefGrants = initial.grants.filter((grant) => grant.botId === chief.id)
const workerGrants = initial.grants.filter((grant) => grant.botId === worker.id)
ok(
  'system-defaults-to-system-manager',
  mainGrants.filter((grant) => grant.granted).length === 22 &&
    grantOf(initial, mainBot.id, 'raya_provider_bind')?.granted === true &&
    grantOf(initial, chief.id, 'raya_provider_bind') === undefined,
  `main=${mainGrants.filter((grant) => grant.granted).length}`
)
ok(
  'chief-defaults',
  chiefGrants.filter((grant) => grant.granted).length === 13 &&
    grantOf(initial, chief.id, 'dispatch_task')?.granted === true &&
    grantOf(initial, chief.id, 'report_task') === undefined,
  `chief=${chiefGrants.filter((grant) => grant.granted).length}`
)
ok(
  'worker-defaults',
  workerGrants.filter((grant) => grant.granted).length === 9 &&
    grantOf(initial, worker.id, 'report_task')?.granted === true &&
    grantOf(initial, worker.id, 'dispatch_task') === undefined,
  `worker=${workerGrants.filter((grant) => grant.granted).length}`
)
ok(
  'organization-tools-system-only',
  grantOf(initial, mainBot.id, 'read_organization')?.granted === true &&
    grantOf(initial, mainBot.id, 'manage_team')?.granted === true &&
    grantOf(initial, mainBot.id, 'manage_member')?.granted === true &&
    grantOf(initial, chief.id, 'manage_team') === undefined &&
    grantOf(initial, worker.id, 'manage_member') === undefined,
  'system=granted chief/worker=hidden'
)
ok(
  'common-tools-default-on',
  grantOf(initial, worker.id, 'read_file')?.granted === true &&
    grantOf(initial, worker.id, 'write_file')?.granted === true &&
    grantOf(initial, worker.id, 'shell')?.granted === true,
  'read_file, write_file, shell'
)

const revoked = authorization.setGrant(worker.id, 'read_file', false)
const revokedGrant = grantOf(revoked, worker.id, 'read_file')
ok(
  'revoke-common-tool-creates-override',
  revokedGrant?.granted === false &&
    revokedGrant?.defaultGranted === true &&
    revokedGrant?.overridden === true,
  JSON.stringify(revokedGrant)
)
ok(
  'revoke-common-tool-affects-only-worker',
  authorization.effectiveGrantedToolIds(worker.id, 'worker').has('read_file') === false &&
    authorization.effectiveGrantedToolIds(chief.id, 'chief').has('read_file') === true,
  'worker=denied chief=granted'
)

const restored = authorization.setGrant(worker.id, 'read_file', true)
ok(
  'restore-default-deletes-override',
  grantOf(restored, worker.id, 'read_file')?.overridden === false &&
    repo.listToolGrants().length === 0,
  `rows=${repo.listToolGrants().length}`
)

repo.setToolGrant('future_removed_tool', worker.id, true)
ok(
  'prune-stale-tool-grants',
  authorization.initialize() === 1 && repo.listToolGrants().length === 0,
  `rows=${repo.listToolGrants().length}`
)

await expectRejects(
  'reject-incompatible-role',
  () => authorization.setGrant(worker.id, 'raya_provider_list', true),
  '不能授权给这个 bot'
)
await expectRejects(
  'reject-unknown-tool',
  () => authorization.setGrant(worker.id, 'not_a_tool', true),
  '该工具不存在'
)
await expectRejects(
  'reject-team-tool-for-chief',
  () => authorization.setGrant(chief.id, 'manage_team', true),
  '不能授权给这个 bot'
)
await expectRejects(
  'reject-member-tool-for-worker',
  () => authorization.setGrant(worker.id, 'manage_member', true),
  '不能授权给这个 bot'
)

const unregistered = { name: 'mystery_tool' }
const computerTools = createComputerTools({
  workspaceDir: WORKSPACE,
  access: 'readwrite'
})
ok(
  'filter-keeps-defaults',
  filterAuthorizedTools(computerTools, 'worker').length === 5,
  `${filterAuthorizedTools(computerTools, 'worker').length}`
)
ok(
  'filter-drops-revoked',
  filterAuthorizedTools(
    computerTools,
    'worker',
    new Set(['write_file', 'edit_file', 'find_files', 'read_image'])
  ).length === 4,
  'read_file revoked'
)
ok(
  'filter-drops-unregistered',
  filterAuthorizedTools([...computerTools, unregistered], 'worker').length === 5,
  'unknown tool skipped'
)
ok(
  'uncommon-default-is-off',
  defaultGranted(
    {
      id: 'future_tool',
      label: '未来工具',
      summary: '',
      category: 'uncommon',
      exposure: 'deferred',
      defaultRoles: [],
      allowedRoles: ['system', 'chief', 'worker']
    },
    'worker'
  ) === false,
  'defaultRoles=[]'
)

const services = {
  repo,
  actions: {} as never,
  modelSettings: {} as never,
  tasks: {} as never,
  vaultRequests: {} as never,
  providerKeys: {} as never
} satisfies AgentServices

const identities: Record<'system' | 'chief' | 'worker', AgentIdentity> = {
  system: {
    botId: mainBot.id,
    botName: mainBot.name,
    role: 'system',
    organizationId: null,
    conversationId: 'main',
    taskId: null,
    dispatcherKind: null
  },
  chief: {
    botId: chief.id,
    botName: chief.name,
    role: 'chief',
    organizationId: organization.id,
    conversationId: 'chief',
    taskId: null,
    dispatcherKind: null
  },
  worker: {
    botId: worker.id,
    botName: worker.name,
    role: 'worker',
    organizationId: organization.id,
    conversationId: 'worker',
    taskId: null,
    dispatcherKind: null
  }
}

const assembled: Record<string, string[]> = {}
const exposureMismatches: string[] = []
for (const role of ['system', 'chief', 'worker'] as const) {
  const tools = await createToolsForRole({
    role,
    workspaceDir: WORKSPACE,
    access: role === 'chief' ? 'readonly' : 'readwrite',
    services,
    identity: identities[role]
  })
  assembled[role] = tools.map((tool) => toolNameOf(tool)).filter((name): name is string => Boolean(name))
  for (const tool of tools) {
    const name = toolNameOf(tool)
    if (!name) continue
    const policy = TOOL_CATALOG.find((entry) => entry.id === name)
    const actual = (tool as { exposure?: string }).exposure ?? 'direct'
    if (policy && policy.exposure !== actual) {
      exposureMismatches.push(`${name}:catalog=${policy.exposure},actual=${actual}`)
    }
  }
}

const catalogIds = new Set(TOOL_CATALOG.map((tool) => tool.id))
const assembledIds = new Set(Object.values(assembled).flat())
ok(
  'assembled-counts-match-defaults',
  assembled.system.length === 22 && assembled.chief.length === 13 && assembled.worker.length === 9,
  `system=${assembled.system.length} chief=${assembled.chief.length} worker=${assembled.worker.length}`
)
ok(
  'organization-tools-assembled-for-system-only',
  assembled.system.includes('read_organization') &&
    assembled.system.includes('manage_team') &&
    assembled.system.includes('manage_member') &&
    !assembled.chief.includes('manage_team') &&
    !assembled.chief.includes('manage_member') &&
    !assembled.worker.includes('manage_team') &&
    !assembled.worker.includes('manage_member'),
  `system=${assembled.system.length} chief=${assembled.chief.length} worker=${assembled.worker.length}`
)
ok(
  'catalog-and-assembly-match',
  assembledIds.size === catalogIds.size &&
    [...assembledIds].every((id) => catalogIds.has(id)),
  `assembled=${assembledIds.size} catalog=${catalogIds.size}`
)
ok(
  'catalog-exposure-matches-definitions',
  exposureMismatches.length === 0,
  exposureMismatches.join(', ') || 'direct/deferred 一致'
)

const filteredWorker = await createToolsForRole({
  role: 'worker',
  workspaceDir: WORKSPACE,
  access: 'readwrite',
  services,
  identity: identities.worker,
  grantedToolIds: new Set(['shell', 'read_tasks', 'report_task', 'vault_list'])
})
ok(
  'create-tools-honors-grant-set',
  filteredWorker.length === 4 &&
    filteredWorker.every((tool) => {
      const name = toolNameOf(tool)
      return name === 'shell' || name === 'read_tasks' || name === 'report_task' || name === 'vault_list'
    }),
  filteredWorker.map((tool) => toolNameOf(tool)).join(', ')
)

// 非常用工具：默认不授权，手动开启后生效，恢复默认后删除覆盖。
const futureTool: ToolCatalogEntry = {
  id: 'future_tool',
  label: '未来工具',
  summary: '用于验证非常用工具的默认关闭与手动授权。',
  category: 'uncommon',
  exposure: 'deferred',
  defaultRoles: [],
  allowedRoles: ['system', 'chief', 'worker']
}
const extendedAuthorization = new ToolAuthorizationService(repo, [...TOOL_CATALOG, futureTool])
const futureInitial = grantOf(extendedAuthorization.getView(), worker.id, 'future_tool')
ok(
  'uncommon-tool-default-off',
  futureInitial?.granted === false && futureInitial?.defaultGranted === false,
  JSON.stringify(futureInitial)
)
const futureGranted = extendedAuthorization.setGrant(worker.id, 'future_tool', true)
ok(
  'uncommon-tool-manual-grant',
  grantOf(futureGranted, worker.id, 'future_tool')?.granted === true &&
    grantOf(futureGranted, worker.id, 'future_tool')?.overridden === true &&
    extendedAuthorization.effectiveGrantedToolIds(worker.id, 'worker').has('future_tool'),
  'granted=true'
)
const futureReset = extendedAuthorization.setGrant(worker.id, 'future_tool', false)
ok(
  'uncommon-tool-reset-to-default',
  grantOf(futureReset, worker.id, 'future_tool')?.overridden === false &&
    repo.listToolGrants().length === 0,
  `rows=${repo.listToolGrants().length}`
)

await repo.close()

console.log(`\nSUMMARY total=${passed + failed} passed=${passed} failed=${failed}`)
if (failed > 0) process.exitCode = 1