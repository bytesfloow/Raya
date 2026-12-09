/**
 * 系统管家专用的团队与成员管理工具。
 *
 * 只做创建、编辑和查看，不提供删除；写入仍走 SystemActionService，
 * 与界面 / IPC 共用同一套校验与落库路径。成员的角色模板、补充指令、工具和技能
 * 也在这里统一设置，工具只在 system 角色装配。
 */
import type {
  BotRecord,
  CreateBotInput,
  CreateOrganizationInput,
  NewBotDraft,
  OrganizationView,
  UpdateBotInput,
  UpdateOrganizationInput
} from '../../shared/organization'
import type { CreatePromptProfileInput, PromptProfileRecord, UpdatePromptProfileInput } from '../../shared/prompts'
import type { ToolRole } from '../../shared/tools'
import type { AgentIdentity, AgentServices } from './support'
import { LookupError, allBots, resolveOrganization } from './support'
import { TOOL_CATALOG, allowedForRole } from '../tools/catalog'
import { ToolArgumentError, textResult, toolFailure, type ToolResult } from './result'
import { actionParam, requiredText, textParam } from './params'

export interface OrganizationToolOptions {
  identity: AgentIdentity
  services: AgentServices
}

const TEAM_ACTIONS = ['create', 'update'] as const
const MEMBER_ACTIONS = ['create', 'update'] as const
const PROFILE_ACTIONS = ['list', 'create', 'update', 'delete'] as const

/* --------------------------------- 参数读取 --------------------------------- */

/** 系统管家是唯一允许管理团队 / 成员的角色；装配层之外再做一次兜底。 */
function assertSystem(identity: AgentIdentity): void {
  if (identity.role !== 'system') {
    throw new LookupError('forbidden', '只有系统管家可以管理团队与成员。')
  }
}

/** 允许空字符串：编辑描述、补充指令时，空值表示清空。 */
function stringAllowEmpty(params: Record<string, unknown>, key: string): string | undefined {
  const raw = params[key]
  if (raw === undefined || raw === null) return undefined
  if (typeof raw !== 'string') throw new ToolArgumentError(`${key} 必须是字符串。`)
  return raw.trim()
}

/** 缺省与显式空数组要区分：缺省表示不修改，空数组表示清空。 */
function optionalStringList(
  params: Record<string, unknown>,
  key: string,
  itemHint: string
): string[] | undefined {
  const raw = params[key]
  if (raw === undefined || raw === null) return undefined
  if (!Array.isArray(raw)) {
    throw new ToolArgumentError(`${key} 必须是字符串数组，例如 ["item-id"]。`)
  }
  return raw.map((item) => {
    if (typeof item !== 'string' || !item.trim()) {
      throw new ToolArgumentError(`${key} 的每一项都必须是非空字符串（${itemHint}）。`)
    }
    return item.trim()
  })
}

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
  const customInstructions =
    typeof record.customInstructions === 'string'
      ? record.customInstructions.trim()
      : typeof record.systemPrompt === 'string'
        ? record.systemPrompt.trim()
        : undefined
  const promptProfileId =
    typeof record.promptProfileId === 'string' && record.promptProfileId.trim()
      ? record.promptProfileId.trim()
      : undefined
  return { name, title, responsibilities, systemPrompt: customInstructions, promptProfileId }
}

function draftParam(params: Record<string, unknown>, key: string): NewBotDraft | undefined {
  const raw = params[key]
  if (raw === undefined || raw === null) return undefined
  return draftFrom(raw, key)
}

/**
 * 已有 bot 只能从未分配列表里选。
 *
 * 未分配 bot 允许重名，所以同名时要求模型改用 id；已属于团队或系统管家的
 * bot 给出明确拒绝，避免误选。
 */
