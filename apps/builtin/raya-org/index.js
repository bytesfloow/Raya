#!/usr/bin/env node
/**
 * raya-org：团队与成员的系统命令。
 *
 * 所有变更都通过桥提交给运行时，由确认卡片生效；本程序只做参数解析与目标解析，
 * 校验、预览、并发限制、落库全部在运行时里。
 */
const { UsageError, parseArgs, text, texts, has, required, assertKnown } = require('../_shared/args.js')
const { query, propose } = require('../_shared/bridge.js')
const { collectBots, resolveTeam, resolveBot, teamLabel } = require('../_shared/refs.js')

const HELP = `raya-org —— 团队与成员

用法（团队与 bot 都可以用 id 或名称指定）：
  raya-org team list
  raya-org team show <团队>
  raya-org team create --name <名称> [--description <说明>]
                       [--chief <新 Chief 名> [--chief-responsibilities <职责>] | --chief-bot <已有 bot>]
                       [--member <未分配 bot>]...
  raya-org team update <团队> [--name <名称>] [--description <说明>] [--chief <成员 bot>]
                       [--add-member <未分配 bot>]... [--remove-member <成员 bot>]...
  raya-org team copy <团队> --name <新名称>
  raya-org team delete <团队>
  raya-org bot list [--team <团队>]
  raya-org bot create --name <名称> --responsibilities <职责> [--title <头衔>] [--team <团队> | --unassigned]
  raya-org bot update <bot> [--name <名称>] [--title <头衔>] [--responsibilities <职责>]
  raya-org bot move <bot> --to <团队>
  raya-org bot copy <bot> --to <团队> --name <新名称>
  raya-org bot delete <bot> [--reason <原因>]

  raya-org tasks [--team <团队>]

规则：
- 团队必须有且只有一个 Chief；新建团队时用 --chief 或 --chief-bot 指定。
- 变更会生成确认卡片，用户确认后才生效；被拒绝时数据不变。
- 系统管家不是团队成员，不能被移动、复制或删除。
- tasks 只给任务的数量与状态分布，不含任务内容、对话与交付物。
- bot 名称只在团队内唯一：跨团队重名时必须用 id 指定，否则会直接报错。

通用：所有 list / show 支持 --json 输出结构化结果；团队参数可用 id、名称或 default（当前团队）。
退出码：0 生效 / 1 被拒绝或失败 / 2 用法错误。`

function main(argv) {
  const { positional, flags } = parseArgs(argv)
  if (has(flags, 'help') || positional.length === 0) {
    console.log(HELP)
    return 0
  }
  const [group, action, ...rest] = positional
  if (group === 'team') return teamAction(action, rest, flags)
  if (group === 'bot') return botAction(action, rest, flags)
  if (group === 'tasks') return tasksAction(flags)
  throw new UsageError(`未知对象「${group}」：只有 team / bot / tasks。用 --help 看用法。`)
}

function snapshot() {
  return query('org.snapshot', {})
}

function teamAction(action, rest, flags) {
  if (action === 'list') {
    assertKnown(flags, [])
    return listTeams(has(flags, 'json'))
  }
  if (action === 'show') {
    assertKnown(flags, [])
    const ref = rest[0]
    if (!ref) throw new UsageError('用法：raya-org team show <团队>')
    return showTeam(ref, has(flags, 'json'))
  }
  if (action === 'create') {
    assertKnown(flags, ['name', 'description', 'chief', 'chief-title', 'chief-responsibilities', 'chief-bot', 'member'])
    return createTeam(flags)
  }
  if (action === 'update') {
    assertKnown(flags, ['name', 'description', 'chief', 'add-member', 'remove-member'])
    const ref = rest[0]
    if (!ref) throw new UsageError('用法：raya-org team update <团队> [参数]')
    return updateTeam(ref, flags)
  }
  if (action === 'copy') {
    assertKnown(flags, ['name'])
    const ref = rest[0]
    if (!ref) throw new UsageError('用法：raya-org team copy <团队> --name <新名称>')
    const snap = snapshot()
    const organization = resolveTeam(snap, ref)
    return propose('copy_organization', {
      kind: 'copy_organization',
      input: { organizationId: organization.id, name: required(flags, 'name', '新团队名称') }
    }, jsonOpt(flags))
  }
  if (action === 'delete') {
    assertKnown(flags, [])
    const ref = rest[0]
    if (!ref) throw new UsageError('用法：raya-org team delete <团队>')
    const organization = resolveTeam(snapshot(), ref)
    return propose('delete_organization', {
      kind: 'delete_organization',
      input: { organizationId: organization.id }
    }, jsonOpt(flags))
  }
  throw new UsageError(`未知团队子命令「${action || ''}」：list / show / create / update / copy / delete。`)
}

