/**
 * 官方 raya 应用：按领域提供层级子命令。
 *
 * 这是唯一把业务能力暴露给 Agent 的应用；所有写操作仍走现有服务：
 * - 团队 / bot / 模型 / 应用注册 → ProposalService；
 * - 派发 / 汇报 / 归档 / 任务工作区 → ConversationManager。
 */
import type { CreateOrganizationInput, UpdateOrganizationInput } from '../../../shared/organization'
import type { TaskStatus } from '../../../shared/organization'
import {
  CLI_EXIT,
  RayaCliError,
  optionalArrayArg,
  optionalTextArg,
  requireTextArg,
  type CliAppDefinition,
  type CliCommand,
  type ParsedArgs,
  type RayaCliContext
} from '../cli'
import type { TaskToolContext } from '../../tasks/context'
import {
  copyMember,
  copyOrganization,
  createBot,
  createOrganization,
  deleteBot,
  deleteMember,
  deleteOrganization,
  describeCatalog,
  describeOrganizations,
  grantApp,
  moveMember,
  parseJsonArray,
  parseJsonObject,
  proposeModelSettings,
  resolveBot,
  resolveOrganization,
  revokeApp,
  updateBot,
  updateOrganization
} from './raya-admin'
import {
  describeAppForCli,
  listAppsForCli,
  proposeCreateApp,
  proposeUpdateApp,
  runAppSelfTest
} from '../raya-apps'
import type { CustomAppService } from '../custom'

function taskContext(context: RayaCliContext): TaskToolContext {
  const { identity } = context
  if (!identity.organizationId) {
    throw new RayaCliError(
      'identity',
      '当前会话没有团队身份，不能执行任务命令。',
      CLI_EXIT.forbidden
    )
  }
  return {
    conversationId: identity.conversationId,
    organizationId: identity.organizationId,
    botId: identity.botId,
    isChief: identity.role === 'chief',
    currentTaskId: identity.taskId,
    dispatcherKind: identity.dispatcherKind
  }
}

function requireTasks(context: RayaCliContext) {
  if (!context.services.tasks) {
    throw new RayaCliError('internal', '任务服务不可用。', CLI_EXIT.internal)
  }
  return context.services.tasks
}

function requireModelSettings(context: RayaCliContext) {
  if (!context.services.modelSettings) {
    throw new RayaCliError('internal', '模型设置服务不可用。', CLI_EXIT.internal)
  }
  return context.services.modelSettings
}

function requireCustomApps(context: RayaCliContext): CustomAppService {
  if (!context.services.customApps) {
    throw new RayaCliError('internal', '受控应用服务不可用。', CLI_EXIT.internal)
  }
  return context.services.customApps
}

function parseStringArrayArg(args: ParsedArgs, name: string): string[] {
  const raw = optionalTextArg(args, name)
  if (raw === undefined) return []
  const parsed = parseJsonArray(raw, `--${name}`)
  if (!parsed.every((item) => typeof item === 'string')) {
    throw new RayaCliError('usage', `--${name} 必须是字符串数组 JSON。`, CLI_EXIT.usage)
  }
  return parsed as string[]
}

function dataObject(args: ParsedArgs): Record<string, unknown> {
  const raw = optionalTextArg(args, 'data')
  return raw ? parseJsonObject(raw, '--data') : {}
}

function stringField(args: ParsedArgs, data: Record<string, unknown>, name: string): string | undefined {
  const fromArgs = optionalTextArg(args, name)
  if (fromArgs !== undefined) return fromArgs
  const value = data[name]
  return typeof value === 'string' ? value : undefined
}

