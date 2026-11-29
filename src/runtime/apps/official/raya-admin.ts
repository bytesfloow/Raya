/**
 * 官方 raya 应用的团队 / 模型管理命令实现。
 *
 * 这些函数只整理参数并调用 ProposalService；真正的写入和确认卡片规则
 * 与界面、旧 Main bot 工具完全共用同一套服务。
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
  OrganizationView,
  UpdateBotInput,
  UpdateOrganizationInput
} from '../../../shared/organization'
import type { GrantAppInput, RevokeAppInput } from '../../../shared/apps'
import { APP_DEV_BOT_ID } from '../../../shared/apps'
import type { ModelRef, ModelSettingsInput } from '../../../shared/model-settings'
import type { OrganizationRepository } from '../../../persistence'
import type { ProposalOutcome, ProposalPayload, ProposalService } from '../../organization/proposals'
import type { ModelSettingsService } from '../../settings/model-settings'
import { RayaCliError, CLI_EXIT } from '../cli'

export function botBrief(bot: BotRecord): Record<string, unknown> {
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

export function describeOrganizations(repo: OrganizationRepository): Record<string, unknown> {
  const snapshot = repo.getSnapshotBase()
  const organizations = snapshot.organizations.map((organization) => {
    const chief = organization.bots.find((bot) => bot.isChief)
    return {
      id: organization.id,
      name: organization.name,
      description: organization.description,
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
    constraints: [
      'Main bot 不属于任何团队',
      '每个团队有且仅有一个 Chief',
      '一个 bot 同一时间只能属于一个团队',
      '团队之间不能互相派发',
      '团队内只有 Chief 可向其他成员派发，worker 不能互派'
    ]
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
  if (!text) throw new RayaCliError('usage', '请指明 bot（id 或名称）。', CLI_EXIT.usage)
  const bot = allBots(repo).find((item) => item.id === text || item.name === text)
  if (!bot) throw new RayaCliError('not_found', `找不到 bot「${text}」。`, CLI_EXIT.notFound)
  return bot
}

/** 与旧 Main bot 工具一致：Chief / Main bot 不能单独移动、复制或删除。 */
export function resolveManageableMember(repo: OrganizationRepository, ref: string): BotRecord {
  const bot = resolveBot(repo, ref)
  if (bot.isMain) {
    throw new RayaCliError(
      'forbidden',
      'Main bot 是系统内置角色，不能移动、复制或删除。',
      CLI_EXIT.forbidden
    )
  }
  if (bot.id === APP_DEV_BOT_ID) {
    throw new RayaCliError(
      'forbidden',
      '「应用开发」是系统内置 bot，不能移动、复制或删除。',
      CLI_EXIT.forbidden
    )
  }
  if (bot.isChief) {
    throw new RayaCliError(
      'forbidden',
      `「${bot.name}」是 Chief，不能单独移动、复制或删除；只能复制或删除整个团队。`,
      CLI_EXIT.forbidden
    )
  }
  return bot
}

export function resolveOrganization(repo: OrganizationRepository, ref: string): OrganizationView {
  const text = (ref ?? '').trim()
  if (!text) throw new RayaCliError('usage', '请指明团队（id 或名称）。', CLI_EXIT.usage)
  const organization = repo
    .listOrganizations()
    .find((item) => item.id === text || item.name === text)
  if (!organization) {
    throw new RayaCliError('not_found', `找不到团队「${text}」。`, CLI_EXIT.notFound)
  }
  return organization
}

export function resolveAppRef(repo: OrganizationRepository, ref: string) {
  const text = (ref ?? '').trim()
  if (!text) throw new RayaCliError('usage', '请指明应用（id、命令或名称）。', CLI_EXIT.usage)
  const app =
    repo.getApp(text) ??
    repo.getAppByCommand(text) ??
    repo.listApps().find((item) => item.name === text) ??
    null
  if (!app) throw new RayaCliError('not_found', `找不到应用「${text}」。`, CLI_EXIT.notFound)
  return app
}

export interface ProposalCommandResult {
  status: ProposalOutcome['status']
  proposalId: string
  message: string
  changesApplied: boolean
}