function resolveUnassignedBot(
  services: AgentServices,
  ref: string,
  label: string
): BotRecord {
  const text = ref.trim()
  const unassigned = services.repo
    .getSnapshotBase()
    .unassignedBots.filter((bot) => bot.id === text || bot.name === text)
  if (unassigned.length === 1) return unassigned[0]
  if (unassigned.length > 1) {
    throw new ToolArgumentError(
      `${label}「${text}」不唯一，请改用 bot id：${unassigned.map((bot) => bot.id).join('、')}。`
    )
  }

  const existing = allBots(services.repo).find((bot) => bot.id === text || bot.name === text)
  if (existing?.isMain) {
    throw new ToolArgumentError(`${label}「${text}」是系统管家，不能加入团队。`)
  }
  if (existing) {
    throw new ToolArgumentError(
      `${label}「${text}」已属于团队，不能作为新团队的 Chief 或成员；请选择未分配的 bot。`
    )
  }
  throw new ToolArgumentError(`找不到${label}「${text}」（需要是未分配的 bot）。`)
}

/** 成员 id / 名称解析；同名跨团队时要求改用 id。 */
function resolveManagedBot(services: AgentServices, ref: string): BotRecord {
  const text = ref.trim()
  const matches = allBots(services.repo).filter((bot) => bot.id === text || bot.name === text)
  if (matches.length === 1) {
    const bot = matches[0]
    if (bot.isMain) {
      throw new ToolArgumentError('系统管家不属于团队，不能通过成员工具编辑。')
    }
    return bot
  }
  if (matches.length > 1) {
    const candidates = matches.map((bot) => {
      const team = bot.organizationId
        ? services.repo.getOrganization(bot.organizationId)?.name ?? '未知团队'
        : '未分配'
      return `${bot.name}（${team}，${bot.id}）`
    })
    throw new ToolArgumentError(
      `成员「${text}」不唯一，请改用 bot id：${candidates.join('；')}。`
    )
  }
  throw new LookupError('not_found', `找不到成员「${text}」。`)
}

/** 团队成员解析：Chief / 成员都必须在当前团队里。 */
function resolveTeamMember(organization: OrganizationView, ref: string): BotRecord {
  const text = ref.trim()
  const matches = organization.bots.filter((bot) => bot.id === text || bot.name === text)
  if (matches.length === 1) return matches[0]
  if (matches.length > 1) {
    throw new ToolArgumentError(
      `团队成员「${text}」不唯一，请改用 bot id：${matches.map((bot) => bot.id).join('、')}。`
    )
  }
  throw new ToolArgumentError(`「${text}」不是团队「${organization.name}」的成员。`)
}

/** 角色模板按 id 或名称解析；同名模板全局唯一，但仍优先支持 id。 */
function resolvePromptProfileAny(
  services: AgentServices,
  ref: string
): PromptProfileRecord {
  const text = ref.trim()
  const matches = services.repo
    .listPromptProfiles()
    .filter((profile) => profile.id === text || profile.name === text)
  if (matches.length === 0) {
    throw new ToolArgumentError(`找不到角色模板「${text}」。先用 read_organization 查看可用模板。`)
  }
  if (matches.length > 1) {
    throw new ToolArgumentError(
      `角色模板「${text}」不唯一，请改用 id：${matches.map((profile) => profile.id).join('、')}。`
    )
  }
  return matches[0]
}

function resolvePromptProfile(
  services: AgentServices,
  ref: string,
  role: 'chief' | 'worker'
): PromptProfileRecord {
  const profile = resolvePromptProfileAny(services, ref)
  if (profile.appliesTo !== 'any' && profile.appliesTo !== role) {
    throw new ToolArgumentError(
      `角色模板「${profile.name}」只适用于 ${profile.appliesTo === 'chief' ? 'Chief' : '成员'}，不能分配给当前角色。`
    )
  }
  return profile
}

/* --------------------------------- 结果整理 --------------------------------- */

function botRole(bot: BotRecord): ToolRole {
  return bot.isChief ? 'chief' : 'worker'
}

function botSummary(bot: BotRecord) {
  return { botId: bot.id, name: bot.name, title: bot.title }
}

