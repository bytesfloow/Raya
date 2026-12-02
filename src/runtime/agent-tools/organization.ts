/**
 * Main bot 的组织管理工具：团队、bot 与成员的直连入口。
 *
 * 读操作直接返回最小结构；写操作一律走 ProposalService 的确认卡片。
 * bot / 团队的解析复用官方 raya 管理层，写入路径只有 ProposalService 一条。
 */
import type {
  BotRecord,
  CopyMemberInput,
  CopyOrganizationInput,
  CreateBotInput,
  CreateOrganizationInput,
  DeleteBotInput,
  DeleteMemberInput,
  DeleteOrganizationInput,
  MoveMemberInput,
  NewBotDraft,
  ProposalPayload,
  UpdateBotInput,
  UpdateOrganizationInput
} from '../../shared/organization'
import type { OrganizationRepository } from '../../persistence'
import type { ProposalService } from '../organization/proposals'
import {
  resolveBot,
  resolveManageableMember,
  resolveOrganization
} from './support'
import {
  ToolArgumentError,
  proposalOutcomeResult,
  textResult,
  toolFailure,
  type ProposalOutcome,
  type ToolResult
} from './result'
import {
  actionParam,
  booleanParam,
  requiredText,
  stringArrayParam,
  textParam
} from './params'

function botBrief(bot: BotRecord): Record<string, unknown> {
  return {
    id: bot.id,
    name: bot.name,
    title: bot.title,
    responsibilities: bot.responsibilities,
    organizationId: bot.organizationId,
    isChief: bot.isChief,
    isMain: bot.isMain,
    systemRole: bot.systemRole
  }
}

function describeOrganizations(
  repo: OrganizationRepository,
  proposals?: ProposalService
): Record<string, unknown> {
  const snapshot = repo.getSnapshotBase()
  const organizations = snapshot.organizations.map((organization) => {
    const chief = organization.bots.find((bot) => bot.isChief)
    return {
      id: organization.id,
      name: organization.name,
      description: organization.description,
      isSystem: organization.isSystem,
      isDefault: organization.isDefault,
      chief: chief ? botBrief(chief) : null,
      members: organization.bots.filter((bot) => !bot.isChief).map(botBrief)
    }
  })
  return {
    mainBot: botBrief(snapshot.mainBot),
    currentOrganizationId: snapshot.currentOrganizationId,
    organizations,
    unassignedBots: snapshot.unassignedBots.map(botBrief),
    // 变更是否生效以这里为准：报告「已删除 / 已修改」时先核对 applied 记录，
    // 不要凭上一轮对话或旧任务汇报推断「数据没变」。
    pendingChanges: (proposals?.getPendingViews() ?? []).map((view) => ({
      proposalId: view.id,
      kind: view.kind,
      title: view.title,
      status: view.status,
      conversationId: view.conversationId,
      createdAt: view.createdAt
    })),
    recentChanges: (proposals?.getRecentViews() ?? []).slice(0, 10).map((view) => ({
      proposalId: view.id,
      kind: view.kind,
      title: view.title,
      status: view.status,
      result: view.resultText,
      conversationId: view.conversationId,
      resolvedAt: view.resolvedAt
    })),
    constraints: [
      '系统团队（isSystem=true）全库唯一，不能删除；它的 Chief 是系统首席（isMain），不能删除、移出或更换',
      '系统管理员（systemRole 非空）随系统团队存在，不能单独移动、复制或删除',
      '「应用开发」是系统内置 bot，不属于任何团队，不能移动、复制或删除',
      '每个团队有且仅有一个 Chief',
      '一个 bot 同一时间只能属于一个团队',
      '团队之间不能互相派发',
      '团队内只有 Chief 可向其他成员派发，worker 不能互派'
    ]
  }
}

export interface OrganizationToolOptions {
  repo: OrganizationRepository
  proposals: ProposalService
  /** 当前会话 id：任务会话（task:<id>）用于「同一任务同一变更只出一次卡」的幂等。 */
  conversationId: string
}

/* --------------------------------- 参数读取 --------------------------------- */

/** bot 的 id 或名称列表；不做逗号切分，也不接受 JSON 字符串。 */
const BOT_REF_LIST = { example: '["数据管家"]', itemHint: 'bot 的 id 或名称' }