export async function runProposal(
  proposals: ProposalService,
  payload: ProposalPayload,
  signal?: AbortSignal,
  conversationId?: string
): Promise<ProposalCommandResult> {
  const outcome = await proposals.propose(payload, signal, conversationId)
  const result: ProposalCommandResult = {
    status: outcome.status,
    proposalId: outcome.proposal.id,
    message: outcome.message,
    changesApplied: outcome.status === 'applied'
  }
  if (outcome.status !== 'applied') {
    throw new RayaCliError(
      outcome.status === 'rejected' ? 'rejected' : outcome.status,
      outcome.message,
      CLI_EXIT.notApplied
    )
  }
  return result
}

export function parseJsonObject(raw: string, label: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(raw) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('not object')
    }
    return parsed as Record<string, unknown>
  } catch {
    throw new RayaCliError('usage', `${label} 必须是 JSON 对象。`, CLI_EXIT.usage)
  }
}

export function parseJsonArray(raw: string, label: string): unknown[] {
  try {
    const parsed = JSON.parse(raw) as unknown
    if (!Array.isArray(parsed)) throw new Error('not array')
    return parsed
  } catch {
    throw new RayaCliError('usage', `${label} 必须是 JSON 数组。`, CLI_EXIT.usage)
  }
}

/* ------------------------------- 团队管理 ------------------------------- */

export async function createBot(
  repo: OrganizationRepository,
  proposals: ProposalService,
  input: {
    name: string
    title?: string
    responsibilities: string
    team?: string
    unassigned?: boolean
  },
  signal?: AbortSignal
): Promise<ProposalCommandResult> {
  const organizationId = input.unassigned
    ? null
    : input.team === undefined
      ? undefined
      : resolveOrganization(repo, input.team).id
  const payload: CreateBotInput = {
    name: input.name,
    title: input.title,
    responsibilities: input.responsibilities,
    organizationId
  }
  return runProposal(proposals, { kind: 'create_bot', input: payload }, signal)
}

export async function updateBot(
  repo: OrganizationRepository,
  proposals: ProposalService,
  input: {
    bot: string
    name?: string
    title?: string
    responsibilities?: string
    team?: string
    unassigned?: boolean
  },
  signal?: AbortSignal
): Promise<ProposalCommandResult> {
  const bot = resolveBot(repo, input.bot)
  const payload: UpdateBotInput = { botId: bot.id }
  if (input.name !== undefined) payload.name = input.name
  if (input.title !== undefined) payload.title = input.title
  if (input.responsibilities !== undefined) payload.responsibilities = input.responsibilities
  if (input.unassigned) payload.organizationId = null
  else if (input.team !== undefined) payload.organizationId = resolveOrganization(repo, input.team).id
  return runProposal(proposals, { kind: 'update_bot', input: payload }, signal)
}

export async function deleteBot(
  repo: OrganizationRepository,
  proposals: ProposalService,
  input: { bot: string; reason?: string },
  signal?: AbortSignal
): Promise<ProposalCommandResult> {
  const bot = resolveBot(repo, input.bot)
  const payload: DeleteBotInput = { botId: bot.id, reason: input.reason }
  return runProposal(proposals, { kind: 'delete_bot', input: payload }, signal)
}

export async function createOrganization(
  _repo: OrganizationRepository,
  proposals: ProposalService,
  input: CreateOrganizationInput,
  signal?: AbortSignal
): Promise<ProposalCommandResult> {
  return runProposal(proposals, { kind: 'create_organization', input }, signal)
}

export async function updateOrganization(
  _repo: OrganizationRepository,
  proposals: ProposalService,
  input: UpdateOrganizationInput,
  signal?: AbortSignal
): Promise<ProposalCommandResult> {
  return runProposal(proposals, { kind: 'update_organization', input }, signal)
}

export async function copyMember(
  repo: OrganizationRepository,
  proposals: ProposalService,
  input: { bot: string; to: string; name: string },
  signal?: AbortSignal
): Promise<ProposalCommandResult> {
  const bot = resolveManageableMember(repo, input.bot)
  const target = resolveOrganization(repo, input.to)
  const payload: CopyMemberInput = {
    botId: bot.id,
    toOrganizationId: target.id,
    name: input.name.trim() || `${bot.name}（副本）`
  }
  return runProposal(proposals, { kind: 'copy_member', input: payload }, signal)
}