function toolsForBot(services: AgentServices, bot: BotRecord) {
  const ids =
    services.toolAuthorization?.effectiveGrantedToolIds(bot.id, botRole(bot)) ?? new Set<string>()
  return TOOL_CATALOG.filter((tool) => ids.has(tool.id)).map((tool) => ({
    id: tool.id,
    label: tool.label
  }))
}

type SkillList = Awaited<ReturnType<NonNullable<AgentServices['skills']>['list']>>['skills']

function skillsForBot(skills: SkillList, botId: string) {
  return skills
    .filter((skill) => skill.visibleBotIds.includes(botId))
    .map((skill) => ({ id: skill.id, name: skill.name }))
}

function profileUsage(services: AgentServices, profileId: string) {
  const snapshot = services.repo.getSnapshotBase()
  const bots = [...snapshot.organizations.flatMap((org) => org.bots), ...snapshot.unassignedBots]
  return bots
    .filter((bot) => bot.promptProfileId === profileId)
    .map((bot) => ({ botId: bot.id, name: bot.name, organizationId: bot.organizationId }))
}

function promptProfileView(services: AgentServices, profile: PromptProfileRecord) {
  return {
    profileId: profile.id,
    name: profile.name,
    description: profile.description,
    appliesTo: profile.appliesTo,
    responsibilities: profile.responsibilities,
    usedBy: profileUsage(services, profile.id)
  }
}

function botView(services: AgentServices, bot: BotRecord, skills: SkillList) {
  const profile = bot.promptProfileId
    ? services.repo.getPromptProfile(bot.promptProfileId)
    : null
  return {
    ...botSummary(bot),
    responsibilities: bot.responsibilities,
    organizationId: bot.organizationId,
    isChief: bot.isChief,
    promptProfile: profile ? { profileId: profile.id, name: profile.name } : null,
    customInstructions: bot.systemPrompt,
    tools: toolsForBot(services, bot),
    skills: skillsForBot(skills, bot.id)
  }
}

function teamView(
  services: AgentServices,
  organization: OrganizationView,
  skills: SkillList
) {
  const chief = organization.bots.find((bot) => bot.isChief) ?? null
  return {
    organizationId: organization.id,
    name: organization.name,
    description: organization.description,
    isSystem: organization.isSystem,
    chief: chief ? botView(services, chief, skills) : null,
    members: organization.bots
      .filter((bot) => !bot.isChief)
      .map((bot) => botView(services, bot, skills))
  }
}

function teamSummary(organization: OrganizationView) {
  const chief = organization.bots.find((bot) => bot.isChief) ?? null
  return {
    organizationId: organization.id,
    name: organization.name,
    description: organization.description,
    chief: chief ? botSummary(chief) : null,
    members: organization.bots.filter((bot) => !bot.isChief).map(botSummary)
  }
}

function availableTools(services: AgentServices, role: ToolRole) {
  const tools = services.toolAuthorization?.allowedTools(role) ??
    TOOL_CATALOG.filter((tool) => allowedForRole(tool, role))
  return tools.map((tool) => ({
    id: tool.id,
    label: tool.label,
    summary: tool.summary
  }))
}

/** 写入成功后读取技能只用于回显；技能目录故障不应把已生效的变更报成失败。 */
async function listSkillsOrEmpty(services: AgentServices): Promise<SkillList> {
  if (!services.skills) return []
  try {
    return (await services.skills.list()).skills
  } catch {
    return []
  }
}

function availableSkills(skills: SkillList) {
  return skills.map((skill) => ({
    id: skill.id,
    name: skill.name,
    description: skill.description,
    status: skill.status,
    manualOnly: skill.manualOnly
  }))
}

/* ---------------------------------- 工具实现 ---------------------------------- */