function draftFrom(raw: unknown, label: string): NewBotDraft {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ToolArgumentError(`${label} 必须是对象，包含 name 与 responsibilities。`)
  }
  const record = raw as Record<string, unknown>
  const name = typeof record.name === 'string' ? record.name.trim() : ''
  const responsibilities =
    typeof record.responsibilities === 'string' ? record.responsibilities.trim() : ''
  if (!name) throw new ToolArgumentError(`${label} 缺少 name。`)
  if (!responsibilities) throw new ToolArgumentError(`${label} 缺少 responsibilities。`)
  const title =
    typeof record.title === 'string' && record.title.trim() ? record.title.trim() : undefined
  return { name, title, responsibilities }
}

function draftParam(params: Record<string, unknown>, key: string): NewBotDraft | undefined {
  const raw = params[key]
  if (raw === undefined || raw === null) return undefined
  return draftFrom(raw, key)
}

function draftListParam(
  params: Record<string, unknown>,
  key: string
): NewBotDraft[] {
  const raw = params[key]
  if (raw === undefined || raw === null) return []
  if (!Array.isArray(raw)) {
    throw new ToolArgumentError(`${key} 必须是对象数组，例如 [{ name, responsibilities }]。`)
  }
  return raw.map((item, index) => draftFrom(item, `${key}[${index}]`))
}

/* ---------------------------------- 提交通道 --------------------------------- */

async function propose(
  proposals: ProposalService,
  conversationId: string,
  payload: ProposalPayload,
  signal?: AbortSignal
): Promise<ProposalOutcome> {
  const outcome = await proposals.propose(payload, signal, conversationId)
  return {
    status: outcome.status,
    proposalId: outcome.proposal.id,
    message: outcome.message,
    changesApplied: outcome.status === 'applied'
  }
}

/* ---------------------------------- 工具实现 ---------------------------------- */

const BOT_ACTIONS = ['create', 'update', 'delete'] as const
const TEAM_ACTIONS = ['create', 'update', 'copy', 'delete'] as const
const MEMBER_ACTIONS = ['move', 'copy', 'delete'] as const

function readOrganizationTool(
  repo: OrganizationRepository,
  proposals?: ProposalService
): unknown {
  return {
    name: 'read_organization',
    label: '读取组织现状',
    description:
      '只读。返回主 bot、当前团队、所有团队及其 Chief 与成员、未分配 bot 和组织约束。' +
      '创建或修改团队、bot、成员之前先用它确认现状和可用名称。',
    annotations: { readOnlyHint: true, idempotentHint: true },
    parameters: {
      type: 'object',
      properties: {},
      additionalProperties: false
    },
    async execute(): Promise<ToolResult> {
      try {
        return textResult(JSON.stringify(describeOrganizations(repo, proposals), null, 2))
      } catch (error) {
        return toolFailure('读取组织现状', null, error)
      }
    }
  }
}

