/**
 * 工具层共用的身份、服务契约与目标解析。
 *
 * 身份由运行时按会话注入，模型只能传业务参数，不能改这里的字段。
 * bot / 团队统一按 id 或名称解析；解析失败抛出带错误码的异常，
 * 由各工具的结果层转成可读文本。
 */
import type {
  ArchiveView,
  BotRecord,
  OrganizationView,
  SessionRecord
} from '../../shared/organization'
import type { OrganizationRepository } from '../../persistence'
import type { ModelSettingsService } from '../settings/model-settings'
import type { SystemActionService } from '../organization/actions'
import type { SkillService } from '../skills/service'
import type { ToolAuthorizationService } from '../tools/authorization'
import type { SessionToolContext } from '../sessions/context'
import type { VaultRequestBroker } from '../vault/request-broker'
import type { ProviderKeyRequestBroker } from '../provider-keys/request-broker'
import { ToolArgumentError } from './result'

export type AgentRole = 'system' | 'chief' | 'worker'

/**
 * 工具装配层唯一的角色推导实现：输入是 bot 记录，输出是 AgentRole。
 * 系统管家（is_main）是独立 bot，先特判；其余按是否幕僚长区分。
 */
export function agentRoleForBot(bot: BotRecord): AgentRole {
  if (bot.isMain) return 'system'
  return bot.isChief ? 'chief' : 'worker'
}

/** 团队内除幕僚长以外的成员。 */
export function isTeamMemberRole(role: AgentRole): boolean {
  return role === 'worker'
}

export interface AgentIdentity {
  botId: string
  botName: string
  role: AgentRole
  organizationId: string | null
  conversationId: string
  /** 当前会话所属的成员会话 id；幕僚长 / 系统管家会话为 null。 */
  sessionId: string | null
}

/** 成员状态里的一条未关闭会话。 */
export interface MemberSessionStatusItem {
  sessionId: string
  /** 任务标题。 */
  title: string
  /** 已完成的轮次：幕僚长发一条消息、成员完成一次回复算一轮。 */
  rounds: number
  /** 这条会话此刻是否正在生成。 */
  busy: boolean
  /** 最新回复摘要（100 字以内，超出用省略号）。 */
  latestReply: string
  /** 这条会话最近一轮调用过的工具名。 */
  tools: string[]
}

export interface MemberStatusResult {
  memberId: string
  memberName: string
  /** 任意一条会话正在生成即为忙碌。 */
  busy: boolean
  /** 未关闭的会话，逐条列出；没有则为空数组。 */
  sessions: MemberSessionStatusItem[]
}

/** 会话工具需要的运行时能力；写入路径仍是 ConversationManager / SessionStoreService。 */
export interface SessionGateway {
  memberStatus(context: SessionToolContext, input: { member: string }): Promise<MemberStatusResult>
  openSession(
    context: SessionToolContext,
    input: { member: string; title: string; instructions: string }
  ): Promise<SessionRecord>
  sendMessage(
    context: SessionToolContext,
    input: { sessionId: string; message: string; interrupt?: boolean }
  ): Promise<{ session: SessionRecord; queued: boolean; interrupted: boolean }>
  closeSession(
    context: SessionToolContext,
    input: { sessionId: string; note?: string }
  ): Promise<{ session: SessionRecord; archive: ArchiveView }>
}

/** 运行时注入给工具的服务集合；只包一层既有服务，不另建写入路径。 */
export interface AgentServices {
  repo: OrganizationRepository
  actions: SystemActionService
  modelSettings?: ModelSettingsService
  /** 幕僚长的会话工具；成员不装配会话工具。 */
  sessions?: SessionGateway
  /** 成员工具授权；系统管家的成员管理工具用它读取和写入工具集。 */
  toolAuthorization?: ToolAuthorizationService
  /** 成员技能可见性；系统管家的成员管理工具用它读取和写入技能集。 */
  skills?: SkillService
  /** 保险库填写请求 broker；系统 / 幕僚长的 vault 工具共用。 */
  vaultRequests?: VaultRequestBroker
  /** 供应商密钥卡片 broker；只有系统管理工具会用到。 */
  providerKeys?: ProviderKeyRequestBroker
  /** 文件工具一律拒绝访问的路径：数据库、密钥 / 保险库文件。 */
  protectedPaths?: string[]
  /** 可读但不可写的路径：内置 / 用户技能目录。 */
  readOnlyPaths?: string[]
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

/** 系统管家不能移动、复制或删除。 */
export function resolveManageableMember(repo: OrganizationRepository, ref: string): BotRecord {
  const bot = resolveBot(repo, ref)
  if (bot.isMain) {
    throw new LookupError('forbidden', `「${bot.name}」是系统管家，不属于任何团队，不能移动、复制或删除。`)
  }
  if (bot.isChief) {
    throw new LookupError(
      'forbidden',
      `「${bot.name}」是幕僚长，不能单独移动、复制或删除；只能复制或删除整个团队。`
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