function readOrganizationTool(options: OrganizationToolOptions): unknown {
  const { identity, services } = options

  return {
    name: 'read_organization',
    label: '查看团队与成员',
    description:
      '只读。返回所有团队、Chief、成员，以及每个成员的角色模板 / 补充指令、已授权工具和可见技能；' +
      '同时返回角色模板库、当前角色可配置的工具目录与可用技能目录。创建 / 编辑前先用它确认现状和 id。' +
      '可传 team（团队 id 或名称）只看一个团队。只有系统管家可以调用。',
    exposure: 'direct',
    annotations: { readOnlyHint: true, idempotentHint: true },
    parameters: {
      type: 'object',
      properties: {
        team: { type: 'string', description: '可选：只查看这个团队（id 或名称）。' }
      },
      additionalProperties: false
    },
    async execute(
      _toolCallId: string,
      params: Record<string, unknown>
    ): Promise<ToolResult> {
      try {
        assertSystem(identity)
        const skillList = services.skills ? (await services.skills.list()).skills : []
        const snapshot = services.repo.getSnapshotBase()
        const filterTeam = textParam(params, 'team')
        const organizations = filterTeam
          ? [resolveOrganization(services.repo, filterTeam)].map((organization) =>
              teamView(services, organization, skillList)
            )
          : snapshot.organizations.map((organization) => teamView(services, organization, skillList))

        return textResult(
          JSON.stringify(
            {
              organizations,
              unassignedBots: snapshot.unassignedBots.map((bot) =>
                botView(services, bot, skillList)
              ),
              promptProfiles: snapshot.promptProfiles.map((profile) =>
                promptProfileView(services, profile)
              ),
              availableTools: {
                chief: availableTools(services, 'chief'),
                worker: availableTools(services, 'worker')
              },
              availableSkills: availableSkills(skillList)
            },
            null,
            2
          ),
          { organizationCount: organizations.length }
        )
      } catch (error) {
        return toolFailure('查看团队与成员', textParam(params, 'team') ?? null, error)
      }
    }
  }
}

