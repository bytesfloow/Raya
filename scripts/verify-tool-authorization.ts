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
import type {
  AgentIdentity,
  AgentServices,
  SessionGateway
} from '../src/runtime/agent-tools/support.ts'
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

/** 幕僚长专属的会话工具；成员与系统管家都不该有。 */
const SESSION_TOOL_IDS = ['member_status', 'open_session', 'send_message', 'close_session']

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
  TOOL_CATALOG.length === 26,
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
  chiefGrants.filter((grant) => grant.granted).length === 11 &&
    SESSION_TOOL_IDS.every((id) => grantOf(initial, chief.id, id)?.granted === true) &&
    grantOf(initial, chief.id, 'vault_list')?.granted === true &&
    grantOf(initial, chief.id, 'vault_request') === undefined,
  `chief=${chiefGrants.filter((grant) => grant.granted).length}`
)
ok(
  'worker-defaults',
  workerGrants.filter((grant) => grant.granted).length === 6 &&
    SESSION_TOOL_IDS.every((id) => grantOf(initial, worker.id, id) === undefined) &&
    grantOf(initial, worker.id, 'vault_list') === undefined &&
    grantOf(initial, worker.id, 'vault_request') === undefined,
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
  workingDir: WORKSPACE,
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

// 幕僚长装配会话工具需要注入会话网关；本脚本只验证工具装配，不真正开会话。
const sessionsGateway = {
  memberStatus: async () => ({ memberId: '', memberName: '', busy: false, sessions: [] }),
  openSession: async () => {
    throw new Error('verify-tool-authorization 不调用会话服务。')
  },
  sendMessage: async () => {
    throw new Error('verify-tool-authorization 不调用会话服务。')
  },
  closeSession: async () => {
    throw new Error('verify-tool-authorization 不调用会话服务。')
  }
} satisfies SessionGateway

const services = {
  repo,
  actions: {} as never,
  modelSettings: {} as never,
  sessions: sessionsGateway,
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
    sessionId: null
  },
  chief: {
    botId: chief.id,
    botName: chief.name,
    role: 'chief',
    organizationId: organization.id,
    conversationId: `chief:${organization.id}`,
    sessionId: null
  },
  worker: {
    botId: worker.id,
    botName: worker.name,
    role: 'worker',
    organizationId: organization.id,
    conversationId: 'session:session-1',
    sessionId: 'session-1'
  }
}

const assembled: Record<string, string[]> = {}
const exposureMismatches: string[] = []
for (const role of ['system', 'chief', 'worker'] as const) {
  const tools = await createToolsForRole({
    role,
    workingDir: WORKSPACE,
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
  assembled.system.length === 22 && assembled.chief.length === 11 && assembled.worker.length === 6,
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

// 授权集合里带了成员角色不允许的工具：vault_list 与 open_session 必须被丢掉。
const filteredWorker = await createToolsForRole({
  role: 'worker',
  workingDir: WORKSPACE,
  access: 'readwrite',
  services,
  identity: identities.worker,
  grantedToolIds: new Set(['shell', 'read_file', 'edit_file', 'vault_list', 'open_session'])
})
const filteredWorkerNames = filteredWorker.map((tool) => toolNameOf(tool))
ok(
  'create-tools-honors-grant-set',
  filteredWorker.length === 3 &&
    filteredWorkerNames.every((name) => name === 'shell' || name === 'read_file' || name === 'edit_file'),
  filteredWorkerNames.join(', ')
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