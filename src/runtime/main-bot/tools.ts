/**
 * Main bot 的应用自定义工具。
 *
 * 写操作全部走 ProposalService：工具调用后进入「待确认」状态，
 * 只有用户在界面点击确认，仓库层才会真正写入 SQLite。
 *
 * 参数使用普通 JSON Schema（与 TypeBox 生成的 schema 同形），
 * 避免在 CJS runtime 中静态引入 ESM 的 typebox。
 */
import type { OrganizationRepository } from '../../persistence'
import type {
  BotRecord,
  CreateBotInput,
  CreateOrganizationInput,
  DeleteBotInput,
  OrganizationView,
  UpdateBotInput,
  UpdateOrganizationInput
} from '../../shared/organization'
import type { ProposalOutcome, ProposalPayload, ProposalService } from '../organization/proposals'

export const MAIN_BOT_TOOL_NAMES = [
  'raya_get_state',
  'raya_propose_create_bot',
  'raya_propose_update_bot',
  'raya_propose_delete_bot',
  'raya_propose_create_organization',
  'raya_propose_update_organization'
] as const

interface ToolDeps {
  repo: OrganizationRepository
  proposals: ProposalService
}

interface ToolResult {
  content: Array<{ type: 'text'; text: string }>
  details: Record<string, unknown>
  isError?: boolean
}

function textResult(text: string, details: Record<string, unknown> = {}, isError = false): ToolResult {
  return {
    content: [{ type: 'text', text }],
    details,
    isError
  }
}

function errorResult(prefix: string, error: unknown): ToolResult {
  const detail = error instanceof Error ? error.message : String(error)
  console.error(`[raya:main-bot] ${prefix}: ${detail}`)
  return textResult(`${prefix}：${detail}`, { ok: false, error: detail }, true)
}

function botBrief(bot: BotRecord): Record<string, unknown> {
  return {
    id: bot.id,
    name: bot.name,
    title: bot.title,
    responsibilities: bot.responsibilities,
    organizationId: bot.organizationId,
    isChief: bot.isChief,
    isMain: bot.isMain
  }
}

function describeOrganizations(repo: OrganizationRepository): Record<string, unknown> {
  const snapshot = repo.getSnapshotBase()
  const organizations = snapshot.organizations.map((organization: OrganizationView) => {
    const nameById = new Map(organization.bots.map((bot) => [bot.id, bot.name]))
    const chief = organization.bots.find((bot) => bot.isChief)
    return {
      id: organization.id,
      name: organization.name,
      description: organization.description,
      isDefault: organization.isDefault,
      chief: chief ? botBrief(chief) : null,
      members: organization.bots
        .filter((bot) => !bot.isChief)
        .map(botBrief),
      dispatchEdges: organization.edges.map((edge) => ({
        from: nameById.get(edge.fromBotId) ?? edge.fromBotId,
        to: nameById.get(edge.toBotId) ?? edge.toBotId
      }))
    }
  })

  return {
    mainBot: botBrief(snapshot.mainBot),
    currentOrganizationId: snapshot.currentOrganizationId,
    organizations,
    unassignedBots: snapshot.unassignedBots.map(botBrief),
    constraints: [
      'Main bot 不属于任何组织',
      '每个组织有且仅有一个 Chief',
      '一个 bot 同一时间只能属于一个组织',
      '组织之间不能互相派发'
    ]
  }
}

function outcomeResult(outcome: ProposalOutcome): ToolResult {
  const payload = {
    status: outcome.status,
    message: outcome.message,
    proposalId: outcome.proposal.id,
    changesApplied: outcome.status === 'applied'
  }
  return {
    content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
    details: payload,
    // 用户拒绝是有效决策，不算工具错误；failed / cancelled 才标记为错误。
    isError: outcome.status === 'failed' || outcome.status === 'cancelled'
  }
}