function manageTeamTool(options: OrganizationToolOptions): unknown {
  const { identity, services } = options

  return {
    name: 'manage_team',
    label: '管理团队',
    description:
      '创建或编辑团队，不删除。action=create：必填 name，必须且只能给 newChief（新建 bot，可带 promptProfileId 与 customInstructions）或 existingChief（已有未分配 bot）之一；' +
      '创建后用 manage_member 添加成员，Chief 的工具 / 技能也用 manage_member 设置。action=update：必填 team；可改 name、description、chief（当前团队成员），' +
      '可用 addMembers 把未分配 bot 加入团队，或用 removeMembers 把普通成员移出团队（不能移出 Chief）。' +
      '只有系统管家可以调用。',
    exposure: 'direct',
    annotations: { readOnlyHint: false, openWorldHint: false },
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: [...TEAM_ACTIONS],
          description: 'create 新建、update 编辑。'
        },
        team: { type: 'string', description: 'update 必填：目标团队的 id 或名称。' },
        name: { type: 'string', description: 'create 必填、update 可选：团队名称，全局唯一。' },
        description: {
          type: 'string',
          description: '团队说明；update 时传空字符串表示清空。'
        },
        newChief: {
          type: 'object',
          description: 'create 用：新建一个 bot 作为 Chief；与 existingChief 二选一。',
          properties: {
            name: { type: 'string', description: 'Chief 名称。' },
            title: { type: 'string', description: '职位，例如「团队负责人」；可选。' },
            responsibilities: { type: 'string', description: '职责说明。' },
            promptProfileId: {
              type: 'string',
              description:
                '角色模板 id 或名称；先用 read_organization 查看 promptProfiles，优先复用模板。'
            },
            customInstructions: {
              type: 'string',
              description: '追加在角色模板与内置提示词后的少量补充指令；可选。'
            },
            systemPrompt: {
              type: 'string',
              description: '兼容旧调用，等同 customInstructions；新调用请用 customInstructions。'
            }
          },
          required: ['name', 'responsibilities'],
          additionalProperties: false
        },
        existingChief: {
          type: 'string',
          description: 'create 用：把一个已有未分配 bot（id 或名称）设为 Chief；与 newChief 二选一。'
        },
        chief: {
          type: 'string',
          description: 'update 用：新的 Chief，必须是当前团队成员（id 或名称）。'
        },
        addMembers: {
          type: 'array',
          items: { type: 'string' },
          description: 'update 用：加入团队的未分配 bot，每项是 id 或名称。'
        },
        removeMembers: {
          type: 'array',
          items: { type: 'string' },
          description: 'update 用：移出团队的普通成员，每项是 id 或名称；不能移出 Chief。'
        }
      },
      required: ['action'],
      additionalProperties: false
    },
    async execute(
      _toolCallId: string,
      params: Record<string, unknown>
    ): Promise<ToolResult> {
      let target: string | null = textParam(params, 'team') ?? textParam(params, 'name') ?? null
      try {
        assertSystem(identity)
        const action = actionParam(params, TEAM_ACTIONS)

        if (action === 'create') {
          const name = requiredText(params, 'name', '团队名称')
          target = name
          const existingChief = textParam(params, 'existingChief')
          const newChief = draftParam(params, 'newChief')
          if ((existingChief === undefined) === (newChief === undefined)) {
            throw new ToolArgumentError(
              '必须且只能提供 existingChief 或 newChief 其中之一。'
            )
          }
          const input: CreateOrganizationInput = { name }
          const description = stringAllowEmpty(params, 'description')
          if (description !== undefined) input.description = description
          if (existingChief !== undefined) {
            input.existingChiefBotId = resolveUnassignedBot(
              services,
              existingChief,
              'Chief'
            ).id
          }
          if (newChief !== undefined) {
            if (newChief.promptProfileId) {
              newChief.promptProfileId = resolvePromptProfile(
                services,
                newChief.promptProfileId,
                'chief'
              ).id
            }
            input.newChief = newChief
          }

          const outcome = await services.actions.execute({
            kind: 'create_organization',
            input
          })
          const created =
            services.repo.listOrganizations().find((organization) => organization.name === name) ??
            null
          return textResult(
            JSON.stringify(
              {
                status: outcome.status,
                message: outcome.message,
                organization: created ? teamSummary(created) : null
              },
              null,
              2
            ),
            created ? { organizationId: created.id } : {}
          )
        }

        const teamRef = requiredText(params, 'team', '目标团队')
        target = teamRef
        const organization = resolveOrganization(services.repo, teamRef)
        if (organization.isSystem) {
          throw new ToolArgumentError(`「${organization.name}」是系统团队，不能编辑。`)
        }
        const input: UpdateOrganizationInput = { organizationId: organization.id }
        const name = textParam(params, 'name')
        if (name !== undefined) input.name = name
        const description = stringAllowEmpty(params, 'description')
        if (description !== undefined) input.description = description
        const chief = textParam(params, 'chief')
        if (chief !== undefined) input.chiefBotId = resolveTeamMember(organization, chief).id
        const addMembers = optionalStringList(params, 'addMembers', '未分配 bot 的 id 或名称')
        if (addMembers !== undefined) {
          input.addMemberBotIds = addMembers.map(
            (ref) => resolveUnassignedBot(services, ref, '成员').id
          )
        }
        const removeMembers = optionalStringList(
          params,
          'removeMembers',
          '当前成员的 id 或名称'
        )
        if (removeMembers !== undefined) {
          input.removeMemberBotIds = removeMembers.map(
            (ref) => resolveTeamMember(organization, ref).id
          )
        }

        const outcome = await services.actions.execute({
          kind: 'update_organization',
          input
        })
        const updated =
          services.repo.getOrganization(organization.id) ?? organization
        return textResult(
          JSON.stringify(
            {
              status: outcome.status,
              message: outcome.message,
              organization: teamSummary(updated)
            },
            null,
            2
          ),
          { organizationId: updated.id }
        )
      } catch (error) {
        return toolFailure('管理团队', target, error)
      }
    }
  }
}