function manageBotTool(
  repo: OrganizationRepository,
  proposals: ProposalService,
  conversationId: string
): unknown {
  return {
    name: 'manage_bot',
    label: '管理 bot',
    description:
      '创建、修改或删除单个 bot。写操作先出确认卡片，用户确认后才写入，返回 status。' +
      '每条会话最多一张待确认卡片：本会话已有待确认时，本次调用会立即失败并返回那张卡片的标题，' +
      '此时不要重复提交，也不要声称同一条会话能出两张卡；不同会话的变更可以并行推进。' +
      'action=create：必填 name、responsibilities；可选 title、team（团队 id 或名称，省略表示当前团队）、unassigned=true（创建未分配 bot）。' +
      'action=update：必填 bot；至少再给 name / title / responsibilities / team / unassigned 之一。团队字段只支持未分配 bot 加入团队，或把成员移出团队。' +
      'action=delete：必填 bot；可选 reason。删除团队成员时卡片标题是「删除成员」，与侧栏右键删除一致；' +
      '成员还有未归档任务时，工具会立即失败并返回可读原因（请先处理或归档这些任务），不会生成卡片、也不会静默生效。' +
      '删除成功后，该成员的直达会话会立即失效（不可再进入或发消息），历史归档保留。' +
      '不能创建或删除 Chief，也不能改动 Main bot 与「应用开发」；Chief 由 manage_team 指定。',
    annotations: { destructiveHint: true },
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: [...BOT_ACTIONS],
          description: 'create 新建、update 修改、delete 删除。'
        },
        bot: {
          type: 'string',
          description: 'update / delete 必填：目标 bot 的 id 或名称。'
        },
        name: {
          type: 'string',
          description: 'create 必填、update 可选：bot 名称，团队内唯一。'
        },
        title: { type: 'string', description: '职位，例如「数据分析」。' },
        responsibilities: {
          type: 'string',
          description: 'create 必填、update 可选：职责说明。'
        },
        team: {
          type: 'string',
          description: '所属团队的 id 或名称。create 时省略表示放入当前团队。'
        },
        unassigned: {
          type: 'boolean',
          description: '为 true 表示不属于任何团队：create 时直接建成未分配 bot，update 时把它移出团队。'
        },
        reason: { type: 'string', description: 'delete 可选：删除原因，会显示在确认卡片上。' }
      },
      required: ['action'],
      additionalProperties: false
    },
    async execute(
      _toolCallId: string,
      params: Record<string, unknown>,
      signal?: AbortSignal
    ): Promise<ToolResult> {
      let target: string | null = null
      try {
        const action = actionParam(params, BOT_ACTIONS)
        target = textParam(params, 'bot') ?? textParam(params, 'name') ?? null
        if (action === 'create') {
          const unassigned = booleanParam(params, 'unassigned')
          const team = textParam(params, 'team')
          if (unassigned && team) {
            throw new ToolArgumentError('team 与 unassigned 只能选一个。')
          }
          const input: CreateBotInput = {
            name: requiredText(params, 'name', 'bot 名称'),
            title: textParam(params, 'title'),
            responsibilities: requiredText(params, 'responsibilities', '职责说明'),
            organizationId: unassigned
              ? null
              : team === undefined
                ? undefined
                : resolveOrganization(repo, team).id
          }
          return proposalOutcomeResult(
            await propose(proposals, conversationId, { kind: 'create_bot', input }, signal)
          )
        }

        if (action === 'update') {
          const unassigned = booleanParam(params, 'unassigned')
          const team = textParam(params, 'team')
          if (unassigned && team) {
            throw new ToolArgumentError('team 与 unassigned 只能选一个。')
          }
          const name = textParam(params, 'name')
          const title = textParam(params, 'title')
          const responsibilities = textParam(params, 'responsibilities')
          if (
            name === undefined &&
            title === undefined &&
            responsibilities === undefined &&
            team === undefined &&
            !unassigned
          ) {
            throw new ToolArgumentError(
              'update 至少要给出 name / title / responsibilities / team / unassigned 之一。'
            )
          }
          const input: UpdateBotInput = {
            botId: resolveBot(repo, requiredText(params, 'bot', 'bot id 或名称')).id
          }
          if (name !== undefined) input.name = name
          if (title !== undefined) input.title = title
          if (responsibilities !== undefined) input.responsibilities = responsibilities
          if (unassigned) input.organizationId = null
          else if (team !== undefined) input.organizationId = resolveOrganization(repo, team).id
          return proposalOutcomeResult(
            await propose(proposals, conversationId, { kind: 'update_bot', input }, signal)
          )
        }

        const input: DeleteBotInput = {
          botId: resolveBot(repo, requiredText(params, 'bot', 'bot id 或名称')).id,
          reason: textParam(params, 'reason')
        }
        return proposalOutcomeResult(
          await propose(proposals, conversationId, { kind: 'delete_bot', input }, signal)
        )
      } catch (error) {
        return toolFailure('管理 bot', target, error)
      }
    }
  }
}

