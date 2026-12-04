/**
 * 桥的能力注册表：新增一条只读能力 = 加一个 query 分支；
 * 新增一种变更能力 = 复用 ProposalPayload 的 kind（预览与执行仍在 ProposalService）。
 */
import type { AppAdminView, AppRecord } from '../../shared/apps'
import type { BotRecord, OrganizationView, ProposalKind, ProposalPayload } from '../../shared/organization'
import type { OrganizationRepository } from '../../persistence'
import type { ModelSettingsService } from '../settings/model-settings'
import type { AgentIdentity } from '../agent-tools/support'
import type { ProposalService } from '../organization/proposals'
import { summarizeTasks } from '../organization/task-summary'
import { listAppAdminViews } from '../apps/service'

export interface BridgeContext {
  identity: AgentIdentity
  repo: OrganizationRepository
  proposals: ProposalService
  modelSettings?: ModelSettingsService
}

export interface BridgeCaller {
  role: AgentIdentity['role']
  /** 触发本次调用的应用（命令名反查）；直接执行 PowerShell 时为 null。 */
  app: { id: string; command: string; kind: AppRecord['kind'] } | null
}

/** 只读能力：返回可 JSON 序列化的数据，不做任何写入。 */
export const QUERY_KINDS: Record<string, (input: unknown, ctx: BridgeContext) => unknown> = {
  'org.snapshot': (_input, ctx) => {
    const base = ctx.repo.getSnapshotBase()
    return {
      mainBot: botView(base.mainBot),
      unassignedBots: base.unassignedBots.map(botView),
      currentOrganizationId: base.currentOrganizationId,
      organizations: ctx.repo.listOrganizations().map((organization: OrganizationView) => ({
        id: organization.id,
        name: organization.name,
        description: organization.description,
        isDefault: organization.isDefault,
        bots: organization.bots.map(botView)
      }))
    }
  },
  'app.list': (_input, ctx) =>
    (listAppAdminViews(ctx.repo) as AppAdminView[]).map((app) => ({
      id: app.id,
      command: app.command,
      name: app.name,
      description: app.description,
      kind: app.kind,
      status: app.status,
      canDelete: app.canDelete,
      activeGrants: app.activeGrants.map((grant) => ({
        botId: grant.botId,
        botName: grant.botName,
        organizationName: grant.organizationName
      })),
      revocationCount: app.revocationCount
    })),
  'model.settings': (_input, ctx) => {
    if (!ctx.modelSettings) throw new Error('模型设置服务尚未初始化。')
    return ctx.modelSettings.getView()
  },
  /**
   * 任务概况：只给数量与状态分布，不给任何任务正文、对话或交付物。
   * 系统管家据此在删除团队 / 成员前把影响面讲清楚。
   */
  'task.summary': (_input, ctx) => summarizeTasks(ctx.repo)
}

export const PROPOSAL_KINDS: readonly ProposalKind[] = [
  'create_bot',
  'update_bot',
  'delete_bot',
  'create_organization',
  'update_organization',
  'move_member',
  'copy_member',
  'delete_member',
  'copy_organization',
  'delete_organization',
  'grant_app',
  'revoke_app',
  'model_settings'
]

function botView(bot: BotRecord): Record<string, unknown> {
  return {
    id: bot.id,
    name: bot.name,
    title: bot.title,
    initials: bot.initials,
    responsibilities: bot.responsibilities,
    organizationId: bot.organizationId,
    isChief: bot.isChief,
    isMain: bot.isMain
  }
}

/** 变更能力只对系统管家开放，且必须由内置系统命令发起。 */
export function canPropose(caller: BridgeCaller): boolean {
  return caller.role === 'system' && caller.app?.kind === 'builtin'
}

/** 只读能力对任意系统命令开放，但仍限系统管家会话（团队 bot 不接触系统设置）。 */
export function canQuery(caller: BridgeCaller): boolean {
  return caller.role === 'system'
}

export function parseProposal(input: unknown): ProposalPayload {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('propose 的 input 必须是对象：{ kind, input }。')
  }
  const record = input as Record<string, unknown>
  const kind = typeof record.kind === 'string' ? record.kind : ''
  if (!PROPOSAL_KINDS.includes(kind as ProposalKind)) {
    throw new Error(`不支持的变更类型「${kind}」。可用类型：${PROPOSAL_KINDS.join('、')}。`)
  }
  const payload = record.input
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new Error('propose 的 input.input 必须是变更载荷对象。')
  }
  return { kind: kind as ProposalKind, input: payload as ProposalPayload['input'] } as ProposalPayload
}