function manageMemberTool(options: OrganizationToolOptions): unknown {
  const { identity, services } = options

  return {
    name: 'manage_member',
    label: '管理成员',
    description:
      '创建或编辑团队成员，不删除。action=create：必填 team、name、responsibilities；可传 title、promptProfileId、customInstructions、tools、skills。' +
      'action=update：必填 member（bot id 或名称）；可改 name、title、responsibilities、promptProfileId、customInstructions、tools、skills。' +
      'tools / skills 传数组表示精确替换：传空数组就是全部关闭，省略表示不改。' +
      '工具只能从该成员角色允许的目录里选（先用 read_organization 查看），技能必须是可用且非 manualOnly 的技能。' +
      'promptProfileId 是结构化角色模板；customInstructions 只放模板未覆盖的少量补充。只有系统管家可以调用。',
    exposure: 'direct',
    annotations: { readOnlyHint: false, openWorldHint: false },
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: [...MEMBER_ACTIONS],
          description: 'create 新建、update 编辑。'
        },
        team: { type: 'string', description: 'create 必填：目标团队 id 或名称。' },
        member: { type: 'string', description: 'update 必填：成员 bot id 或名称。' },
        name: { type: 'string', description: 'create 必填、update 可选：成员名称，团队内唯一。' },
        title: { type: 'string', description: '职位；可选。update 传空字符串恢复为「成员」。' },
        responsibilities: {
          type: 'string',
          description: 'create 必填、update 可选：职责说明。'
        },
        promptProfileId: {
          type: 'string',
          description:
            '角色模板 id 或名称；先用 read_organization 查看 promptProfiles。update 传空字符串表示清除模板。'
        },
        customInstructions: {
          type: 'string',
          description:
            '追加在角色模板与内置提示词后的少量补充指令；update 传空字符串表示清空。'
        },
        systemPrompt: {
          type: 'string',
          description: '兼容旧调用，等同 customInstructions；新调用请用 customInstructions。'
        },
        tools: {
          type: 'array',
          items: { type: 'string' },
          description: '精确设置该成员的工具 id 列表；空数组表示全部关闭，省略表示不改。'
        },
        skills: {
          type: 'array',
          items: { type: 'string' },
          description: '精确设置该成员的技能 id 列表；空数组表示全部关闭，省略表示不改。'
        }
      },
      required: ['action'],
      additionalProperties: false
    },
    async execute(
      _toolCallId: string,
      params: Record<string, unknown>
    ): Promise<ToolResult> {
      let target: string | null = textParam(params, 'member') ?? textParam(params, 'name') ?? null
      try {
        assertSystem(identity)
        const action = actionParam(params, MEMBER_ACTIONS)

        if (action === 'create') {
          const teamRef = requiredText(params, 'team', '目标团队')
          const organization = resolveOrganization(services.repo, teamRef)
          if (organization.isSystem) {
            throw new ToolArgumentError(`「${organization.name}」是系统团队，不能新增成员。`)
          }
          const name = requiredText(params, 'name', '成员名称')
          target = name
          const input: CreateBotInput = {
            name,
            responsibilities: requiredText(params, 'responsibilities', '职责说明'),
            organizationId: organization.id
          }
          const title = textParam(params, 'title')
          if (title !== undefined) input.title = title
          const customInstructions =
            stringAllowEmpty(params, 'customInstructions') ??
            stringAllowEmpty(params, 'systemPrompt')
          if (customInstructions !== undefined) input.systemPrompt = customInstructions
          const profileRef = stringAllowEmpty(params, 'promptProfileId')
          if (profileRef) {
            input.promptProfileId = resolvePromptProfile(services, profileRef, 'worker').id
          }
          const tools = optionalStringList(params, 'tools', '工具 id')
          if (tools !== undefined) input.toolIds = tools
          const skills = optionalStringList(params, 'skills', '技能 id')
          if (skills !== undefined) input.skillIds = skills

          const outcome = await services.actions.execute({
            kind: 'create_bot',
            input
          })
          const created =
            services.repo
              .getOrganization(organization.id)
              ?.bots.find((bot) => !bot.isChief && bot.name === name) ?? null
          const skillList = await listSkillsOrEmpty(services)
          return textResult(
            JSON.stringify(
              {
                status: outcome.status,
                message: outcome.message,
                organizationId: organization.id,
                member: created ? botView(services, created, skillList) : null
              },
              null,
              2
            ),
            created
              ? { organizationId: organization.id, memberId: created.id }
              : { organizationId: organization.id }
          )
        }

        const memberRef = requiredText(params, 'member', '成员')
        target = memberRef
        const bot = resolveManagedBot(services, memberRef)
        if (bot.organizationId) {
          const team = services.repo.getOrganization(bot.organizationId)
          if (team?.isSystem) {
            throw new ToolArgumentError(`「${team.name}」是系统团队，不能编辑其成员。`)
          }
        }
        const input: UpdateBotInput = { botId: bot.id }
        const name = textParam(params, 'name')
        if (name !== undefined) input.name = name
        const title = stringAllowEmpty(params, 'title')
        if (title !== undefined) input.title = title
        const responsibilities = textParam(params, 'responsibilities')
        if (responsibilities !== undefined) input.responsibilities = responsibilities
        const customInstructions =
          stringAllowEmpty(params, 'customInstructions') ??
          stringAllowEmpty(params, 'systemPrompt')
        if (customInstructions !== undefined) input.systemPrompt = customInstructions
        const profileRef = stringAllowEmpty(params, 'promptProfileId')
        if (profileRef !== undefined) {
          input.promptProfileId = profileRef
            ? resolvePromptProfile(services, profileRef, bot.isChief ? 'chief' : 'worker').id
            : null
        }
        const tools = optionalStringList(params, 'tools', '工具 id')
        if (tools !== undefined) input.toolIds = tools
        const skills = optionalStringList(params, 'skills', '技能 id')
        if (skills !== undefined) input.skillIds = skills

        const outcome = await services.actions.execute({ kind: 'update_bot', input })
        const updated = services.repo.getBot(bot.id) ?? bot
        const skillList = await listSkillsOrEmpty(services)
        return textResult(
          JSON.stringify(
            {
              status: outcome.status,
              message: outcome.message,
              member: botView(services, updated, skillList)
            },
            null,
            2
          ),
          { memberId: updated.id }
        )
      } catch (error) {
        return toolFailure('管理成员', target, error)
      }
    }
  }
}