function manageTeamTool(
  repo: OrganizationRepository,
  proposals: ProposalService,
  conversationId: string
): unknown {
  return {
    name: 'manage_team',
    label: '管理团队',
    description:
      '创建、修改、复制或删除团队。写操作先出确认卡片，用户确认后才写入，返回 status。' +
      '每条会话最多一张待确认卡片：本会话已有待确认时，本次调用会立即失败并返回那张卡片的标题，' +
      '不要重复提交，也不要声称同一条会话能出两张卡；不同会话的变更可以并行推进。' +
      'action=create：必填 name；必须且只能给 existingChief（已有未分配 bot 的 id 或名称）或 newChief（对象 {name, responsibilities, title?}）之一；' +
      '可选 description、newMembers（对象数组）、existingMembers（未分配 bot 的 id 或名称数组）。' +
      'action=update：必填 team；至少再给 name / description / chief（当前团队成员）/ addMembers / removeMembers（id 或名称数组）之一。' +
      'action=copy：必填 team；可选 name，省略时用「原名（副本）」。团队里的会话、任务与工作区不复制。' +
      'action=delete：必填 team，团队与其中全部 bot 一起删除。',
    annotations: { destructiveHint: true },
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: [...TEAM_ACTIONS],
          description: 'create 新建、update 修改、copy 复制、delete 删除。'
        },
        team: {
          type: 'string',
          description: 'update / copy / delete 必填：目标团队的 id 或名称。'
        },
        name: {
          type: 'string',
          description: 'create 必填：新团队名称。update 可选：改名。copy 可选：副本名称。'
        },
        description: { type: 'string', description: '团队说明。' },
        existingChief: {
          type: 'string',
          description: 'create 用：把一个已存在的未分配 bot（id 或名称）设为 Chief。'
        },
        newChief: {
          type: 'object',
          description: 'create 用：新建一个 bot 当 Chief。',
          properties: {
            name: { type: 'string', description: 'Chief 名称。' },
            title: { type: 'string', description: '职位。' },
            responsibilities: { type: 'string', description: '职责说明。' }
          },
          required: ['name', 'responsibilities'],
          additionalProperties: false
        },
        newMembers: {
          type: 'array',
          description: 'create 用：新建的普通成员，每项同 newChief 的对象结构。',
          items: {
            type: 'object',
            properties: {
              name: { type: 'string', description: '成员名称。' },
              title: { type: 'string', description: '职位。' },
              responsibilities: { type: 'string', description: '职责说明。' }
            },
            required: ['name', 'responsibilities'],
            additionalProperties: false
          }
        },
        existingMembers: {
          type: 'array',
          items: { type: 'string' },
          description: 'create 用：加入团队的已有未分配 bot，每项是 id 或名称。'
        },
        chief: {
          type: 'string',
          description: 'update 用：新 Chief 的 id 或名称，必须是该团队当前成员。'
        },
        addMembers: {
          type: 'array',
          items: { type: 'string' },
          description: 'update 用：加入团队的未分配 bot，每项是 id 或名称。'
        },
        removeMembers: {
          type: 'array',
          items: { type: 'string' },
          description: 'update 用：移出团队的普通成员，每项是 id 或名称；Chief 不能这样移除。'
        }
      },
      required: ['action'],
      additionalProperties: false
    },
    async execute(
      _toolCallId: string,
      params: Record<string, unknown>,
      signal?: AbortSignal
    ): Promise<ToolResult> {
      let target: string | null = null
      try {
        const action = actionParam(params, TEAM_ACTIONS)
        target = textParam(params, 'team') ?? textParam(params, 'name') ?? null
        if (action === 'create') {
          const existingChief = textParam(params, 'existingChief')
          const newChief = draftParam(params, 'newChief')
          if ((existingChief === undefined) === (newChief === undefined)) {
            throw new ToolArgumentError(
              'create 必须且只能给出 existingChief 或 newChief 其中之一。'
            )
          }
          const input: CreateOrganizationInput = {
            name: requiredText(params, 'name', '团队名称'),
            description: textParam(params, 'description')
          }
          if (existingChief) input.existingChiefBotId = resolveBot(repo, existingChief).id
          if (newChief) input.newChief = newChief
          const newMembers = draftListParam(params, 'newMembers')
          if (newMembers.length > 0) input.newMembers = newMembers
          const existingMembers = stringArrayParam(params, 'existingMembers', BOT_REF_LIST)
          if (existingMembers && existingMembers.length > 0) {
            input.existingMemberBotIds = existingMembers.map((ref) => resolveBot(repo, ref).id)
          }
          return proposalOutcomeResult(
            await propose(proposals, conversationId, { kind: 'create_organization', input }, signal)
          )
        }

        if (action === 'update') {
          const name = textParam(params, 'name')
          const description = textParam(params, 'description')
          const chief = textParam(params, 'chief')
          const addMembers = stringArrayParam(params, 'addMembers', BOT_REF_LIST)
          const removeMembers = stringArrayParam(params, 'removeMembers', BOT_REF_LIST)
          if (
            name === undefined &&
            description === undefined &&
            chief === undefined &&
            !addMembers?.length &&
            !removeMembers?.length
          ) {
            throw new ToolArgumentError(
              'update 至少要给出 name / description / chief / addMembers / removeMembers 之一。'
            )
          }
          const organization = resolveOrganization(
            repo,
            requiredText(params, 'team', '团队 id 或名称')
          )
          const input: UpdateOrganizationInput = { organizationId: organization.id }
          if (name !== undefined) input.name = name
          if (description !== undefined) input.description = description
          if (chief) input.chiefBotId = resolveBot(repo, chief).id
          if (addMembers && addMembers.length > 0) {
            input.addMemberBotIds = addMembers.map((ref) => resolveBot(repo, ref).id)
          }
          if (removeMembers && removeMembers.length > 0) {
            input.removeMemberBotIds = removeMembers.map((ref) => resolveBot(repo, ref).id)
          }
          return proposalOutcomeResult(
            await propose(proposals, conversationId, { kind: 'update_organization', input }, signal)
          )
        }

        const organization = resolveOrganization(
          repo,
          requiredText(params, 'team', '团队 id 或名称')
        )

        if (action === 'copy') {
          const input: CopyOrganizationInput = {
            organizationId: organization.id,
            name: textParam(params, 'name') ?? `${organization.name}（副本）`
          }
          return proposalOutcomeResult(
            await propose(proposals, conversationId, { kind: 'copy_organization', input }, signal)
          )
        }

        const input: DeleteOrganizationInput = { organizationId: organization.id }
        return proposalOutcomeResult(
          await propose(proposals, conversationId, { kind: 'delete_organization', input }, signal)
        )
      } catch (error) {
        return toolFailure('管理团队', target, error)
      }
    }
  }
}