export async function moveMember(
  repo: OrganizationRepository,
  proposals: ProposalService,
  input: { bot: string; to: string },
  signal?: AbortSignal
): Promise<ProposalCommandResult> {
  const bot = resolveManageableMember(repo, input.bot)
  const target = resolveOrganization(repo, input.to)
  const payload: MoveMemberInput = { botId: bot.id, toOrganizationId: target.id }
  return runProposal(proposals, { kind: 'move_member', input: payload }, signal)
}

export async function deleteMember(
  repo: OrganizationRepository,
  proposals: ProposalService,
  input: { bot: string; reason?: string },
  signal?: AbortSignal
): Promise<ProposalCommandResult> {
  const bot = resolveManageableMember(repo, input.bot)
  const payload: DeleteMemberInput = { botId: bot.id, reason: input.reason }
  return runProposal(proposals, { kind: 'delete_member', input: payload }, signal)
}

export async function copyOrganization(
  repo: OrganizationRepository,
  proposals: ProposalService,
  input: { team: string; name?: string },
  signal?: AbortSignal
): Promise<ProposalCommandResult> {
  const organization = resolveOrganization(repo, input.team)
  const payload: CopyOrganizationInput = {
    organizationId: organization.id,
    name: input.name?.trim() || `${organization.name}（副本）`
  }
  return runProposal(proposals, { kind: 'copy_organization', input: payload }, signal)
}

export async function deleteOrganization(
  repo: OrganizationRepository,
  proposals: ProposalService,
  input: { team: string },
  signal?: AbortSignal
): Promise<ProposalCommandResult> {
  const organization = resolveOrganization(repo, input.team)
  const payload: DeleteOrganizationInput = { organizationId: organization.id }
  return runProposal(proposals, { kind: 'delete_organization', input: payload }, signal)
}

/* ------------------------------- 应用管理 ------------------------------- */

export async function grantApp(
  repo: OrganizationRepository,
  proposals: ProposalService,
  input: { app: string; bot: string },
  signal?: AbortSignal
): Promise<ProposalCommandResult> {
  const app = resolveAppRef(repo, input.app)
  const bot = resolveBot(repo, input.bot)
  const payload: GrantAppInput = { appId: app.id, botId: bot.id, grantedBy: 'raya-cli' }
  return runProposal(proposals, { kind: 'grant_app', input: payload }, signal)
}

export async function revokeApp(
  repo: OrganizationRepository,
  proposals: ProposalService,
  input: { app: string; bot: string },
  signal?: AbortSignal
): Promise<ProposalCommandResult> {
  const app = resolveAppRef(repo, input.app)
  const bot = resolveBot(repo, input.bot)
  const payload: RevokeAppInput = { appId: app.id, botId: bot.id, revokedBy: 'raya-cli' }
  return runProposal(proposals, { kind: 'revoke_app', input: payload }, signal)
}

/* ------------------------------- 模型设置 ------------------------------- */

export function describeCatalog(modelSettings: ModelSettingsService): Record<string, unknown> {
  const catalog = modelSettings.getCatalog()
  const providers = catalog.providers.map((provider) => ({
    id: provider.id,
    name: provider.name,
    keyRequired: provider.keyRequired,
    configured: provider.configured,
    modelCount: provider.models.length,
    models: provider.models.slice(0, 40).map((model) => model.id),
    truncated: provider.models.length > 40
  }))
  return { providers, source: catalog.source }
}

