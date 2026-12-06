/**
 * 保险库写入语义验收：直接跑 VaultService，不启动 Electron。
 *
 * 用 electron-safe-storage-stub 替代 DPAPI，只验证业务规则：
 * - 新建条目：自动授权发起 bot、启用、值可解析；
 * - 已有条目：rotate=false 拒绝覆盖，rotate=true 更新值并保留原授权；
 * - 停用条目：补值后自动启用；
 * - 未授权 / 空值 / 重名被拒；
 * - 落盘文件不包含明文。
 *
 * 运行：
 *   npx esbuild scripts/verify-vault-service.ts --bundle --platform=node \
 *     --format=esm --alias:electron=./scripts/tools/electron-safe-storage-stub.js \
 *     --outfile=tmp/verify-vault-service/run.mjs
 *   node tmp/verify-vault-service/run.mjs
 */
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { VaultService } from '../src/main/vault-service.ts'

let passed = 0
let failed = 0

function ok(name: string, condition: boolean, detail = ''): void {
  if (condition) {
    passed += 1
    console.log(`PASS ${name}${detail ? `：${detail}` : ''}`)
    return
  }
  failed += 1
  console.error(`FAIL ${name}${detail ? `：${detail}` : ''}`)
}

async function expectRejects(
  name: string,
  run: () => Promise<unknown>,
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

const root = await mkdtemp(join(tmpdir(), 'raya-vault-service-'))
const vaultPath = join(root, 'raya-vault.json')
const botA = { botId: 'bot-a', organizationId: 'org-1' }
const botB = { botId: 'bot-b', organizationId: 'org-2' }

try {
  const service = await VaultService.open(vaultPath)

  const missing = service.inspectForAgent(botA, 'NEW_KEY')
  ok(
    '缺失条目检查',
    missing.exists === false && missing.usable === false,
    JSON.stringify(missing)
  )

  const created = await service.applyAgentRequest({
    identity: botA,
    name: 'new_key',
    description: '调用新服务',
    value: 'secret-new-value',
    rotate: false
  })
  ok('新建条目成功', created.created === true && created.name === 'NEW_KEY', created)

  const createdEntry = service
    .listView()
    .entries.find((entry) => entry.name === 'NEW_KEY')
  ok(
    '新建后启用并授权发起 bot',
    createdEntry?.enabled === true &&
      createdEntry.grants.some((grant) => grant.type === 'bot' && grant.id === 'bot-a'),
    createdEntry?.grants
  )

  const fileText = await readFile(vaultPath, 'utf8')
  ok('落盘文件不含明文', !fileText.includes('secret-new-value'))

  const inspection = service.inspectForAgent(botA, 'NEW_KEY')
  ok(
    '发起 bot 检查为可用',
    inspection.exists === true &&
      inspection.enabled === true &&
      inspection.hasValue === true &&
      inspection.usable === true,
    inspection
  )

  const values = service.resolveForAgent(botA, ['NEW_KEY'], 'main')
  ok('发起 bot 能解析值', values.NEW_KEY === 'secret-new-value')

  const list = service.listForAgent(botA)
  ok('listForAgent 包含新条目', list.some((entry) => entry.name === 'NEW_KEY'), list)

  try {
    service.resolveForAgent(botB, ['NEW_KEY'], 'chief:other')
    ok('未授权 bot 不能解析', false, '没有抛出错误')
  } catch (error) {
    ok(
      '未授权 bot 不能解析',
      error instanceof Error && error.message.includes('没有使用保险库条目'),
      error instanceof Error ? error.message : String(error)
    )
  }

  await expectRejects(
    '已有可用条目拒绝无 rotate',
    () =>
      service.applyAgentRequest({
        identity: botA,
        name: 'NEW_KEY',
        description: '重复',
        value: 'should-not-replace',
        rotate: false
      }),
    '当前可用'
  )
  ok(
    '拒绝覆盖后旧值保持不变',
    service.resolveForAgent(botA, ['NEW_KEY'], 'main').NEW_KEY === 'secret-new-value'
  )

  const rotated = await service.applyAgentRequest({
    identity: botA,
    name: 'NEW_KEY',
    description: '不会覆盖原描述',
    value: 'secret-rotated-value',
    rotate: true
  })
  ok('rotate 更新值', rotated.created === false)
  const rotatedEntry = service
    .listView()
    .entries.find((entry) => entry.name === 'NEW_KEY')
  ok(
    'rotate 保留原描述与授权',
    rotatedEntry?.description === '调用新服务' &&
      rotatedEntry.grants.some((grant) => grant.type === 'bot' && grant.id === 'bot-a'),
    rotatedEntry
  )
  ok(
    'rotate 后新值生效',
    service.resolveForAgent(botA, ['NEW_KEY'], 'main').NEW_KEY === 'secret-rotated-value'
  )

  await service.create({
    name: 'TEAM_KEY',
    description: '团队密钥',
    value: 'team-value',
    grants: [{ type: 'organization', id: 'org-1' }],
    enabled: true
  })
  const teamRotated = await service.applyAgentRequest({
    identity: botA,
    name: 'TEAM_KEY',
    description: '补授权',
    value: 'team-rotated',
    rotate: true
  })
  ok('团队条目可被 rotate', teamRotated.created === false)
  const teamEntry = service.listView().entries.find((entry) => entry.name === 'TEAM_KEY')
  ok(
    'rotate 保留团队授权并补发起 bot',
    teamEntry?.grants.some((grant) => grant.type === 'organization' && grant.id === 'org-1') ===
      true &&
      teamEntry.grants.some((grant) => grant.type === 'bot' && grant.id === 'bot-a') === true,
    teamEntry?.grants
  )

  await service.create({
    name: 'DISABLED_KEY',
    description: '停用条目',
    value: 'disabled-old',
    grants: [{ type: 'bot', id: 'bot-b' }],
    enabled: false
  })
  await service.applyAgentRequest({
    identity: botA,
    name: 'DISABLED_KEY',
    description: '提交后启用',
    value: 'disabled-new',
    rotate: false
  })
  const disabledEntry = service
    .listView()
    .entries.find((entry) => entry.name === 'DISABLED_KEY')
  ok(
    '停用条目补值后自动启用并授权',
    disabledEntry?.enabled === true &&
      disabledEntry.grants.some((grant) => grant.type === 'bot' && grant.id === 'bot-b') &&
      disabledEntry.grants.some((grant) => grant.type === 'bot' && grant.id === 'bot-a'),
    disabledEntry
  )

  await expectRejects(
    '空密钥值被拒',
    () =>
      service.applyAgentRequest({
        identity: botA,
        name: 'EMPTY_KEY',
        description: '空值',
        value: '',
        rotate: false
      }),
    '不能为空'
  )
  await expectRejects(
    '重名 create 被拒',
    () =>
      service.create({
        name: 'NEW_KEY',
        description: '重复',
        value: 'x',
        grants: [],
        enabled: true
      }),
    '已经有名为'
  )

  await service.flush()
  const finalText = await readFile(vaultPath, 'utf8')
  ok(
    '最终文件不含任何明文',
    !finalText.includes('secret-rotated-value') &&
      !finalText.includes('team-rotated') &&
      !finalText.includes('disabled-new')
  )
} finally {
  await rm(root, { recursive: true, force: true })
}

console.log(`\nSUMMARY ${failed === 0 ? 'PASS' : 'FAIL'} passed=${passed} failed=${failed}`)
if (failed > 0) process.exitCode = 1
