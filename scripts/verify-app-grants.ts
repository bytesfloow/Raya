/**
 * 工具包按 bot 授权验收。
 *
 * 不启动 Electron、不读写 AppData；使用内存 SQLite，覆盖：
 * - 授权前不出现在提示词目录，授权后只对目标 bot 可见；
 * - 一次替换整组授权，只返回实际变化的 bot；
 * - 撤销保留审计行，重新授权可恢复 active；
 * - 内置工具包只能由系统自动开通给系统管家；
 * - 不存在的 bot / 工具包被拒，删除 bot 会级联清理授权。
 *
 * 运行：
 *   npx esbuild scripts/verify-app-grants.ts --bundle --platform=node --format=esm \
 *     --external:@earendil-works/pi-coding-agent \
 *     --outfile=tmp/verify-app-grants/verify-app-grants.mjs
 *   node tmp/verify-app-grants/verify-app-grants.mjs
 */
import { createOrganizationRepository } from '../src/persistence/index.ts'
import { listAppAdminViews, setAppGrants } from '../src/runtime/apps/service.ts'
import { AppCatalogService, renderAppCatalog } from '../src/runtime/apps/catalog.ts'
import { SystemActionService } from '../src/runtime/organization/actions.ts'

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

function expectRejects(label: string, run: () => unknown, includes: string): void {
  try {
    run()
    ok(label, false, '没有抛出错误')
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    ok(label, message.includes(includes), message)
  }
}

async function expectRejectsAsync(
  label: string,
  run: () => Promise<unknown>,
  includes: string
): Promise<void> {
  try {
    await run()
    ok(label, false, '没有抛出错误')
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    ok(label, message.includes(includes), message)
  }
}

function ids(apps: Array<{ id: string }>): string[] {
  return apps.map((app) => app.id).sort()
}

const CUSTOM_APP_ID = 'demo-tool'