export function resolveModelChoice(
  modelSettings: ModelSettingsService,
  providerRef: string | undefined,
  modelRef: string | undefined
): ModelRef {
  const catalog = modelSettings.getCatalog()
  const current = modelSettings.getView()
  const providerText = (providerRef ?? '').trim()
  const modelText = (modelRef ?? '').trim()
  if (!providerText && !modelText) {
    if (!current.customized) {
      throw new RayaCliError('usage', '尚未指定模型，请说出提供商或模型名称。', CLI_EXIT.usage)
    }
    return { providerId: current.defaultProviderId, modelId: current.defaultModelId }
  }

  if (providerText) {
    const provider = catalog.providers.find(
      (item) =>
        item.id.toLowerCase() === providerText.toLowerCase() ||
        item.name.toLowerCase() === providerText.toLowerCase()
    )
    if (!provider) {
      throw new RayaCliError(
        'not_found',
        `本机 PI 不支持提供商「${providerText}」。`,
        CLI_EXIT.notFound
      )
    }
    if (!modelText) {
      return {
        providerId: provider.id,
        modelId:
          current.customized && current.defaultProviderId === provider.id
            ? current.defaultModelId
            : provider.models[0].id
      }
    }
    const model =
      provider.models.find((item) => item.id === modelText) ??
      provider.models.find((item) => item.name.toLowerCase() === modelText.toLowerCase())
    if (!model) {
      throw new RayaCliError(
        'not_found',
        `本机 PI 的「${provider.name}」不支持模型「${modelText}」。`,
        CLI_EXIT.notFound
      )
    }
    return { providerId: provider.id, modelId: model.id }
  }

  const matches: Array<{ providerId: string; providerName: string; modelId: string }> = []
  for (const provider of catalog.providers) {
    const model =
      provider.models.find((item) => item.id === modelText) ??
      provider.models.find((item) => item.name.toLowerCase() === modelText.toLowerCase())
    if (model) {
      matches.push({ providerId: provider.id, providerName: provider.name, modelId: model.id })
    }
  }
  if (matches.length === 0) {
    throw new RayaCliError('not_found', `本机 PI 不支持模型「${modelText}」。`, CLI_EXIT.notFound)
  }
  if (matches.length > 1) {
    throw new RayaCliError(
      'usage',
      `「${modelText}」在多个提供商里都存在（${matches
        .map((entry) => entry.providerName)
        .slice(0, 6)
        .join('、')}），请同时指定提供商。`,
      CLI_EXIT.usage
    )
  }
  return { providerId: matches[0].providerId, modelId: matches[0].modelId }
}

function resolveProviderId(modelSettings: ModelSettingsService, ref: string): string {
  const text = (ref ?? '').trim()
  const provider = modelSettings
    .getCatalog()
    .providers.find(
      (item) =>
        item.id.toLowerCase() === text.toLowerCase() ||
        item.name.toLowerCase() === text.toLowerCase()
    )
  if (!provider) {
    throw new RayaCliError('not_found', `本机 PI 不支持提供商「${text}」。`, CLI_EXIT.notFound)
  }
  return provider.id
}

function resolveModelId(
  modelSettings: ModelSettingsService,
  providerId: string,
  ref: string
): string {
  const text = (ref ?? '').trim()
  const provider = modelSettings.getCatalog().providers.find((item) => item.id === providerId)
  const model = provider?.models.find(
    (item) => item.id === text || item.name.toLowerCase() === text.toLowerCase()
  )
  if (!model) {
    throw new RayaCliError(
      'not_found',
      `本机 PI 的「${provider?.name ?? providerId}」不支持模型「${text}」。`,
      CLI_EXIT.notFound
    )
  }
  return model.id
}

export function resolveOperations(
  modelSettings: ModelSettingsService,
  repo: OrganizationRepository,
  raw: unknown
): NonNullable<ModelSettingsInput['operations']> {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new RayaCliError('usage', 'operations 需要是非空数组。', CLI_EXIT.usage)
  }
  return (raw as Array<Record<string, unknown>>).map((item) => {
    const kind = String(item.kind ?? '')
    switch (kind) {
      case 'bind_provider': {
        const providerId = resolveProviderId(modelSettings, String(item.providerId ?? ''))
        const preselected = Array.isArray(item.preselected)
          ? item.preselected.map((id) => resolveModelId(modelSettings, providerId, String(id)))
          : []
        const apiKey = item.apiKey === undefined || item.apiKey === null ? null : String(item.apiKey)
        return { kind, providerId, preselected, apiKey }
      }
      case 'set_preselected': {
        const providerId = resolveProviderId(modelSettings, String(item.providerId ?? ''))
        const preselected = Array.isArray(item.preselected)
          ? item.preselected.map((id) => resolveModelId(modelSettings, providerId, String(id)))
          : []
        return { kind, providerId, preselected }
      }
      case 'set_default': {
        const providerId = resolveProviderId(modelSettings, String(item.providerId ?? ''))
        return {
          kind,
          providerId,
          modelId: resolveModelId(modelSettings, providerId, String(item.modelId ?? ''))
        }
      }
      case 'set_override': {
        const botId = resolveBot(repo, String(item.botId ?? '')).id
        if (item.clear === true) return { kind, botId, ref: null }
        const providerId = resolveProviderId(modelSettings, String(item.providerId ?? ''))
        return {
          kind,
          botId,
          ref: {
            providerId,
            modelId: resolveModelId(modelSettings, providerId, String(item.modelId ?? ''))
          }
        }
      }
      case 'save_key': {
        const providerId = resolveProviderId(modelSettings, String(item.providerId ?? ''))
        if (item.apiKey === undefined) return { kind, providerId }
        const apiKey = item.apiKey === null ? null : String(item.apiKey)
        return { kind, providerId, apiKey }
      }
      case 'remove_provider':
        return { kind, providerId: resolveProviderId(modelSettings, String(item.providerId ?? '')) }
      default:
        throw new RayaCliError(
          'usage',
          `不支持的供应商 / 模型操作「${kind}」。`,
          CLI_EXIT.usage
        )
    }
  })
}