function managePromptProfileTool(options: OrganizationToolOptions): unknown {
  const { identity, services } = options

  return {
    name: 'manage_prompt_profile',
    label: '管理角色模板',
    description:
      '管理可复用的角色模板（简介 + 职责），不删除内置平台规则。action=list 查看模板与使用情况；' +
      'action=create 必填 name，并至少填写 description / responsibilities 之一；' +
      'action=update 必填 profile，可改名称、简介、适用角色、职责；action=delete 必填 profile，使用它的成员会回到无模板状态。' +
      '模板适用于多个成员时优先复用。只有系统管家可以调用。',
    exposure: 'direct',
    annotations: { readOnlyHint: false, openWorldHint: false },
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: [...PROFILE_ACTIONS],
          description: 'list 查看、create 新建、update 编辑、delete 删除。'
        },
        profile: {
          type: 'string',
          description: 'update / delete 必填：模板 id 或名称。'
        },
        name: { type: 'string', description: 'create 必填、update 可选：模板名称，全局唯一。' },
        description: { type: 'string', description: '模板简介：这个岗位适合做什么；可选。' },
        appliesTo: {
          type: 'string',
          enum: ['chief', 'worker', 'any'],
          description: '适用角色；默认 any。'
        },
        responsibilities: {
          type: 'array',
          items: { type: 'string' },
          description: '职责清单；每项一条。'
        }
      },
      required: ['action'],
      additionalProperties: false
    },
    async execute(
      _toolCallId: string,
      params: Record<string, unknown>
    ): Promise<ToolResult> {
      let target: string | null = textParam(params, 'profile') ?? textParam(params, 'name') ?? null
      try {
        assertSystem(identity)
        const action = actionParam(params, PROFILE_ACTIONS)

        if (action === 'list') {
          const profiles = services.repo
            .listPromptProfiles()
            .map((profile) => promptProfileView(services, profile))
          return textResult(JSON.stringify({ profiles }, null, 2), {
            profileCount: profiles.length
          })
        }

        if (action === 'create') {
          const input: CreatePromptProfileInput = {
            name: requiredText(params, 'name', '角色模板名称')
          }
          target = input.name
          const description = stringAllowEmpty(params, 'description')
          if (description !== undefined) input.description = description
          const appliesTo = textParam(params, 'appliesTo')
          if (appliesTo !== undefined) {
            if (!['chief', 'worker', 'any'].includes(appliesTo)) {
              throw new ToolArgumentError('appliesTo 只能是 chief、worker 或 any。')
            }
            input.appliesTo = appliesTo as CreatePromptProfileInput['appliesTo']
          }
          const responsibilities = optionalStringList(params, 'responsibilities', '职责')
          if (responsibilities !== undefined) input.responsibilities = responsibilities

          const outcome = await services.actions.execute({
            kind: 'create_prompt_profile',
            input
          })
          const created = services.repo
            .listPromptProfiles()
            .find((profile) => profile.name === input.name) ?? null
          return textResult(
            JSON.stringify(
              {
                status: outcome.status,
                message: outcome.message,
                profile: created ? promptProfileView(services, created) : null
              },
              null,
              2
            ),
            created ? { profileId: created.id } : {}
          )
        }

        const ref = requiredText(params, 'profile', '角色模板')
        const current = resolvePromptProfileAny(services, ref)
        target = current.name

        if (action === 'delete') {
          const usedBy = profileUsage(services, current.id)
          const outcome = await services.actions.execute({
            kind: 'delete_prompt_profile',
            input: { profileId: current.id }
          })
          return textResult(
            JSON.stringify(
              {
                status: outcome.status,
                message: outcome.message,
                deleted: { profileId: current.id, name: current.name, usedBy }
              },
              null,
              2
            ),
            { profileId: current.id }
          )
        }

        const input: UpdatePromptProfileInput = { profileId: current.id }
        const name = textParam(params, 'name')
        if (name !== undefined) input.name = name
        const description = stringAllowEmpty(params, 'description')
        if (description !== undefined) input.description = description
        const appliesTo = textParam(params, 'appliesTo')
        if (appliesTo !== undefined) {
          if (!['chief', 'worker', 'any'].includes(appliesTo)) {
            throw new ToolArgumentError('appliesTo 只能是 chief、worker 或 any。')
          }
          input.appliesTo = appliesTo as UpdatePromptProfileInput['appliesTo']
        }
        const responsibilities = optionalStringList(params, 'responsibilities', '职责')
        if (responsibilities !== undefined) input.responsibilities = responsibilities

        const outcome = await services.actions.execute({
          kind: 'update_prompt_profile',
          input
        })
        const updated = services.repo.getPromptProfile(current.id) ?? current
        return textResult(
          JSON.stringify(
            {
              status: outcome.status,
              message: outcome.message,
              profile: promptProfileView(services, updated)
            },
            null,
            2
          ),
          { profileId: updated.id }
        )
      } catch (error) {
        return toolFailure('管理角色模板', target, error)
      }
    }
  }
}

export function createOrganizationTools(options: OrganizationToolOptions): unknown[] {
  return [
    readOrganizationTool(options),
    manageTeamTool(options),
    manageMemberTool(options),
    managePromptProfileTool(options)
  ]
}