async function runProposal(
  proposals: ProposalService,
  payload: ProposalPayload,
  signal: AbortSignal | undefined
): Promise<ToolResult> {
  try {
    console.log(`[raya:main-bot] proposing kind=${payload.kind}`)
    const outcome = await proposals.propose(payload, signal)
    console.log(
      `[raya:main-bot] proposal result kind=${payload.kind} status=${outcome.status}`
    )
    return outcomeResult(outcome)
  } catch (error) {
    return errorResult('无法发起变更确认', error)
  }
}

const stringArray = {
  type: 'array',
  items: { type: 'string' },
  description: 'bot id 列表。'
} as const

const edgeArray = {
  type: 'array',
  items: {
    type: 'object',
    properties: {
      from: { type: 'string', description: '派发者 bot 的 id 或组织内唯一名称。' },
      to: { type: 'string', description: '接收者 bot 的 id 或组织内唯一名称。' }
    },
    required: ['from', 'to'],
    additionalProperties: false
  },
  description: '派发关系数组；两端必须属于同一个组织。'
} as const

const botDraftSchema = {
  type: 'object',
  properties: {
    name: { type: 'string', description: 'bot 名称。' },
    title: { type: 'string', description: '职位，例如「架构师」「内容总监」。' },
    responsibilities: { type: 'string', description: '职责说明。' }
  },
  required: ['name', 'responsibilities'],
  additionalProperties: false
} as const