export async function proposeModelSettings(
  repo: OrganizationRepository,
  proposals: ProposalService,
  modelSettings: ModelSettingsService,
  raw: Record<string, unknown>,
  signal?: AbortSignal
): Promise<ProposalCommandResult> {
  if (Array.isArray(raw.operations) && raw.operations.length > 0) {
    const operations = resolveOperations(modelSettings, repo, raw.operations)
    modelSettings.previewOperations(operations)
    const view = modelSettings.getView()
    const input: ModelSettingsInput = {
      defaultProviderId: view.defaultProviderId,
      defaultModelId: view.defaultModelId,
      overrides: {},
      operations
    }
    for (const [botId, ref] of Object.entries(view.overrides)) input.overrides[botId] = { ...ref }
    return runProposal(proposals, { kind: 'model_settings', input }, signal)
  }

  const view = modelSettings.getView()
  const input: ModelSettingsInput = {
    defaultProviderId: String(raw.defaultProviderId ?? view.defaultProviderId),
    defaultModelId: String(raw.defaultModelId ?? view.defaultModelId),
    overrides: {},
    apiKeys: {}
  }
  if (!input.defaultProviderId || !input.defaultModelId) {
    const current = resolveModelChoice(modelSettings, undefined, undefined)
    input.defaultProviderId = current.providerId
    input.defaultModelId = current.modelId
  } else {
    const resolved = resolveModelChoice(
      modelSettings,
      input.defaultProviderId,
      input.defaultModelId
    )
    input.defaultProviderId = resolved.providerId
    input.defaultModelId = resolved.modelId
  }
  for (const [botId, ref] of Object.entries(view.overrides)) input.overrides[botId] = { ...ref }
  if (Array.isArray(raw.overrides)) {
    for (const item of raw.overrides as Array<Record<string, unknown>>) {
      const bot = resolveBot(repo, String(item.botId ?? ''))
      if (item.clear === true) {
        input.overrides[bot.id] = null
        continue
      }
      input.overrides[bot.id] = resolveModelChoice(
        modelSettings,
        item.providerId === undefined ? undefined : String(item.providerId),
        item.modelId === undefined ? undefined : String(item.modelId)
      )
    }
  }
  if (raw.apiKeys && typeof raw.apiKeys === 'object' && !Array.isArray(raw.apiKeys)) {
    for (const [providerRef, key] of Object.entries(raw.apiKeys as Record<string, unknown>)) {
      const provider = modelSettings
        .getCatalog()
        .providers.find(
          (item) =>
            item.id === providerRef ||
            item.name.toLowerCase() === String(providerRef).toLowerCase()
        )
      if (!provider) {
        throw new RayaCliError(
          'not_found',
          `本机 PI 不支持提供商「${providerRef}」。`,
          CLI_EXIT.notFound
        )
      }
      if (!provider.keyRequired) {
        throw new RayaCliError(
          'usage',
          `「${provider.name}」不需要在此填写密钥。`,
          CLI_EXIT.usage
        )
      }
      input.apiKeys![provider.id] = String(key ?? '')
    }
  }
  modelSettings.validate(input)
  return runProposal(proposals, { kind: 'model_settings', input }, signal)
}