function botAction(action, rest, flags) {
  if (action === 'list') {
    assertKnown(flags, ['team'])
    return listBots(text(flags, 'team'), has(flags, 'json'))
  }
  if (action === 'create') {
    assertKnown(flags, ['name', 'title', 'responsibilities', 'team', 'unassigned'])
    return createBot(flags)
  }
  if (action === 'update') {
    assertKnown(flags, ['name', 'title', 'responsibilities'])
    const ref = rest[0]
    if (!ref) throw new UsageError('用法：raya-org bot update <bot> [参数]')
    const snap = snapshot()
    const bot = resolveBot(snap, ref)
    const input = { botId: bot.id }
    const name = text(flags, 'name')
    const title = text(flags, 'title')
    const responsibilities = text(flags, 'responsibilities')
    if (name !== undefined) input.name = name
    if (title !== undefined) input.title = title
    if (responsibilities !== undefined) input.responsibilities = responsibilities
    if (Object.keys(input).length === 1) {
      throw new UsageError('至少要给一个要修改的字段：--name / --title / --responsibilities。')
    }
    return propose('update_bot', { kind: 'update_bot', input }, jsonOpt(flags))
  }
  if (action === 'move') {
    assertKnown(flags, ['to'])
    const ref = rest[0]
    if (!ref) throw new UsageError('用法：raya-org bot move <bot> --to <团队>')
    const snap = snapshot()
    const bot = resolveBot(snap, ref)
    const target = resolveTeam(snap, required(flags, 'to', '目标团队'))
    return propose('move_member', {
      kind: 'move_member',
      input: { botId: bot.id, toOrganizationId: target.id }
    }, jsonOpt(flags))
  }
  if (action === 'copy') {
    assertKnown(flags, ['to', 'name'])
    const ref = rest[0]
    if (!ref) throw new UsageError('用法：raya-org bot copy <bot> --to <团队> --name <新名称>')
    const snap = snapshot()
    const bot = resolveBot(snap, ref)
    const target = resolveTeam(snap, required(flags, 'to', '目标团队'))
    return propose('copy_member', {
      kind: 'copy_member',
      input: {
        botId: bot.id,
        toOrganizationId: target.id,
        name: required(flags, 'name', '新成员名称')
      }
    }, jsonOpt(flags))
  }
  if (action === 'delete') {
    assertKnown(flags, ['reason'])
    const ref = rest[0]
    if (!ref) throw new UsageError('用法：raya-org bot delete <bot> [--reason <原因>]')
    const bot = resolveBot(snapshot(), ref)
    const input = { botId: bot.id }
    const reason = text(flags, 'reason')
    if (reason) input.reason = reason
    return propose('delete_bot', { kind: 'delete_bot', input }, jsonOpt(flags))
  }
  throw new UsageError(`未知 bot 子命令「${action || ''}」：list / create / update / move / copy / delete。`)
}

function jsonOpt(flags) {
  return { json: has(flags, 'json') }
}