function teamCreateCommand(repo: SoftwareRepo): CliCommand {
  return {
    path: ['team', 'create'],
    summary: '创建团队（确认后生效）',
    usage: 'raya team create --name <名称> [--description <说明>] [--existing-chief <bot>] [--new-chief <json>] [--new-members <json>] [--existing-members <bot,...>] [--data <json>]',
    description:
      '必须指定 existingChiefBotId 或 newChief 之一。复杂成员结构可用 --new-members 传 JSON 数组，或用 --data 传完整 CreateOrganizationInput。不要配置成员派发边，系统会拒绝。',
    roles: ['main'],
    options: [
      { name: 'name', value: 'string', description: '团队名称；也可以用 --data 提供。' },
      { name: 'description', value: 'string', description: '团队说明。' },
      { name: 'existing-chief', value: 'string', description: '已有未分配 bot 的 id 或名称，用作 Chief。' },
      { name: 'new-chief', value: 'string', description: '新建 Chief 的 JSON，例如 {"name":"Chief","responsibilities":"..."}。' },
      { name: 'new-members', value: 'string', description: '新成员 JSON 数组。' },
      { name: 'existing-members', value: 'array', description: '已有未分配 bot 的 id 或名称，可重复或逗号分隔。' },
      { name: 'data', value: 'string', description: '完整 CreateOrganizationInput JSON；显式 flag 优先。' }
    ],
    async run(context, args) {
      const input = createTeamInputWithRepo(repo, args)
      return createOrganization(repo, context.services.proposals, input, context.signal)
    }
  }
}

/** 与 createTeamInput 相同，但显式接收 repo。 */
function createTeamInputWithRepo(repo: SoftwareRepo, args: ParsedArgs): CreateOrganizationInput {
  const data = dataObject(args)
  const name = stringField(args, data, 'name')
  if (!name?.trim()) {
    throw new RayaCliError('usage', '缺少必填选项 --name（团队名称）。', CLI_EXIT.usage)
  }
  const input: CreateOrganizationInput = {
    name,
    description: stringField(args, data, 'description')
  }
  const existingChief =
    stringField(args, data, 'existingChief') ?? stringField(args, data, 'existingChiefBotId')
  if (existingChief) input.existingChiefBotId = existingChief
  const newChiefRaw = optionalTextArg(args, 'new-chief') ?? data.newChief
  if (newChiefRaw !== undefined) {
    input.newChief =
      typeof newChiefRaw === 'string'
        ? (parseJsonObject(newChiefRaw, '--new-chief') as unknown as CreateOrganizationInput['newChief'])
        : (newChiefRaw as CreateOrganizationInput['newChief'])
  }
  const newMembersRaw = optionalTextArg(args, 'new-members') ?? data.newMembers
  if (newMembersRaw !== undefined) {
    input.newMembers =
      typeof newMembersRaw === 'string'
        ? (parseJsonArray(newMembersRaw, '--new-members') as unknown as CreateOrganizationInput['newMembers'])
        : (newMembersRaw as CreateOrganizationInput['newMembers'])
  }
  const existingMembers = optionalArrayArg(args, 'existing-members')
  if (existingMembers) {
    input.existingMemberBotIds = existingMembers.map((ref) => resolveBot(repo, ref).id)
  } else if (Array.isArray(data.existingMemberBotIds)) {
    input.existingMemberBotIds = data.existingMemberBotIds.map(String)
  }
  return input
}

type SoftwareRepo = RayaCliContext['services']['repo']

function updateTeamInput(repo: SoftwareRepo, args: ParsedArgs): UpdateOrganizationInput {
  const data = dataObject(args)
  const teamRef = stringField(args, data, 'team') ?? optionalTextArg(args, 'team')
  if (!teamRef?.trim()) {
    throw new RayaCliError('usage', '缺少必填选项 --team（团队 id 或名称）。', CLI_EXIT.usage)
  }
  const organization = resolveOrganization(repo, teamRef)
  const input: UpdateOrganizationInput = { organizationId: organization.id }
  const name = stringField(args, data, 'name')
  if (name !== undefined) input.name = name
  const description = stringField(args, data, 'description')
  if (description !== undefined) input.description = description
  const chief = optionalTextArg(args, 'chief') ?? stringField(args, data, 'chief')
  if (chief) input.chiefBotId = resolveBot(repo, chief).id
  const addMembers = optionalArrayArg(args, 'add-members')
  if (addMembers) input.addMemberBotIds = addMembers.map((ref) => resolveBot(repo, ref).id)
  else if (Array.isArray(data.addMemberBotIds)) input.addMemberBotIds = data.addMemberBotIds.map(String)
  const removeMembers = optionalArrayArg(args, 'remove-members')
  if (removeMembers) input.removeMemberBotIds = removeMembers.map((ref) => resolveBot(repo, ref).id)
  else if (Array.isArray(data.removeMemberBotIds)) {
    input.removeMemberBotIds = data.removeMemberBotIds.map(String)
  }
  return input
}