function manageMemberTool(
  repo: OrganizationRepository,
  proposals: ProposalService,
  conversationId: string
): unknown {
  return {
    name: 'manage_member',
    label: '管理团队成员',
    description:
      '把普通成员移动或复制到别的团队，或删除普通成员。写操作先出确认卡片，用户确认后才写入，返回 status。' +
      '与侧栏右键删除一样，成员还有未归档任务时删除会被拒绝并返回可读原因。' +
      '每条会话最多一张待确认卡片：本会话已有待确认时，本次调用会立即失败并返回那张卡片的标题，' +
      '不要重复提交，也不要声称同一条会话能出两张卡；不同会话的变更可以并行推进。' +
      'action=move：必填 bot、to（目标团队 id 或名称），成员离开原团队；只适用于已经属于某个团队的普通成员，未分配的 bot 要进团队请用 manage_team 的 addMembers。' +
      'action=copy：必填 bot、to、name（新成员名称），原团队保留该成员。' +
      'action=delete：必填 bot；可选 reason。' +
      'Main bot、「应用开发」和 Chief 不能这样移动、复制或删除；Chief 只能随整个团队处理，或先用 manage_team 更换 Chief。',
    annotations: { destructiveHint: true },
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: [...MEMBER_ACTIONS],
          description: 'move 移动、copy 复制、delete 删除。'
        },
        bot: { type: 'string', description: '必填：目标普通成员的 id 或名称。' },
        to: { type: 'string', description: 'move / copy 必填：目标团队的 id 或名称。' },
        name: { type: 'string', description: 'copy 必填：新成员名称，目标团队内不能重名。' },
        reason: { type: 'string', description: 'delete 可选：删除原因，会显示在确认卡片上。' }
      },
      required: ['action'],
      additionalProperties: false
    },
    async execute(
      _toolCallId: string,
      params: Record<string, unknown>,
      signal?: AbortSignal
    ): Promise<ToolResult> {
      let target: string | null = null
      try {
        const action = actionParam(params, MEMBER_ACTIONS)
        target = textParam(params, 'bot') ?? null
        const bot = resolveManageableMember(repo, requiredText(params, 'bot', '成员 id 或名称'))

        if (action === 'delete') {
          const input: DeleteMemberInput = { botId: bot.id, reason: textParam(params, 'reason') }
          return proposalOutcomeResult(
            await propose(proposals, conversationId, { kind: 'delete_member', input }, signal)
          )
        }

        const organization = resolveOrganization(repo, requiredText(params, 'to', '目标团队 id 或名称'))

        if (action === 'move') {
          const input: MoveMemberInput = { botId: bot.id, toOrganizationId: organization.id }
          return proposalOutcomeResult(
            await propose(proposals, conversationId, { kind: 'move_member', input }, signal)
          )
        }

        const input: CopyMemberInput = {
          botId: bot.id,
          toOrganizationId: organization.id,
          name: requiredText(params, 'name', '新成员名称')
        }
        return proposalOutcomeResult(
          await propose(proposals, conversationId, { kind: 'copy_member', input }, signal)
        )
      } catch (error) {
        return toolFailure('管理团队成员', target, error)
      }
    }
  }
}

export function createOrganizationTools(options: OrganizationToolOptions): unknown[] {
  const { repo, proposals, conversationId } = options
  return [
    readOrganizationTool(repo, proposals),
    manageBotTool(repo, proposals, conversationId),
    manageTeamTool(repo, proposals, conversationId),
    manageMemberTool(repo, proposals, conversationId)
  ]
}