async function main(): Promise<void> {
  const repo = createOrganizationRepository(':memory:')
  await repo.open()

  const mainBot = repo.getSnapshotBase().mainBot
  const botA = repo.createBot({
    name: '测试成员甲',
    responsibilities: '验收工具包授权',
    organizationId: null
  })
  const botB = repo.createBot({
    name: '测试成员乙',
    responsibilities: '验收工具包授权',
    organizationId: null
  })

  const customApp = repo.upsertApp({
    id: CUSTOM_APP_ID,
    command: 'demo_tool',
    name: '演示工具包',
    description: '用于验收按 bot 授权的演示命令。',
    kind: 'custom',
    entry: 'custom:demo-tool',
    version: '1.0.0'
  })
  const builtinApp = repo.upsertApp({
    id: 'raya',
    command: 'raya',
    name: '系统查询',
    description: '内置系统查询命令。',
    kind: 'builtin',
    entry: 'builtin:raya',
    version: '1.0.0'
  })
  const vaultApp = repo.upsertApp({
    id: 'vault',
    command: 'vault',
    name: '保险库',
    description: '内置保险库命令。',
    kind: 'builtin',
    entry: 'builtin:vault',
    version: '1.0.0'
  })

  const catalog = new AppCatalogService(repo)

  // 未授权：任何 bot 的提示词目录都不包含自定义工具包。
  ok('未授权时甲看不到工具包', catalog.listForBot(botA.id).length === 0)
  ok('未授权时乙看不到工具包', catalog.listForBot(botB.id).length === 0)

  // 授权给甲：只影响甲，返回实际新增的 bot。
  const first = setAppGrants(repo, customApp.id, [botA.id])
  ok(
    '首次授权只影响甲',
    JSON.stringify(first.affectedBotIds.sort()) === JSON.stringify([botA.id].sort()),
    JSON.stringify(first.affectedBotIds)
  )
  ok('授权后甲能看到工具包', ids(catalog.listForBot(botA.id)).includes(customApp.id))
  ok('授权后乙仍看不到工具包', !ids(catalog.listForBot(botB.id)).includes(customApp.id))
  const rendered = renderAppCatalog(catalog.listForBot(botA.id))
  ok('提示词目录包含命令名', rendered.includes('demo_tool'), rendered)
  ok('提示词目录包含用途', rendered.includes('用于验收按 bot 授权的演示命令'), rendered)
  const firstView = listAppAdminViews(repo).find((app) => app.id === customApp.id)
  ok('管理视图显示 1 个授权对象', firstView?.activeGrantCount === 1)
  ok(
    '未分配 bot 的授权视图标签为未分配',
    firstView?.activeGrants[0]?.organizationName === '未分配',
    String(firstView?.activeGrants[0]?.organizationName)
  )

  // 同一组重复保存：没有实际变化，不触发会话重建。
  const same = setAppGrants(repo, customApp.id, [botA.id])
  ok('重复保存不产生受影响 bot', same.affectedBotIds.length === 0)

  // 增加乙：只返回乙。
  const addB = setAppGrants(repo, customApp.id, [botA.id, botB.id])
  ok(
    '新增乙只返回乙',
    JSON.stringify(addB.affectedBotIds) === JSON.stringify([botB.id]),
    JSON.stringify(addB.affectedBotIds)
  )
  ok('乙现在也能看到工具包', ids(catalog.listForBot(botB.id)).includes(customApp.id))
  ok(
    '两个 bot 都可见',
    listAppAdminViews(repo).find((app) => app.id === customApp.id)?.activeGrantCount === 2
  )

  // 移除甲：只返回甲，乙保持可见。
  const removeA = setAppGrants(repo, customApp.id, [botB.id])
  ok(
    '移除甲只返回甲',
    JSON.stringify(removeA.affectedBotIds) === JSON.stringify([botA.id]),
    JSON.stringify(removeA.affectedBotIds)
  )
  ok('移除后甲看不到工具包', !ids(catalog.listForBot(botA.id)).includes(customApp.id))
  ok('移除后乙仍能看到工具包', ids(catalog.listForBot(botB.id)).includes(customApp.id))

  // 撤销保留审计行，重新授权时恢复 active。
  const registrations = repo.listAppRegistrations(customApp.id)
  ok(
    '撤销保留 revoked 审计行',
    registrations.some((item) => item.botId === botA.id && item.status === 'revoked')
  )
  ok(
    '乙的授权仍为 active',
    registrations.some((item) => item.botId === botB.id && item.status === 'active')
  )
  const restoreA = setAppGrants(repo, customApp.id, [botA.id, botB.id])
  ok(
    '重新授权甲只返回甲',
    JSON.stringify(restoreA.affectedBotIds) === JSON.stringify([botA.id]),
    JSON.stringify(restoreA.affectedBotIds)
  )
  ok(
    '重新授权后甲恢复 active',
    repo
      .listAppRegistrations(customApp.id)
      .some((item) => item.botId === botA.id && item.status === 'active')
  )

  // 清空授权。
  const clear = setAppGrants(repo, customApp.id, [])
  ok('清空授权返回两个受影响 bot', clear.affectedBotIds.length === 2)
  ok('清空后甲看不到工具包', catalog.listForBot(botA.id).length === 0)
  ok('清空后乙看不到工具包', catalog.listForBot(botB.id).length === 0)

  // 内置工具包固定对系统管家可用，不能通过设置页改授权。
  expectRejects(
    '内置工具包拒绝修改授权',
    () => setAppGrants(repo, builtinApp.id, [botA.id]),
    '内置工具包'
  )
  repo.syncBuiltinAppGrants()
  ok(
    '内置工具包只自动授权给系统管家',
    ids(repo.listEnabledAppsForBot(mainBot.id)).includes(builtinApp.id) &&
      !ids(repo.listEnabledAppsForBot(botA.id)).includes(builtinApp.id)
  )

  // vault 是例外：内置但允许按 bot 配置发现范围，默认仍给系统管家。
  const vaultView = listAppAdminViews(repo).find((app) => app.id === vaultApp.id)
  ok('内置 vault 允许编辑授权', vaultView?.canEditGrants === true)
  ok(
    '内置 raya 仍不允许编辑授权',
    listAppAdminViews(repo).find((app) => app.id === builtinApp.id)?.canEditGrants === false
  )
  setAppGrants(repo, vaultApp.id, [botA.id])
  ok('vault 可授权给团队 bot', ids(catalog.listForBot(botA.id)).includes(vaultApp.id))
  ok(
    'vault 授权替换后系统管家被移除',
    !ids(repo.listEnabledAppsForBot(mainBot.id)).includes(vaultApp.id)
  )
  repo.syncBuiltinAppGrants()
  ok(
    '手动撤销系统管家的 vault 后 sync 不强制恢复',
    !ids(repo.listEnabledAppsForBot(mainBot.id)).includes(vaultApp.id)
  )

  // 系统变更路径也不允许破坏「内置工具包固定给系统管家」的约束。
  const actions = new SystemActionService(
    repo,
    () => undefined,
    () => undefined
  )
  await expectRejectsAsync(
    '内置工具包不能通过系统变更授权给团队 bot',
    () =>
      actions.execute({
        kind: 'grant_app',
        input: { appId: builtinApp.id, botId: botA.id }
      }),
    '内置工具包'
  )
  await expectRejectsAsync(
    '系统管家的内置工具包不能通过系统变更取消',
    () =>
      actions.execute({
        kind: 'revoke_app',
        input: { appId: builtinApp.id, botId: mainBot.id }
      }),
    '不能取消授权'
  )
  await actions.execute({
    kind: 'grant_app',
    input: { appId: vaultApp.id, botId: botB.id }
  })
  ok(
    'vault 可通过系统变更授权给团队 bot',
    ids(repo.listEnabledAppsForBot(botB.id)).includes(vaultApp.id)
  )

  // 不存在的对象被拒。
  expectRejects(
    '不存在的 bot 被拒',
    () => setAppGrants(repo, customApp.id, ['bot-does-not-exist']),
    'bot 不存在'
  )
  expectRejects(
    '不存在的工具包被拒',
    () => setAppGrants(repo, 'app-does-not-exist', [botA.id]),
    '工具包不存在'
  )

  // 删除 bot 级联清理授权。
  setAppGrants(repo, customApp.id, [botA.id, botB.id])
  repo.deleteBot({ botId: botA.id })
  const afterDelete = repo.listAppRegistrations(customApp.id)
  ok(
    '删除 bot 后授权行级联清理',
    !afterDelete.some((item) => item.botId === botA.id)
  )
  ok(
    '删除后乙的授权保留',
    afterDelete.some((item) => item.botId === botB.id && item.status === 'active')
  )

  await repo.close()
  console.log(`\nSUMMARY ${failed === 0 ? 'PASS' : 'FAIL'} passed=${passed} failed=${failed}`)
  if (failed > 0) process.exitCode = 1
}

main().catch((error) => {
  console.error(error)
  console.error('\nSUMMARY FAIL passed=0 failed=1')
  process.exitCode = 1
})