function modelSetInput(args: ParsedArgs): Record<string, unknown> {
  const raw = optionalTextArg(args, 'data')
  let data: Record<string, unknown> = {}
  if (raw) {
    try {
      const parsed = JSON.parse(raw) as unknown
      if (Array.isArray(parsed)) data = { operations: parsed }
      else if (parsed && typeof parsed === 'object') data = parsed as Record<string, unknown>
      else throw new Error('not object')
    } catch {
      throw new RayaCliError('usage', '--data 必须是 JSON 对象或 operations 数组。', CLI_EXIT.usage)
    }
  }
  const operationsRaw = optionalTextArg(args, 'operations')
  if (operationsRaw) data.operations = parseJsonArray(operationsRaw, '--operations')
  return data
}

export function createOfficialRayaApp(repo: SoftwareRepo): CliAppDefinition {
  const commands: CliCommand[] = [
    {
      path: ['state'],
      summary: '读取当前团队、Chief、成员与未分配 bot',
      usage: 'raya state',
      description: '只读。发起团队或 bot 变更前先用它了解现状。',
      roles: ['main'],
      async run() {
        return describeOrganizations(repo)
      }
    },
    {
      path: ['bot', 'list'],
      summary: '列出所有 bot 与所属团队',
      usage: 'raya bot list',
      roles: ['main'],
      async run() {
        return describeOrganizations(repo)
      }
    },
    {
      path: ['bot', 'create'],
      summary: '创建普通 bot（确认后生效）',
      usage: 'raya bot create --name <名称> --responsibilities <职责> [--title <职位>] [--team <团队>] [--unassigned]',
      description:
        '省略 --team 表示放入当前团队；--unassigned 表示创建一个未分配 bot。不能创建 Main bot 或直接创建 Chief，Chief 通过创建 / 修改团队指定。',
      roles: ['main'],
      options: [
        { name: 'name', value: 'string', description: 'bot 名称，团队内唯一。', required: true },
        { name: 'responsibilities', value: 'string', description: '职责说明。', required: true },
        { name: 'title', value: 'string', description: '职位。' },
        { name: 'team', value: 'string', description: '目标团队 id 或名称。' },
        { name: 'unassigned', value: 'boolean', description: '创建为未分配 bot。' }
      ],
      async run(context, args) {
        return createBot(
          repo,
          context.services.proposals,
          {
            name: requireTextArg(args, 'name'),
            title: optionalTextArg(args, 'title'),
            responsibilities: requireTextArg(args, 'responsibilities'),
            team: optionalTextArg(args, 'team'),
            unassigned: args.unassigned === true
          },
          context.signal
        )
      }
    },
    {
      path: ['bot', 'update'],
      summary: '修改普通 bot（确认后生效）',
      usage: 'raya bot update --bot <id|名称> [--name ...] [--title ...] [--responsibilities ...] [--team <团队>|--unassigned]',
      roles: ['main'],
      options: [
        { name: 'bot', value: 'string', description: '要修改的 bot id 或名称。', required: true },
        { name: 'name', value: 'string', description: '新名称。' },
        { name: 'title', value: 'string', description: '新职位。' },
        { name: 'responsibilities', value: 'string', description: '新职责说明。' },
        { name: 'team', value: 'string', description: '新的所属团队 id 或名称；只支持未分配 bot 加入团队。' },
        { name: 'unassigned', value: 'boolean', description: '移出团队。' }
      ],
      async run(context, args) {
        return updateBot(
          repo,
          context.services.proposals,
          {
            bot: requireTextArg(args, 'bot'),
            name: optionalTextArg(args, 'name'),
            title: optionalTextArg(args, 'title'),
            responsibilities: optionalTextArg(args, 'responsibilities'),
            team: optionalTextArg(args, 'team'),
            unassigned: args.unassigned === true
          },
          context.signal
        )
      }
    },
    {
      path: ['bot', 'delete'],
      summary: '删除普通 bot（确认后生效）',
      usage: 'raya bot delete --bot <id|名称> [--reason <原因>]',
      description: '不能删除 Main bot；不能直接删除 Chief，请先通过 raya team update 更换 Chief。',
      roles: ['main'],
      options: [
        { name: 'bot', value: 'string', description: '要删除的 bot id 或名称。', required: true },
        { name: 'reason', value: 'string', description: '删除原因，展示在确认卡片中。' }
      ],
      async run(context, args) {
        return deleteBot(
          repo,
          context.services.proposals,
          { bot: requireTextArg(args, 'bot'), reason: optionalTextArg(args, 'reason') },
          context.signal
        )
      }
    },
    {
      path: ['team', 'list'],
      summary: '列出团队、Chief 与成员',
      usage: 'raya team list',
      roles: ['main'],
      async run() {
        return describeOrganizations(repo)
      }
    },
    teamCreateCommand(repo),
    {
      path: ['team', 'update'],
      summary: '修改团队、Chief 或成员（确认后生效）',
      usage: 'raya team update --team <id|名称> [--name ...] [--description ...] [--chief <bot>] [--add-members <bot,...>] [--remove-members <bot,...>]',
      roles: ['main'],
      options: [
        { name: 'team', value: 'string', description: '要修改的团队 id 或名称。', required: true },
        { name: 'name', value: 'string', description: '新团队名称。' },
        { name: 'description', value: 'string', description: '新团队说明。' },
        { name: 'chief', value: 'string', description: '新 Chief 的 id 或名称，必须是当前团队成员。' },
        { name: 'add-members', value: 'array', description: '加入团队的未分配 bot，可重复或逗号分隔。' },
        { name: 'remove-members', value: 'array', description: '移出团队的普通成员，可重复或逗号分隔。' },
        { name: 'data', value: 'string', description: '完整 UpdateOrganizationInput JSON；显式 flag 优先。' }
      ],
      async run(context, args) {
        return updateOrganization(
          repo,
          context.services.proposals,
          updateTeamInput(repo, args),
          context.signal
        )
      }
    },
    {
      path: ['team', 'copy'],
      summary: '复制整个团队（确认后生效）',
      usage: 'raya team copy --team <id|名称> [--name <新名称>]',
      roles: ['main'],
      options: [
        { name: 'team', value: 'string', description: '要复制的团队 id 或名称。', required: true },
        { name: 'name', value: 'string', description: '新团队名称；默认「原名（副本）」。' }
      ],
      async run(context, args) {
        return copyOrganization(
          repo,
          context.services.proposals,
          { team: requireTextArg(args, 'team'), name: optionalTextArg(args, 'name') },
          context.signal
        )
      }
    },
    {
      path: ['team', 'delete'],
      summary: '删除整个团队（确认后生效）',
      usage: 'raya team delete --team <id|名称>',
      roles: ['main'],
      options: [{ name: 'team', value: 'string', description: '要删除的团队 id 或名称。', required: true }],
      async run(context, args) {
        return deleteOrganization(
          repo,
          context.services.proposals,
          { team: requireTextArg(args, 'team') },
          context.signal
        )
      }
    },
    {
      path: ['team', 'move-member'],
      summary: '把普通成员移动到其他团队（确认后生效）',
      usage: 'raya team move-member --bot <id|名称> --to <团队>',
      roles: ['main'],
      options: [
        { name: 'bot', value: 'string', description: '要移动的普通成员。', required: true },
        { name: 'to', value: 'string', description: '目标团队 id 或名称。', required: true }
      ],
      async run(context, args) {
        return moveMember(
          repo,
          context.services.proposals,
          { bot: requireTextArg(args, 'bot'), to: requireTextArg(args, 'to') },
          context.signal
        )
      }
    },
    {
      path: ['team', 'copy-member'],
      summary: '把普通成员复制到其他团队（确认后生效）',
      usage: 'raya team copy-member --bot <id|名称> --to <团队> --name <新名称>',
      roles: ['main'],
      options: [
        { name: 'bot', value: 'string', description: '要复制的普通成员。', required: true },
        { name: 'to', value: 'string', description: '目标团队 id 或名称。', required: true },
        { name: 'name', value: 'string', description: '新成员名称。', required: true }
      ],
      async run(context, args) {
        return copyMember(
          repo,
          context.services.proposals,
          {
            bot: requireTextArg(args, 'bot'),
            to: requireTextArg(args, 'to'),
            name: requireTextArg(args, 'name')
          },
          context.signal
        )
      }
    },
    {
      path: ['team', 'delete-member'],
      summary: '删除普通成员（确认后生效）',
      usage: 'raya team delete-member --bot <id|名称> [--reason <原因>]',
      description: '有未归档任务时会被自动拒绝；Chief 和 Main bot 不能单独删除。',
      roles: ['main'],
      options: [
        { name: 'bot', value: 'string', description: '要删除的普通成员。', required: true },
        { name: 'reason', value: 'string', description: '删除原因。' }
      ],
      async run(context, args) {
        return deleteMember(
          repo,
          context.services.proposals,
          { bot: requireTextArg(args, 'bot'), reason: optionalTextArg(args, 'reason') },
          context.signal
        )
      }
    },
    {
      path: ['task', 'dispatch'],
      summary: 'Chief 向本团队成员派发任务',
      usage: 'raya task dispatch --to <bot> --title <标题> --instructions <说明> [--append <taskId>]',
      description:
        '只有团队 Chief 可以向本团队任意其他成员派发。任务说明不能为空；默认新开任务会话，只有确实相关时才使用 --append。',
      roles: ['chief'],
      options: [
        { name: 'to', value: 'string', description: '目标 bot 的 id 或团队内唯一名称。', required: true },
        { name: 'title', value: 'string', description: '任务标题。', required: true },
        { name: 'instructions', value: 'string', description: '任务说明。', required: true },
        { name: 'append', value: 'string', description: '可选：追加到已有任务会话的 taskId。' }
      ],
      async run(context, args) {
        const task = await requireTasks(context).dispatchFromCli(taskContext(context), {
          to: requireTextArg(args, 'to'),
          title: requireTextArg(args, 'title'),
          instructions: requireTextArg(args, 'instructions'),
          appendToTaskId: optionalTextArg(args, 'append')
        })
        return {
          taskId: task.id,
          title: task.title,
          executor: task.executorName,
          status: task.status,
          conversationId: task.conversationId
        }
      }
    },
    {
      path: ['task', 'report'],
      summary: '执行者向直接派发者汇报当前任务',
      usage: 'raya task report --summary <汇报正文>',
      description:
        '只适用于由 bot 派发的任务；用户直接派发的任务请在最终回复里汇报，不要调用本命令。',
      roles: ['worker'],
      options: [
        { name: 'summary', value: 'string', description: '给直接派发者的汇报正文。', required: true }
      ],
      async run(context, args) {
        if (context.identity.dispatcherKind !== 'bot') {
          throw new RayaCliError(
            'forbidden',
            '本任务由用户直接派发；请直接在最终回复中向用户汇报，不需要调用汇报命令。',
            CLI_EXIT.forbidden
          )
        }
        const task = await requireTasks(context).reportFromCli(taskContext(context), {
          summary: requireTextArg(args, 'summary')
        })
        return {
          taskId: task.id,
          title: task.title,
          status: task.status,
          dispatcher: task.dispatcherName
        }
      }
    },
    {
      path: ['task', 'list'],
      summary: '查看与你相关的任务与最近汇报',
      usage: 'raya task list [--scope dispatched|executing|all] [--status <状态>]',
      description: 'Chief 默认查看自己派发的任务；执行者默认查看正在执行的任务。',
      roles: ['chief', 'worker'],
      options: [
        {
          name: 'scope',
          value: 'string',
          description: 'dispatched / executing / all；默认按角色决定。'
        },
        {
          name: 'status',
          value: 'string',
          description: 'dispatched / working / reported / archived / failed。'
        }
      ],
      async run(context, args) {
        const scopeRaw =
          optionalTextArg(args, 'scope') ??
          (context.identity.role === 'chief' ? 'dispatched' : 'executing')
        if (!['dispatched', 'executing', 'all'].includes(scopeRaw)) {
          throw new RayaCliError('usage', '--scope 只能是 dispatched / executing / all。', CLI_EXIT.usage)
        }
        const statusRaw = optionalTextArg(args, 'status')
        const statuses = ['dispatched', 'working', 'reported', 'archived', 'failed']
        if (statusRaw && !statuses.includes(statusRaw)) {
          throw new RayaCliError('usage', `--status 只能是 ${statuses.join(' / ')}。`, CLI_EXIT.usage)
        }
        const tasks = requireTasks(context).listFromCli(taskContext(context), {
          scope: scopeRaw as 'dispatched' | 'executing' | 'all',
          status: statusRaw as TaskStatus | undefined
        })
        return { count: tasks.length, tasks }
      }
    },
    {
      path: ['task', 'archive'],
      summary: '归档由你派发的任务',
      usage: 'raya task archive --task <taskId> [--note <备注>]',
      description: '只有该任务的派发者可以归档；归档正文写入 Markdown，SQLite 只保存索引。',
      roles: ['chief'],
      options: [
        { name: 'task', value: 'string', description: '要归档的任务 id。', required: true },
        { name: 'note', value: 'string', description: '可选归档备注。' }
      ],
      async run(context, args) {
        const result = await requireTasks(context).archiveFromCli(taskContext(context), {
          taskId: requireTextArg(args, 'task'),
          note: optionalTextArg(args, 'note')
        })
        return {
          taskId: result.task.id,
          title: result.task.title,
          archiveId: result.archive.id,
          filePath: result.archive.filePath
        }
      }
    },
    {
      path: ['task', 'archives'],
      summary: '列出由你派发的任务归档索引',
      usage: 'raya task archives',
      roles: ['chief'],
      async run(context) {
        const archives = requireTasks(context).listArchivesFromCli(taskContext(context))
        return { count: archives.length, archives }
      }
    },
    {
      path: ['task', 'view-archive'],
      summary: '查看归档正文',
      usage: 'raya task view-archive (--archive <archiveId> | --task <taskId>)',
      roles: ['chief'],
      options: [
        { name: 'archive', value: 'string', description: '归档 id。' },
        { name: 'task', value: 'string', description: '任务 id；与 --archive 二选一。' }
      ],
      async run(context, args) {
        const archiveId = optionalTextArg(args, 'archive')
        const taskId = optionalTextArg(args, 'task')
        if (!archiveId && !taskId) {
          throw new RayaCliError(
            'usage',
            '请提供 --archive 或 --task。',
            CLI_EXIT.usage
          )
        }
        return requireTasks(context).viewArchiveFromCli(taskContext(context), {
          archiveId,
          taskId
        })
      }
    },
    {
      path: ['workspace', 'list'],
      summary: '列出某个可见任务的工作区目录',
      usage: 'raya workspace list --task <taskId> [--path <目录>]',
      description: '只有团队 Chief 可以查看；只能看自己派发或已汇报到本窗口的任务。',
      roles: ['chief'],
      options: [
        { name: 'task', value: 'string', description: '任务 id。', required: true },
        { name: 'path', value: 'string', description: '相对任务工作区根目录的目录路径。' }
      ],
      async run(context, args) {
        return requireTasks(context).listChiefWorkspaceFromCli(
          taskContext(context),
          requireTextArg(args, 'task'),
          optionalTextArg(args, 'path')
        )
      }
    },
    {
      path: ['workspace', 'read'],
      summary: '读取某个可见任务工作区中的文本文件',
      usage: 'raya workspace read --task <taskId> --path <文件> [--offset <行>] [--limit <行>]',
      roles: ['chief'],
      options: [
        { name: 'task', value: 'string', description: '任务 id。', required: true },
        { name: 'path', value: 'string', description: '相对任务工作区根目录的文件路径。', required: true },
        { name: 'offset', value: 'string', description: '从第几行开始，从 1 起算。' },
        { name: 'limit', value: 'string', description: '最多读取多少行。' }
      ],
      async run(context, args) {
        const offset = parsePositiveInt(args, 'offset')
        const limit = parsePositiveInt(args, 'limit')
        return requireTasks(context).readChiefWorkspaceFromCli(
          taskContext(context),
          requireTextArg(args, 'task'),
          requireTextArg(args, 'path'),
          { offset, limit }
        )
      }
    },
    {
      path: ['model', 'catalog'],
      summary: '读取本机 PI 支持的提供商与模型',
      usage: 'raya model catalog',
      roles: ['main'],
      async run(context) {
        return describeCatalog(requireModelSettings(context))
      }
    },
    {
      path: ['model', 'get'],
      summary: '读取当前默认模型与按 bot 覆盖',
      usage: 'raya model get',
      description: '只返回密钥是否已配置的布尔状态，不返回密钥明文。',
      roles: ['main'],
      async run(context) {
        return requireModelSettings(context).describeForBot()
      }
    },
    {
      path: ['model', 'set'],
      summary: '发起供应商与模型设置确认',
      usage: 'raya model set --operations <json> | --data <json>',
      description:
        '优先传 operations 数组。kind 支持 bind_provider / set_preselected / set_default / set_override / save_key / remove_provider；provider / model 可用 id 或显示名，bot 可用 id 或名称。save_key 的 apiKey 传空串表示清除。密钥只在内存中随载荷流转，不会出现在输出、卡片或日志里。',
      roles: ['main'],
      options: [
        { name: 'operations', value: 'string', description: 'ModelSettingsOperation[] JSON。' },
        { name: 'data', value: 'string', description: '完整 ModelSettingsInput JSON，或 operations 数组。' }
      ],
      async run(context, args) {
        const data = modelSetInput(args)
        if (!Array.isArray(data.operations) && Object.keys(data).length === 0) {
          throw new RayaCliError(
            'usage',
            '请通过 --operations 或 --data 提供模型设置。',
            CLI_EXIT.usage
          )
        }
        return proposeModelSettings(
          repo,
          context.services.proposals,
          requireModelSettings(context),
          data,
          context.signal
        )
      }
    },
    {
      path: ['app', 'list'],
      summary: '列出应用与当前 bot 注册关系',
      usage: 'raya app list',
      description:
        '官方 raya 不可删除；自定义应用遵循先有应用再注册给 bot。应用开发 bot 只能查看，不能开通 / 取消 / 删除。',
      roles: ['main', 'app_dev'],
      async run() {
        return {
          apps: listAppsForCli(repo),
          registrations: repo.listAppRegistrations()
        }
      }
    },
    {
      path: ['app', 'show'],
      summary: '查看一个应用及其受控清单',
      usage: 'raya app show --app <id|命令|名称>',
      description: '只读。应用开发 bot 可以查看尚未登记的受控应用清单。',
      roles: ['app_dev'],
      options: [
        { name: 'app', value: 'string', description: '应用 id、命令、名称或受控目录 id。', required: true }
      ],
      async run(context, args) {
        return describeAppForCli(
          repo,
          requireCustomApps(context),
          requireTextArg(args, 'app')
        )
      }
    },
    {
      path: ['app', 'create'],
      summary: '提交自定义应用绑定（确认后生效）',
      usage: 'raya app create --app <应用目录id>',
      description:
        '读取受控目录中的 app.json，先显示名称、命令、用途、入口和新建 / 更新状态；确认后才登记。不会自动给任何 bot 开通。',
      roles: ['app_dev'],
      options: [
        { name: 'app', value: 'string', description: '受控目录中的应用 id。', required: true }
      ],
      async run(context, args) {
        return proposeCreateApp(
          requireCustomApps(context),
          context.services.proposals,
          requireTextArg(args, 'app'),
          context.signal,
          context.identity.conversationId
        )
      }
    },
    {
      path: ['app', 'update'],
      summary: '更新已登记自定义应用（确认后生效）',
      usage: 'raya app update --app <应用目录id>',
      description:
        '读取受控目录中的最新 app.json 并更新登记；不改变已有开通关系，除非之后删除应用。',
      roles: ['app_dev'],
      options: [
        { name: 'app', value: 'string', description: '已登记且位于受控目录中的应用 id。', required: true }
      ],
      async run(context, args) {
        return proposeUpdateApp(
          requireCustomApps(context),
          context.services.proposals,
          requireTextArg(args, 'app'),
          context.signal,
          context.identity.conversationId
        )
      }
    },
    {
      path: ['app', 'test'],
      summary: '在受控运行器里自测自定义 CLI',
      usage: 'raya app test --app <id|命令> [--args <json数组>]',
      description:
        '仅应用开发 bot 可用。直接在受控目录中运行，不要求给其他 bot 开通，也不会写入任何 app_registrations。',
      roles: ['app_dev'],
      options: [
        { name: 'app', value: 'string', description: '应用 id 或命令名。', required: true },
        { name: 'args', value: 'string', description: '传给应用的字符串数组 JSON，例如 ["--help"]。' }
      ],
      async run(context, args) {
        return runAppSelfTest(
          repo,
          requireCustomApps(context),
          requireTextArg(args, 'app'),
          parseStringArrayArg(args, 'args'),
          context.signal
        )
      }
    },
    {
      path: ['app', 'grant'],
      summary: '给指定 bot 开通应用（确认后生效）',
      usage: 'raya app grant --app <id|命令|名称> --bot <id|名称>',
      roles: ['main'],
      options: [
        { name: 'app', value: 'string', description: '应用 id、命令或名称。', required: true },
        { name: 'bot', value: 'string', description: '目标 bot id 或名称。', required: true }
      ],
      async run(context, args) {
        return grantApp(
          repo,
          context.services.proposals,
          { app: requireTextArg(args, 'app'), bot: requireTextArg(args, 'bot') },
          context.signal
        )
      }
    },
    {
      path: ['app', 'revoke'],
      summary: '取消指定 bot 的应用注册（确认后生效）',
      usage: 'raya app revoke --app <id|命令|名称> --bot <id|名称>',
      roles: ['main'],
      options: [
        { name: 'app', value: 'string', description: '应用 id、命令或名称。', required: true },
        { name: 'bot', value: 'string', description: '目标 bot id 或名称。', required: true }
      ],
      async run(context, args) {
        return revokeApp(
          repo,
          context.services.proposals,
          { app: requireTextArg(args, 'app'), bot: requireTextArg(args, 'bot') },
          context.signal
        )
      }
    }
  ]

  return {
    command: 'raya',
    description: 'Raya 官方应用：团队协作、任务与系统管理（子命令按 bot 角色裁剪）。',
    groupDescriptions: {
      bot: '管理普通 bot：查看、创建、修改、删除。',
      team: '管理团队：查看、创建、修改、复制、删除与成员流转。',
      task: '任务链路：派发、汇报、查看、归档。',
      workspace: '只读查看 Chief 有权审阅的任务工作区。',
      model: '供应商与模型设置。',
      app: '应用清单与注册关系；应用开发 bot 可提交绑定 / 更新与自测，Main bot 负责开通 / 取消。'
    },
    commands
  }
}

function parsePositiveInt(args: ParsedArgs, name: string): number | undefined {
  const raw = optionalTextArg(args, name)
  if (raw === undefined) return undefined
  const value = Number(raw)
  if (!Number.isFinite(value) || value <= 0) {
    throw new RayaCliError('usage', `--${name} 必须是正整数。`, CLI_EXIT.usage)
  }
  return Math.floor(value)
}