/** 任务概况：只读，只有数量与状态分布。 */
function tasksAction(flags) {
  assertKnown(flags, ['team'])
  const asJson = has(flags, 'json')
  const teamRef = text(flags, 'team')
  const summary = query('task.summary', {})
  const rows = teamRef
    ? summary.organizations.filter((row) => {
        const organization = resolveTeam(snapshot(), teamRef)
        return row.organizationId === organization.id
      })
    : summary.organizations
  const scoped = teamRef
    ? {
        total: rows.reduce((sum, row) => sum + row.total, 0),
        unarchived: rows.reduce((sum, row) => sum + row.unarchived, 0),
        working: rows.reduce((sum, row) => sum + row.working, 0),
        reported: rows.reduce((sum, row) => sum + row.reported, 0),
        failed: rows.reduce((sum, row) => sum + row.failed, 0),
        archived: rows.reduce((sum, row) => sum + row.archived, 0),
        organizations: rows
      }
    : summary
  if (asJson) {
    console.log(JSON.stringify(scoped, null, 2))
    return 0
  }
  if (scoped.total === 0) {
    console.log('当前没有任何任务。')
    return 0
  }
  console.log(
    `任务概况：共 ${scoped.total} 项；未归档 ${scoped.unarchived} 项（进行中 ${scoped.working}、已汇报未归档 ${scoped.reported}、失败未归档 ${scoped.failed}）；已归档 ${scoped.archived} 项。`
  )
  if (teamRef) return 0
  for (const row of scoped.organizations) {
    console.log(
      `- ${row.organizationName}：共 ${row.total} 项，未归档 ${row.unarchived} 项（进行中 ${row.working}、已汇报未归档 ${row.reported}、失败未归档 ${row.failed}），已归档 ${row.archived} 项`
    )
  }
  return 0
}

function listTeams(asJson) {
  const snap = snapshot()
  if (asJson) {
    console.log(
      JSON.stringify(
        snap.organizations.map((organization) => ({
          id: organization.id,
          name: organization.name,
          description: organization.description,
          isDefault: organization.isDefault,
          chief: organization.bots.find((bot) => bot.isChief)?.name ?? null,
          members: organization.bots.filter((bot) => !bot.isChief).map((bot) => bot.name)
        })),
        null,
        2
      )
    )
    return 0
  }
  if (snap.organizations.length === 0) {
    console.log('当前没有任何团队。')
    return 0
  }
  for (const organization of snap.organizations) {
    const chief = organization.bots.find((bot) => bot.isChief)
    const members = organization.bots.filter((bot) => !bot.isChief)
    const currentMark = organization.id === snap.currentOrganizationId ? ' [当前]' : ''
    console.log(
      `- ${organization.name}${currentMark}：Chief ${chief ? chief.name : '（缺失）'}；成员 ${members
        .map((bot) => bot.name)
        .join('、') || '无'}`
    )
  }
  return 0
}

function showTeam(ref, asJson) {
  const snap = snapshot()
  const organization = resolveTeam(snap, ref)
  if (asJson) {
    console.log(
      JSON.stringify(
        {
          id: organization.id,
          name: organization.name,
          description: organization.description,
          isDefault: organization.isDefault,
          bots: organization.bots.map((bot) => ({
            id: bot.id,
            name: bot.name,
            title: bot.title,
            responsibilities: bot.responsibilities,
            isChief: bot.isChief
          }))
        },
        null,
        2
      )
    )
    return 0
  }
  console.log(`团队：${organization.name}${organization.id === snap.currentOrganizationId ? '（当前）' : ''}`)
  if (organization.description) console.log(`说明：${organization.description}`)
  for (const bot of organization.bots) {
    const role = bot.isChief ? 'Chief' : '成员'
    const title = bot.title ? ` · ${bot.title}` : ''
    console.log(`- [${role}] ${bot.name}${title}：${bot.responsibilities || '（无职责说明）'}`)
  }
  return 0
}