export function createMainBotTools(deps: ToolDeps): unknown[] {
  const { repo, proposals } = deps

  const getState = {
    name: 'raya_get_state',
    label: '读取 Raya 组织状态',
    description:
      '读取当前 Raya 的 Main bot、组织列表、当前组织、各组织 Chief / 成员 / 派发关系，以及未分配 bot。发起组织或 bot 变更前先用它了解现状。',
    promptSnippet: '读取 Raya 的组织、bot 和派发关系现状。',
    parameters: {
      type: 'object',
      properties: {},
      additionalProperties: false
    },
    async execute() {
      try {
        const state = describeOrganizations(repo)
        console.log(
          `[raya:main-bot] get_state organizations=${(state.organizations as unknown[]).length}`
        )
        return {
          content: [{ type: 'text', text: JSON.stringify(state, null, 2) }],
          details: { ok: true }
        }
      } catch (error) {
        return errorResult('读取组织状态失败', error)
      }
    }
  }

  const createBot = {
    name: 'raya_propose_create_bot',
    label: '提议创建 Bot',
    description:
      '提议创建一个新的普通 bot。调用后系统会弹出确认面板，用户确认后才会写入数据库。省略 organizationId 表示放入当前组织；显式传 null 表示创建未分配 bot；不能创建 Main bot 或直接创建某个组织的 Chief（Chief 通过创建组织或修改组织指定）。',
    promptSnippet: '发起「创建 bot」确认。',
    parameters: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'bot 名称，组织内必须唯一。' },
        title: { type: 'string', description: '职位，例如「数据工程」「内容运营」。' },
        responsibilities: { type: 'string', description: '职责说明。' },
        organizationId: {
          type: ['string', 'null'],
          description: '所属组织 id；省略表示当前组织，null 表示暂不分配到组织。'
        }
      },
      required: ['name', 'responsibilities'],
      additionalProperties: false
    },
    async execute(_toolCallId: string, params: Record<string, any>, signal: AbortSignal | undefined) {
      const input: CreateBotInput = {
        name: String(params.name ?? ''),
        title: params.title === undefined ? undefined : String(params.title),
        responsibilities: String(params.responsibilities ?? ''),
        organizationId:
          params.organizationId === undefined
            ? undefined
            : params.organizationId === null
              ? null
              : String(params.organizationId)
      }
      return runProposal(proposals, { kind: 'create_bot', input }, signal)
    }
  }

  const updateBot = {
    name: 'raya_propose_update_bot',
    label: '提议修改 Bot',
    description:
      '提议修改一个普通 bot 的名称、职位、职责说明或所属组织。调用后系统会弹出确认面板。本阶段只支持未分配 bot 加入组织或普通成员移出组织，不支持跨组织移动；Chief 不能直接改所属组织。',
    promptSnippet: '发起「修改 bot」确认。',
    parameters: {
      type: 'object',
      properties: {
        botId: { type: 'string', description: '要修改的 bot id。' },
        name: { type: 'string', description: '新名称；不传则不修改。' },
        title: { type: 'string', description: '新职位；不传则不修改。' },
        responsibilities: { type: 'string', description: '新职责说明；不传则不修改。' },
        organizationId: {
          type: ['string', 'null'],
          description: '新的所属组织 id；null 表示移出组织；不传则不修改。'
        }
      },
      required: ['botId'],
      additionalProperties: false
    },
    async execute(_toolCallId: string, params: Record<string, any>, signal: AbortSignal | undefined) {
      const input: UpdateBotInput = { botId: String(params.botId ?? '') }
      if (params.name !== undefined) input.name = String(params.name)
      if (params.title !== undefined) input.title = String(params.title)
      if (params.responsibilities !== undefined) {
        input.responsibilities = String(params.responsibilities)
      }
      if (params.organizationId !== undefined) {
        input.organizationId =
          params.organizationId === null ? null : String(params.organizationId)
      }
      return runProposal(proposals, { kind: 'update_bot', input }, signal)
    }
  }

  const deleteBot = {
    name: 'raya_propose_delete_bot',
    label: '提议删除 Bot',
    description:
      '提议删除一个普通 bot。调用后系统会弹出确认面板。不能删除 Main bot；不能直接删除 Chief，必须先修改该组织的 Chief。删除会同时删除相关派发关系。',
    promptSnippet: '发起「删除 bot」确认。',
    parameters: {
      type: 'object',
      properties: {
        botId: { type: 'string', description: '要删除的 bot id。' },
        reason: { type: 'string', description: '删除原因，展示在确认面板中。' }
      },
      required: ['botId'],
      additionalProperties: false
    },
    async execute(_toolCallId: string, params: Record<string, any>, signal: AbortSignal | undefined) {
      const input: DeleteBotInput = {
        botId: String(params.botId ?? ''),
        reason: params.reason === undefined ? undefined : String(params.reason)
      }
      return runProposal(proposals, { kind: 'delete_bot', input }, signal)
    }
  }

  const createOrganization = {
    name: 'raya_propose_create_organization',
    label: '提议创建组织',
    description:
      '提议创建一个新组织，并指定 Chief、成员和派发关系。调用后系统会弹出确认面板。必须且只能指定 existingChiefBotId 或 newChief 之一；existing 的 Chief 必须是当前未分配的 bot。dispatchEdges 中的 from / to 可写 bot id 或本组织内唯一名称。',
    promptSnippet: '发起「创建组织」确认。',
    parameters: {
      type: 'object',
      properties: {
        name: { type: 'string', description: '组织名称，不能与现有组织重名。' },
        description: { type: 'string', description: '组织说明。' },
        existingChiefBotId: {
          type: 'string',
          description: '已有且未分配 bot 的 id，用作 Chief；与 newChief 二选一。'
        },
        newChief: {
          ...botDraftSchema,
          description: '新建一个 bot 作为 Chief；与 existingChiefBotId 二选一。'
        },
        newMembers: {
          type: 'array',
          items: botDraftSchema,
          description: '新建的普通成员列表。'
        },
        existingMemberBotIds: {
          ...stringArray,
          description: '已有且未分配 bot 的 id 列表，作为普通成员。'
        },
        dispatchEdges: edgeArray
      },
      required: ['name'],
      additionalProperties: false
    },
    async execute(_toolCallId: string, params: Record<string, any>, signal: AbortSignal | undefined) {
      const input: CreateOrganizationInput = {
        name: String(params.name ?? ''),
        description: params.description === undefined ? undefined : String(params.description)
      }
      if (params.existingChiefBotId !== undefined) {
        input.existingChiefBotId = String(params.existingChiefBotId)
      }
      if (params.newChief && typeof params.newChief === 'object') {
        const chief = params.newChief as Record<string, unknown>
        input.newChief = {
          name: String(chief.name ?? ''),
          title: chief.title === undefined ? undefined : String(chief.title),
          responsibilities: String(chief.responsibilities ?? '')
        }
      }
      if (Array.isArray(params.newMembers)) {
        input.newMembers = params.newMembers.map((raw) => {
          const member = raw as Record<string, unknown>
          return {
            name: String(member.name ?? ''),
            title: member.title === undefined ? undefined : String(member.title),
            responsibilities: String(member.responsibilities ?? '')
          }
        })
      }
      if (Array.isArray(params.existingMemberBotIds)) {
        input.existingMemberBotIds = params.existingMemberBotIds.map(String)
      }
      if (Array.isArray(params.dispatchEdges)) {
        input.dispatchEdges = params.dispatchEdges.map((raw) => {
          const edge = raw as Record<string, unknown>
          return { from: String(edge.from ?? ''), to: String(edge.to ?? '') }
        })
      }
      return runProposal(proposals, { kind: 'create_organization', input }, signal)
    }
  }

  const updateOrganization = {
    name: 'raya_propose_update_organization',
    label: '提议修改组织',
    description:
      '提议修改组织的名称、说明、Chief、成员或派发关系。调用后系统会弹出确认面板。Chief 必须是当前组织成员；addMemberBotIds 只能加入未分配 bot；移除成员会同时删除其相关派发关系。',
    promptSnippet: '发起「修改组织」确认。',
    parameters: {
      type: 'object',
      properties: {
        organizationId: { type: 'string', description: '要修改的组织 id。' },
        name: { type: 'string', description: '新组织名称；不传则不修改。' },
        description: { type: 'string', description: '新组织说明；不传则不修改。' },
        chiefBotId: { type: 'string', description: '新的 Chief bot id，必须是当前组织成员。' },
        addMemberBotIds: {
          ...stringArray,
          description: '要加入组织的未分配 bot id 列表。'
        },
        removeMemberBotIds: {
          ...stringArray,
          description: '要移出组织的普通成员 id 列表；不能包含 Chief。'
        },
        addDispatchEdges: edgeArray,
        removeDispatchEdges: {
          ...edgeArray,
          description: '要删除的派发关系数组；from / to 必须匹配现有边。'
        }
      },
      required: ['organizationId'],
      additionalProperties: false
    },
    async execute(_toolCallId: string, params: Record<string, any>, signal: AbortSignal | undefined) {
      const input: UpdateOrganizationInput = {
        organizationId: String(params.organizationId ?? '')
      }
      if (params.name !== undefined) input.name = String(params.name)
      if (params.description !== undefined) input.description = String(params.description)
      if (params.chiefBotId !== undefined) input.chiefBotId = String(params.chiefBotId)
      if (Array.isArray(params.addMemberBotIds)) {
        input.addMemberBotIds = params.addMemberBotIds.map(String)
      }
      if (Array.isArray(params.removeMemberBotIds)) {
        input.removeMemberBotIds = params.removeMemberBotIds.map(String)
      }
      if (Array.isArray(params.addDispatchEdges)) {
        input.addDispatchEdges = params.addDispatchEdges.map((raw) => {
          const edge = raw as Record<string, unknown>
          return { from: String(edge.from ?? ''), to: String(edge.to ?? '') }
        })
      }
      if (Array.isArray(params.removeDispatchEdges)) {
        input.removeDispatchEdges = params.removeDispatchEdges.map((raw) => {
          const edge = raw as Record<string, unknown>
          return { from: String(edge.from ?? ''), to: String(edge.to ?? '') }
        })
      }
      return runProposal(proposals, { kind: 'update_organization', input }, signal)
    }
  }

  return [getState, createBot, updateBot, deleteBot, createOrganization, updateOrganization]
}
