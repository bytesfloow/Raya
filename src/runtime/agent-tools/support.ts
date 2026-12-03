/**
 * 工具层共用的身份、服务契约与目标解析。
 *
 * 身份由运行时按会话注入，模型只能传业务参数，不能改这里的字段。
 * bot / 团队 / 应用统一按 id 或名称解析；解析失败抛出带错误码的异常，
 * 由各工具的结果层转成可读文本。
 */
import type {
  ArchiveDetail,
  ArchiveView,
  BotRecord,
  OrganizationView,
  TaskRecord,
  TaskStatus
} from '../../shared/organization'
import type { WorkspaceFileResult, WorkspaceListResult } from '../../shared/workspace'
import type { AppRecord } from '../../shared/apps'
import { APP_DEV_BOT_ID } from '../../shared/apps'
import type { OrganizationRepository } from '../../persistence'
import type { ModelSettingsService } from '../settings/model-settings'
import type { ProposalService } from '../organization/proposals'
import type { TaskToolContext } from '../tasks/context'
import type { CustomAppService } from '../apps/custom'
import { ToolArgumentError } from './result'

export type AgentRole = 'system' | 'chief' | 'worker' | 'app_dev'

/**
 * 工具装配层唯一的角色推导实现：输入是 bot 记录，输出是 AgentRole。
 * 系统管家（is_main）与「应用开发」是独立 bot，先特判；其余按是否 Chief 区分。
 */
export function agentRoleForBot(bot: BotRecord): AgentRole {
  if (bot.isMain) return 'system'
  if (bot.id === APP_DEV_BOT_ID) return 'app_dev'
  return bot.isChief ? 'chief' : 'worker'
}

/** 团队内除 Chief 以外的成员：只有他们向上汇报。 */
export function isTeamMemberRole(role: AgentRole): boolean {
  return role === 'worker'
}

export interface AgentIdentity {
  botId: string
  botName: string
  role: AgentRole
  organizationId: string | null
  conversationId: string
  taskId: string | null
  dispatcherKind: 'user' | 'bot' | null
}

export interface TaskListItem extends TaskRecord {
  latestReport?: string
}

/** 任务工具需要的运行时能力；写入路径仍是 ConversationManager / TaskStoreService。 */
export interface TaskGateway {
  dispatchTask(context: TaskToolContext, input: {
    to: string
    title: string
    instructions: string
    appendToTaskId?: string
  }): Promise<TaskRecord>
  reportTask(context: TaskToolContext, input: { summary: string }): Promise<TaskRecord>
  listTasks(
    context: TaskToolContext,
    options: { scope: 'dispatched' | 'executing' | 'all'; status?: TaskStatus }
  ): TaskListItem[]
  archiveTask(
    context: TaskToolContext,
    input: { taskId: string; note?: string }
  ): Promise<{ task: TaskRecord; archive: ArchiveView | { id: string; filePath: string } }>
  viewArchive(
    context: TaskToolContext,
    input: { archiveId?: string; taskId?: string }
  ): Promise<ArchiveDetail>
  listArchives(context: TaskToolContext): ArchiveView[]
  listTaskWorkspace(
    context: TaskToolContext,
    taskId: string,
    path?: string
  ): Promise<WorkspaceListResult>
  readTaskWorkspace(
    context: TaskToolContext,
    taskId: string,
    path: string,
    options?: { offset?: number; limit?: number }
  ): Promise<WorkspaceFileResult>
}

/** 运行时注入给工具的服务集合；只包一层既有服务，不另建写入路径。 */
export interface AgentServices {
  repo: OrganizationRepository
  proposals: ProposalService
  modelSettings?: ModelSettingsService
  tasks?: TaskGateway
  /** 受控应用目录服务：扫描目录、登记应用、生成命令入口。 */
  customApps?: CustomAppService
  /** 应用命令入口目录；shell 工具把它拼在 PATH 最前面。 */
  appBinDir?: string
  /** 执行命令前把新建 / 删除的应用同步成命令入口。 */
  syncApps?: () => Promise<void>
}

/** 目标不存在或不允许操作；code 会出现在工具结果的 details.error 里。 */
export class LookupError extends Error {
  readonly code: 'not_found' | 'forbidden'

  constructor(code: 'not_found' | 'forbidden', message: string) {
    super(message)
    this.name = 'LookupError'
    this.code = code
  }
}

export function allBots(repo: OrganizationRepository): BotRecord[] {
  const base = repo.getSnapshotBase()
  return [
    base.mainBot,
    base.appDevBot,
    ...base.unassignedBots,
    ...base.organizations.flatMap((organization) => organization.bots)
  ]
}

export function resolveBot(repo: OrganizationRepository, ref: string): BotRecord {
  const text = (ref ?? '').trim()
  if (!text) throw new ToolArgumentError('请指明 bot（id 或名称）。')
  const bot = allBots(repo).find((item) => item.id === text || item.name === text)
  if (!bot) throw new LookupError('not_found', `找不到 bot「${text}」。`)
  return bot
}

/** 系统内置 bot（系统管家 / 应用开发）不能移动、复制或删除。 */
export function resolveManageableMember(repo: OrganizationRepository, ref: string): BotRecord {
  const bot = resolveBot(repo, ref)
  if (bot.isMain) {
    throw new LookupError('forbidden', `「${bot.name}」是系统管家，不属于任何团队，不能移动、复制或删除。`)
  }
  if (bot.id === APP_DEV_BOT_ID) {
    throw new LookupError('forbidden', '「应用开发」是系统内置 bot，不能移动、复制或删除。')
  }
  if (bot.isChief) {
    throw new LookupError(
      'forbidden',
      `「${bot.name}」是 Chief，不能单独移动、复制或删除；只能复制或删除整个团队。`
    )
  }
  return bot
}

export function resolveOrganization(repo: OrganizationRepository, ref: string): OrganizationView {
  const text = (ref ?? '').trim()
  if (!text) throw new ToolArgumentError('请指明团队（id 或名称）。')
  const organization = repo
    .listOrganizations()
    .find((item) => item.id === text || item.name === text)
  if (!organization) throw new LookupError('not_found', `找不到团队「${text}」。`)
  return organization
}

export function resolveAppRef(repo: OrganizationRepository, ref: string): AppRecord {
  const text = (ref ?? '').trim()
  if (!text) throw new ToolArgumentError('请指明应用（id、命令或名称）。')
  const app =
    repo.getApp(text) ??
    repo.getAppByCommand(text) ??
    repo.listApps().find((item) => item.name === text) ??
    null
  if (!app) throw new LookupError('not_found', `找不到应用「${text}」。`)
  return app
}