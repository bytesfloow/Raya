#!/usr/bin/env node
/**
 * raya-apps：应用清单与开通关系。
 *
 * 只读走 query('app.list')；开通 / 取消走确认卡片。
 * 不提供创建与删除：应用目录即事实，删除只在设置页做。
 */
const { UsageError, parseArgs, text, has, required, assertKnown } = require('../_shared/args.js')
const { query, propose } = require('../_shared/bridge.js')
const { resolveBot } = require('../_shared/refs.js')

const HELP = `raya-apps —— 应用与开通关系

用法：
  raya-apps list [--bot <bot>]
  raya-apps show <应用>
  raya-apps grant <应用> --bot <bot>
  raya-apps revoke <应用> --bot <bot>

说明：
- 应用可以按命令名、名称或 id 指定；bot 可以按名称或 id 指定。
- 开通只决定该 bot 在系统提示词里能看到哪些应用，不改变命令本身的可用性。
- 开通与取消都会生成确认卡片；内置应用不可删除，自定义应用的删除在设置页。
- 新增应用请让「应用开发」在受控目录里写程序，目录出现合法 app.json 即自动登记。

通用：list / show 支持 --json 输出结构化结果。
退出码：0 生效 / 1 被拒绝或失败 / 2 用法错误。`

function main(argv) {
  const { positional, flags } = parseArgs(argv)
  if (has(flags, 'help') || positional.length === 0) {
    console.log(HELP)
    return 0
  }
  const [action, ...rest] = positional
  if (action === 'list') {
    assertKnown(flags, ['bot'])
    return listApps(text(flags, 'bot'), has(flags, 'json'))
  }
  if (action === 'show') {
    assertKnown(flags, [])
    return showApp(rest[0], has(flags, 'json'))
  }
  if (action === 'grant' || action === 'revoke') {
    assertKnown(flags, ['bot'])
    const appRef = rest[0]
    if (!appRef) throw new UsageError(`用法：raya-apps ${action} <应用> --bot <bot>`)
    const bot = resolveBot(query('org.snapshot', {}), required(flags, 'bot', '目标 bot'))
    return propose(action === 'grant' ? 'grant_app' : 'revoke_app', {
      kind: action === 'grant' ? 'grant_app' : 'revoke_app',
      input: { appId: appRef, botId: bot.id }
    }, { json: has(flags, 'json') })
  }
  throw new UsageError(`未知子命令「${action}」：list / show / grant / revoke。`)
}

function apps() {
  return query('app.list', {})
}

function findApp(ref) {
  const list = apps()
  const matches = list.filter(
    (app) => app.command === ref || app.name === ref || app.id === ref
  )
  if (matches.length === 0) {
    throw new Error(`找不到应用「${ref}」。现有应用：${list.map((app) => app.command).join('、') || '无'}。`)
  }
  return matches[0]
}

function kindLabel(kind) {
  return kind === 'builtin' ? '内置' : '自定义'
}

function listApps(botRef, asJson) {
  const list = apps()
  let bot = null
  if (botRef) bot = resolveBot(query('org.snapshot', {}), botRef)
  if (asJson) {
    console.log(
      JSON.stringify(
        list.map((app) => ({
          id: app.id,
          command: app.command,
          name: app.name,
          description: app.description,
          kind: app.kind,
          status: app.status,
          canDelete: app.canDelete,
          revocationCount: app.revocationCount,
          grants: app.activeGrants.map((grant) => ({
            botId: grant.botId,
            botName: grant.botName,
            organizationName: grant.organizationName
          })),
          ...(bot
            ? { grantedToQueriedBot: app.activeGrants.some((grant) => grant.botId === bot.id) }
            : {})
        })),
        null,
        2
      )
    )
    return 0
  }
  if (list.length === 0) {
    console.log('当前没有登记任何应用。')
    return 0
  }
  for (const app of list) {
    const grants = app.activeGrants.map((grant) => grant.botName)
    const state = app.status === 'active' ? '' : '（已停用）'
    if (bot) {
      const open = app.activeGrants.some((grant) => grant.botId === bot.id)
      console.log(`- ${app.command} [${kindLabel(app.kind)}]${state}：${open ? '已开通' : '未开通'}给 ${bot.name}`)
      continue
    }
    console.log(
      `- ${app.command} [${kindLabel(app.kind)}]${state}：${app.description}；已开通 ${
        grants.length > 0 ? grants.join('、') : '无'
      }`
    )
  }
  return 0
}

function showApp(ref, asJson) {
  if (!ref) throw new UsageError('用法：raya-apps show <应用>')
  const app = findApp(ref)
  if (asJson) {
    console.log(
      JSON.stringify(
        {
          id: app.id,
          command: app.command,
          name: app.name,
          description: app.description,
          kind: app.kind,
          status: app.status,
          canDelete: app.canDelete,
          revocationCount: app.revocationCount,
          grants: app.activeGrants.map((grant) => ({
            botId: grant.botId,
            botName: grant.botName,
            organizationName: grant.organizationName
          }))
        },
        null,
        2
      )
    )
    return 0
  }
  console.log(`应用：${app.name}（命令 ${app.command}）`)
  console.log(`类型：${kindLabel(app.kind)}${app.canDelete ? '' : '（不可删除）'}`)
  console.log(`用途：${app.description}`)
  const grants = app.activeGrants
  console.log(
    `已开通：${grants.length > 0 ? grants.map((grant) => `${grant.botName}${grant.organizationName ? `（${grant.organizationName}）` : ''}`).join('、') : '无'}`
  )
  if (app.revocationCount > 0) console.log(`历史撤销：${app.revocationCount} 次`)
  return 0
}

try {
  process.exitCode = main(process.argv.slice(2))
} catch (error) {
  console.error(`错误：${error instanceof Error ? error.message : String(error)}`)
  process.exitCode = error instanceof UsageError && error.usage ? 2 : 1
}