function createTeam(flags) {
  const snap = snapshot()
  const input = { name: required(flags, 'name', '团队名称') }
  const description = text(flags, 'description')
  if (description !== undefined) input.description = description
  const chiefBotRef = text(flags, 'chief-bot')
  const chiefName = text(flags, 'chief')
  if (!chiefBotRef && !chiefName) {
    throw new UsageError('新建团队必须指定 Chief：--chief <新 Chief 名> 或 --chief-bot <已有 bot>。')
  }
  if (chiefBotRef && chiefName) {
    throw new UsageError('--chief 与 --chief-bot 只能选一个。')
  }
  if (chiefBotRef) {
    input.existingChiefBotId = resolveBot(snap, chiefBotRef).id
  } else {
    input.newChief = {
      name: chiefName,
      responsibilities: text(flags, 'chief-responsibilities') || '统筹团队工作',
      title: text(flags, 'chief-title')
    }
  }
  const members = texts(flags, 'member').map((ref) => resolveBot(snap, ref).id)
  if (members.length > 0) input.existingMemberBotIds = members
  return propose('create_organization', { kind: 'create_organization', input }, jsonOpt(flags))
}

function updateTeam(ref, flags) {
  const snap = snapshot()
  const organization = resolveTeam(snap, ref)
  const input = { organizationId: organization.id }
  const name = text(flags, 'name')
  const description = text(flags, 'description')
  const chief = text(flags, 'chief')
  const addMembers = texts(flags, 'add-member').map((item) => resolveBot(snap, item).id)
  const removeMembers = texts(flags, 'remove-member').map((item) => {
    const bot = organization.bots.find((candidate) => candidate.name === item || candidate.id === item)
    if (!bot) throw new Error(`「${item}」不是团队「${organization.name}」的成员。`)
    return bot.id
  })
  if (name !== undefined) input.name = name
  if (description !== undefined) input.description = description
  if (chief !== undefined) input.chiefBotId = resolveBot(snap, chief).id
  if (addMembers.length > 0) input.addMemberBotIds = addMembers
  if (removeMembers.length > 0) input.removeMemberBotIds = removeMembers
  if (Object.keys(input).length === 1) {
    throw new UsageError('至少要给一个要修改的字段：--name / --description / --chief / --add-member / --remove-member。')
  }
  return propose('update_organization', { kind: 'update_organization', input }, jsonOpt(flags))
}

function listBots(teamRef, asJson) {
  const snap = snapshot()
  let bots = collectBots(snap)
  if (teamRef) {
    const organization = resolveTeam(snap, teamRef)
    bots = organization.bots
  }
  if (asJson) {
    console.log(
      JSON.stringify(
        bots.map((bot) => ({
          id: bot.id,
          name: bot.name,
          title: bot.title,
          responsibilities: bot.responsibilities,
          isChief: bot.isChief,
          isMain: bot.isMain,
          organizationId: bot.organizationId,
          organization: teamLabel(snap, bot)
        })),
        null,
        2
      )
    )
    return 0
  }
  if (bots.length === 0) {
    console.log('没有匹配的 bot。')
    return 0
  }
  for (const bot of bots) {
    const role = bot.isChief ? 'Chief' : bot.isMain ? '系统管家' : '成员'
    console.log(`- ${bot.name}（${role} · ${teamLabel(snap, bot)}）：${bot.responsibilities || '（无职责说明）'}`)
  }
  return 0
}

function createBot(flags) {
  const snap = snapshot()
  const input = {
    name: required(flags, 'name', 'bot 名称'),
    responsibilities: required(flags, 'responsibilities', '职责说明')
  }
  const title = text(flags, 'title')
  if (title) input.title = title
  const teamRef = text(flags, 'team')
  if (teamRef) {
    input.organizationId = resolveTeam(snap, teamRef).id
  } else if (has(flags, 'unassigned')) {
    input.organizationId = null
  }
  return propose('create_bot', { kind: 'create_bot', input }, jsonOpt(flags))
}

try {
  process.exitCode = main(process.argv.slice(2))
} catch (error) {
  console.error(`错误：${error instanceof Error ? error.message : String(error)}`)
  process.exitCode = error instanceof UsageError && error.usage ? 2 : 1
}
