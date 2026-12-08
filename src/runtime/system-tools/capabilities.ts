/**
 * 系统工具能力表。
 *
 * 一个能力只在这里定义一次：工具名、说明、参数 schema 与处理函数。
 * 处理函数直接调用运行时服务；身份由当前会话注入，不接受模型传入。
 */
import type { ModelKeyRequestPort, ModelSettingsService } from '../settings/model-settings'
import type { ProviderKeyRequestService } from '../provider-keys/types'
import type { AgentIdentity } from '../agent-tools/support'
import type { VaultRequestParams, VaultRequestService } from '../vault/types'
import { SystemToolError } from './errors'

export type SystemToolExposure = 'direct' | 'deferred'

export interface SystemToolContext {
  identity: AgentIdentity
  /** 只有系统管理工具会用到；Chief / worker 的保险库工具不要求注入。 */
  modelSettings?: ModelSettingsService
  vault: VaultRequestService
  /** 供应商密钥卡片；只有系统管家的 provider 写工具会用到。 */
  providerKeys?: ProviderKeyRequestService
}

export interface SystemToolCall {
  /** 工具被取消时触发；长请求应据此清理。 */
  signal?: AbortSignal
}

export interface CapabilitySpec {
  /** 旧命令路径，保留用于生成描述与稳定排序。 */
  command: string[]
  /** 稳定标识，例如 provider.list。 */
  method: string
  title: string
  description: string
  usage: string
  paramsSchema: Record<string, unknown>
  resultSchema?: Record<string, unknown>
  handler: (
    params: unknown,
    ctx: SystemToolContext,
    call?: SystemToolCall
  ) => Promise<unknown> | unknown
}

/** 对外暴露给工具装配层的完整能力。 */
export interface SystemCapability extends CapabilitySpec {
  name: string
  label: string
  exposure: SystemToolExposure
  readOnly: boolean
}

function assertNoParams(params: unknown): void {
  if (params === undefined || params === null) return
  if (
    typeof params !== 'object' ||
    Array.isArray(params) ||
    Object.keys(params).length > 0
  ) {
    throw new SystemToolError('usage', '这个工具不接受参数。')
  }
}

function assertSystem(ctx: SystemToolContext): AgentIdentity {
  if (ctx.identity.role !== 'system') {
    throw new SystemToolError('forbidden', '只有系统管家可以使用这个工具。')
  }
  return ctx.identity
}

function requireModelSettings(ctx: SystemToolContext): ModelSettingsService {
  if (!ctx.modelSettings) {
    throw new SystemToolError('failed', '模型设置服务未注入，系统管理工具不可用。')
  }
  return ctx.modelSettings
}

function requireProviderKeys(ctx: SystemToolContext): ProviderKeyRequestService {
  if (!ctx.providerKeys) {
    throw new SystemToolError('failed', '供应商密钥卡片服务未注入，系统管理工具不可用。')
  }
  return ctx.providerKeys
}

function readRecord(params: unknown, _command: string): Record<string, unknown> {
  if (params === undefined || params === null) return {}
  if (typeof params !== 'object' || Array.isArray(params)) {
    throw new SystemToolError('usage', '工具参数无效。', '检查工具参数后重试。')
  }
  return params as Record<string, unknown>
}

function assertOnly(
  record: Record<string, unknown>,
  allowed: readonly string[],
  _command: string
): void {
  for (const key of Object.keys(record)) {
    if (!allowed.includes(key)) {
      throw new SystemToolError(
        'usage',
        `未知参数「${key}」。`,
        '检查工具参数后重试。'
      )
    }
  }
}

function readText(
  record: Record<string, unknown>,
  key: string,
  label: string,
  _command: string
): string {
  const value = record[key]
  if (typeof value !== 'string' || !value.trim()) {
    throw new SystemToolError('usage', `${label}不能为空。`, '检查工具参数后重试。')
  }
  return value.trim()
}

function readOptionalText(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key]
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string') return undefined
  const text = value.trim()
  return text || undefined
}

function readBoolean(
  record: Record<string, unknown>,
  key: string,
  label: string
): boolean {
  const value = record[key]
  if (value === undefined || value === null) return false
  if (typeof value !== 'boolean') {
    throw new SystemToolError('usage', `${label}必须是布尔值。`)
  }
  return value
}

function readInteger(
  record: Record<string, unknown>,
  key: string,
  label: string
): number | undefined {
  const value = record[key]
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    throw new SystemToolError('usage', `${label}必须是整数。`)
  }
  return value
}

function readModelSelection(
  record: Record<string, unknown>,
  _command: string
): string[] | 'all' {
  const allModels = readBoolean(record, 'allModels', '全部模型开关')
  const raw = record.models
  let models: string[] | undefined
  if (Array.isArray(raw)) {
    models = raw
      .filter((item): item is string => typeof item === 'string')
      .map((item) => item.trim())
      .filter(Boolean)
  } else if (typeof raw === 'string' && raw.trim()) {
    models = raw.split(',').map((item) => item.trim()).filter(Boolean)
  }
  if (allModels && models && models.length > 0) {
    throw new SystemToolError('usage', 'models 与 allModels 只能选一个。', '检查工具参数后重试。')
  }
  if (allModels) return 'all'
  if (!models || models.length === 0) {
    throw new SystemToolError(
      'usage',
      '请用 models 指定至少一个模型，或用 allModels 选择全部。',
      '先用 raya_provider_models 查看模型 id。'
    )
  }
  return models
}

function providerKeyPort(
  ctx: SystemToolContext,
  call: SystemToolCall | undefined
): ModelKeyRequestPort {
  return {
    request: (info) =>
      requireProviderKeys(ctx).request(
        ctx.identity,
        {
          providerId: info.providerId,
          providerName: info.providerName,
          purpose: info.purpose,
          replacing: info.replacing,
          onSubmit: info.applyKey
        },
        call?.signal
      )
  }
}

const providerList: CapabilitySpec = {
  command: ['provider', 'list'],
  method: 'provider.list',
  title: '列出模型提供商',
  description:
    '列出本机 PI 支持的提供商、绑定与密钥状态、预选模型、默认模型和 bot 覆盖。密钥只显示状态，不返回明文。',
  usage: 'raya_provider_list',
  paramsSchema: {
    type: 'object',
    properties: {},
    additionalProperties: false
  },
  resultSchema: {
    type: 'object',
    properties: {
      customized: { type: 'boolean' },
      default: { type: ['object', 'null'] },
      overrides: { type: 'array' },
      providers: { type: 'array' },
      source: { type: 'string' },
      error: { type: ['string', 'null'] }
    }
  },
  handler: (params, ctx, _call) => {
    assertNoParams(params)
    // 模型目录是系统级只读信息，仍然只对系统管家开放。
    assertSystem(ctx)
    return requireModelSettings(ctx).getProviderOverview()
  }
}

const providerShow: CapabilitySpec = {
  command: ['provider', 'show'],
  method: 'provider.show',
  title: '查看供应商详情',
  description:
    '查看一家供应商的绑定、密钥来源、可用性、预选模型，以及全局默认和 bot 覆盖对它的引用。',
  usage: 'raya_provider_show { provider }',
  paramsSchema: {
    type: 'object',
    properties: {
      provider: { type: 'string', description: '供应商 id 或唯一名称' }
    },
    required: ['provider'],
    additionalProperties: false
  },
  handler: (params, ctx, _call) => {
    assertSystem(ctx)
    const record = readRecord(params, 'raya provider show')
    assertOnly(record, ['provider'], 'raya provider show')
    return requireModelSettings(ctx).getProviderDetail(
      readText(record, 'provider', '供应商标识', 'raya provider show')
    )
  }
}

const providerModels: CapabilitySpec = {
  command: ['provider', 'models'],
  method: 'provider.models',
  title: '列出供应商模型',
  description:
    '列出某家供应商在本机目录里的模型，并标记已预选、当前默认和正在被 bot 覆盖使用的模型。',
  usage: 'raya_provider_models { provider, query?, limit?, offset? }',
  paramsSchema: {
    type: 'object',
    properties: {
      provider: { type: 'string', description: '供应商 id 或唯一名称' },
      query: { type: 'string', description: '按模型 id / 名称过滤' },
      limit: { type: 'integer', minimum: 1, maximum: 200, description: '每页数量，默认 50' },
      offset: { type: 'integer', minimum: 0, description: '跳过的模型数量，用于翻页' }
    },
    required: ['provider'],
    additionalProperties: false
  },
  handler: (params, ctx, _call) => {
    assertSystem(ctx)
    const record = readRecord(params, 'raya provider models')
    assertOnly(record, ['provider', 'query', 'limit', 'offset'], 'raya provider models')
    return requireModelSettings(ctx).getProviderModels(
      readText(record, 'provider', '供应商标识', 'raya provider models'),
      {
        query: readOptionalText(record, 'query'),
        limit: readInteger(record, 'limit', 'limit'),
        offset: readInteger(record, 'offset', 'offset')
      }
    )
  }
}

const providerBind: CapabilitySpec = {
  command: ['provider', 'bind'],
  method: 'provider.bind',
  title: '绑定供应商',
  description:
    '绑定供应商 / bind provider：把一家供应商绑进 Raya 并设置预选模型；需要密钥且本机没有凭据时，先在对话里弹卡片，用户提交后才完成绑定。',
  usage: 'raya_provider_bind { provider, models?, allModels? }',
  paramsSchema: {
    type: 'object',
    properties: {
      provider: { type: 'string', description: '供应商 id 或唯一名称' },
      models: {
        type: 'array',
        items: { type: 'string' },
        description: '要保留 / 预选的模型 id 列表'
      },
      allModels: { type: 'boolean', description: '选择该供应商的全部模型；与 models 二选一' }
    },
    required: ['provider'],
    additionalProperties: false
  },
  handler: (params, ctx, call) => {
    assertSystem(ctx)
    const record = readRecord(params, 'raya provider bind')
    assertOnly(record, ['provider', 'models', 'allModels'], 'raya provider bind')
    return requireModelSettings(ctx).bindProvider(
      readText(record, 'provider', '供应商标识', 'raya provider bind'),
      readModelSelection(record, 'raya provider bind'),
      providerKeyPort(ctx, call)
    )
  }
}

const providerUnbind: CapabilitySpec = {
  command: ['provider', 'unbind'],
  method: 'provider.unbind',
  title: '解除供应商绑定',
  description:
    '解绑供应商 / unbind provider：解除一家供应商在 Raya 内的绑定并删除 Raya 保存的密钥；被默认或 bot 覆盖引用时拒绝。',
  usage: 'raya_provider_unbind { provider, force?, dryRun? }',
  paramsSchema: {
    type: 'object',
    properties: {
      provider: { type: 'string', description: '供应商 id 或唯一名称' },
      force: { type: 'boolean', description: '破坏性操作必须传 true' },
      dryRun: { type: 'boolean', description: '只预览影响范围，不写入' }
    },
    required: ['provider'],
    additionalProperties: false
  },
  handler: (params, ctx, _call) => {
    assertSystem(ctx)
    const record = readRecord(params, 'raya provider unbind')
    assertOnly(record, ['provider', 'force', 'dryRun'], 'raya provider unbind')
    const dryRun = readBoolean(record, 'dryRun', 'dryRun')
    if (!dryRun && !readBoolean(record, 'force', 'force')) {
      throw new SystemToolError(
        'usage',
        '解除绑定是破坏性操作，必须传 force: true。',
        '加 force: true 重试；只想看影响范围时传 dryRun: true。'
      )
    }
    return requireModelSettings(ctx).unbindProvider(
      readText(record, 'provider', '供应商标识', 'raya provider unbind'),
      { dryRun }
    )
  }
}

const providerSelect: CapabilitySpec = {
  command: ['provider', 'select'],
  method: 'provider.select',
  title: '调整预选模型',
  description:
    '调整预选模型 / select provider models：整表替换一家已绑定供应商的预选模型；被全局默认或 bot 覆盖引用的模型不能取消。',
  usage: 'raya_provider_select { provider, models?, allModels? }',
  paramsSchema: {
    type: 'object',
    properties: {
      provider: { type: 'string', description: '供应商 id 或唯一名称' },
      models: {
        type: 'array',
        items: { type: 'string' },
        description: '要保留 / 预选的模型 id 列表'
      },
      allModels: { type: 'boolean', description: '选择该供应商的全部模型；与 models 二选一' }
    },
    required: ['provider'],
    additionalProperties: false
  },
  handler: (params, ctx, _call) => {
    assertSystem(ctx)
    const record = readRecord(params, 'raya provider select')
    assertOnly(record, ['provider', 'models', 'allModels'], 'raya provider select')
    return requireModelSettings(ctx).selectProviderModels(
      readText(record, 'provider', '供应商标识', 'raya provider select'),
      readModelSelection(record, 'raya provider select')
    )
  }
}

const providerKeySet: CapabilitySpec = {
  command: ['provider', 'key', 'set'],
  method: 'provider.keySet',
  title: '填写供应商密钥',
  description:
    '填写供应商密钥 / provider key set：在对话里弹出供应商密钥卡片，用户提交后写入 Raya 的模型密钥存储；已有密钥时会覆盖。',
  usage: 'raya_provider_key_set { provider }',
  paramsSchema: {
    type: 'object',
    properties: {
      provider: { type: 'string', description: '供应商 id 或唯一名称' }
    },
    required: ['provider'],
    additionalProperties: false
  },
  handler: (params, ctx, call) => {
    assertSystem(ctx)
    const record = readRecord(params, 'raya provider key set')
    assertOnly(record, ['provider'], 'raya provider key set')
    return requireModelSettings(ctx).setProviderKey(
      readText(record, 'provider', '供应商标识', 'raya provider key set'),
      providerKeyPort(ctx, call)
    )
  }
}

const providerKeyRemove: CapabilitySpec = {
  command: ['provider', 'key', 'remove'],
  method: 'provider.keyRemove',
  title: '移除供应商密钥',
  description:
    '移除供应商密钥 / provider key remove：移除 Raya 保存的供应商密钥；被全局默认或 bot 覆盖引用时拒绝。本机 PI 凭据不受影响。',
  usage: 'raya_provider_key_remove { provider, force?, dryRun? }',
  paramsSchema: {
    type: 'object',
    properties: {
      provider: { type: 'string', description: '供应商 id 或唯一名称' },
      force: { type: 'boolean', description: '破坏性操作必须传 true' },
      dryRun: { type: 'boolean', description: '只预览影响范围，不写入' }
    },
    required: ['provider'],
    additionalProperties: false
  },
  handler: (params, ctx, _call) => {
    assertSystem(ctx)
    const record = readRecord(params, 'raya provider key remove')
    assertOnly(record, ['provider', 'force', 'dryRun'], 'raya provider key remove')
    const dryRun = readBoolean(record, 'dryRun', 'dryRun')
    if (!dryRun && !readBoolean(record, 'force', 'force')) {
      throw new SystemToolError(
        'usage',
        '移除密钥是破坏性操作，必须传 force: true。',
        '加 force: true 重试；只想看影响范围时传 dryRun: true。'
      )
    }
    return requireModelSettings(ctx).removeProviderKey(
      readText(record, 'provider', '供应商标识', 'raya provider key remove'),
      { dryRun }
    )
  }
}

const modelDefaultSet: CapabilitySpec = {
  command: ['model', 'default', 'set'],
  method: 'model.defaultSet',
  title: '设置默认模型',
  description:
    '设置默认模型 / model default：把全局默认模型设为某家已绑定供应商的预选模型；模型不可用时拒绝。',
  usage: 'raya_model_default_set { provider, model }',
  paramsSchema: {
    type: 'object',
    properties: {
      provider: { type: 'string', description: '供应商 id 或唯一名称' },
      model: { type: 'string', description: '模型 id 或唯一名称' }
    },
    required: ['provider', 'model'],
    additionalProperties: false
  },
  handler: (params, ctx, _call) => {
    assertSystem(ctx)
    const record = readRecord(params, 'raya model default set')
    assertOnly(record, ['provider', 'model'], 'raya model default set')
    return requireModelSettings(ctx).setDefaultModel(
      readText(record, 'provider', '供应商标识', 'raya model default set'),
      readText(record, 'model', '模型标识', 'raya model default set')
    )
  }
}

const modelOverrideSet: CapabilitySpec = {
  command: ['model', 'override', 'set'],
  method: 'model.overrideSet',
  title: '设置 bot 模型覆盖',
  description:
    '设置 bot 模型覆盖 / model override：给单个 bot 指定模型；bot 可以用 id、唯一名称或「团队/名称」指定，模型必须已在候选池且可用。',
  usage: 'raya_model_override_set { bot, provider, model }',
  paramsSchema: {
    type: 'object',
    properties: {
      bot: { type: 'string', description: 'bot id、唯一名称或「团队/名称」' },
      provider: { type: 'string', description: '供应商 id 或唯一名称' },
      model: { type: 'string', description: '模型 id 或唯一名称' }
    },
    required: ['bot', 'provider', 'model'],
    additionalProperties: false
  },
  handler: (params, ctx, _call) => {
    assertSystem(ctx)
    const record = readRecord(params, 'raya model override set')
    assertOnly(record, ['bot', 'provider', 'model'], 'raya model override set')
    return requireModelSettings(ctx).setBotOverride(
      readText(record, 'bot', 'bot 标识', 'raya model override set'),
      readText(record, 'provider', '供应商标识', 'raya model override set'),
      readText(record, 'model', '模型标识', 'raya model override set')
    )
  }
}

const modelOverrideClear: CapabilitySpec = {
  command: ['model', 'override', 'clear'],
  method: 'model.overrideClear',
  title: '清除 bot 模型覆盖',
  description: '清除 bot 模型覆盖 / model override clear：清除单个 bot 的模型覆盖，让它回到使用系统默认模型。',
  usage: 'raya_model_override_clear { bot, force?, dryRun? }',
  paramsSchema: {
    type: 'object',
    properties: {
      bot: { type: 'string', description: 'bot id、唯一名称或「团队/名称」' },
      force: { type: 'boolean', description: '破坏性操作必须传 true' },
      dryRun: { type: 'boolean', description: '只预览影响范围，不写入' }
    },
    required: ['bot'],
    additionalProperties: false
  },
  handler: (params, ctx, _call) => {
    assertSystem(ctx)
    const record = readRecord(params, 'raya model override clear')
    assertOnly(record, ['bot', 'force', 'dryRun'], 'raya model override clear')
    const dryRun = readBoolean(record, 'dryRun', 'dryRun')
    if (!dryRun && !readBoolean(record, 'force', 'force')) {
      throw new SystemToolError(
        'usage',
        '清除覆盖是破坏性操作，必须传 force: true。',
        '加 force: true 重试；只想看影响范围时传 dryRun: true。'
      )
    }
    return requireModelSettings(ctx).clearBotOverride(
      readText(record, 'bot', 'bot 标识', 'raya model override clear'),
      { dryRun }
    )
  }
}

const vaultList: CapabilitySpec = {
  command: ['vault', 'list'],
  method: 'vault.list',
  title: '列出可用密钥',
  description: '列出当前 bot 已授权且启用的保险库条目；只返回名称和用途，不含密钥值。',
  usage: 'vault_list',
  paramsSchema: {
    type: 'object',
    properties: {},
    additionalProperties: false
  },
  handler: async (params, ctx, _call) => {
    assertNoParams(params)
    return ctx.vault.list(ctx.identity)
  }
}

const vaultRequest: CapabilitySpec = {
  command: ['vault', 'request'],
  method: 'vault.request',
  title: '请求填写密钥',
  description:
    '请求填写保险库密钥 / vault request：在对话中弹出密钥填写卡片，等待用户提交后保存到保险库并授权给当前 bot。只有系统管家 / Chief 可以使用。',
  usage: 'vault_request { name, description, rotate? }',
  paramsSchema: {
    type: 'object',
    properties: {
      name: { type: 'string', description: '保险库引用名：大写字母、数字、下划线' },
      description: { type: 'string', description: '用途说明，展示给用户' },
      rotate: { type: 'boolean', description: '已有可用条目时传 true 才覆盖' }
    },
    required: ['name', 'description'],
    additionalProperties: false
  },
  handler: (params, ctx, call) =>
    ctx.vault.request(ctx.identity, normalizeVaultRequestParams(params), call?.signal)
}

function normalizeVaultRequestParams(params: unknown): VaultRequestParams {
  if (!params || typeof params !== 'object' || Array.isArray(params)) {
    throw new Error('保险库请求参数无效。')
  }
  const record = params as Record<string, unknown>
  if (typeof record.name !== 'string' || !record.name.trim()) {
    throw new Error('保险库引用名不能为空。')
  }
  if (typeof record.description !== 'string' || !record.description.trim()) {
    throw new Error('保险库用途说明不能为空。')
  }
  if (record.rotate !== undefined && typeof record.rotate !== 'boolean') {
    throw new Error('rotate 参数必须是布尔值。')
  }
  return {
    name: record.name.trim(),
    description: record.description.trim(),
    rotate: record.rotate === true
  }
}

const CAPABILITY_SPECS: CapabilitySpec[] = [
  providerList,
  providerShow,
  providerModels,
  providerBind,
  providerUnbind,
  providerSelect,
  providerKeySet,
  providerKeyRemove,
  modelDefaultSet,
  modelOverrideSet,
  modelOverrideClear,
  vaultList,
  vaultRequest
]

/** 高频、只读、需要首轮就能直接调用的工具。 */
const DIRECT_METHODS = new Set([
  'provider.list',
  'provider.show',
  'provider.models',
  'vault.list'
])

const READ_ONLY_METHODS = new Set([
  'provider.list',
  'provider.show',
  'provider.models',
  'vault.list'
])

function toolNameForMethod(method: string): string {
  const base = method
    .replace(/\./g, '_')
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .toLowerCase()
  return method.startsWith('vault.') ? base : `raya_${base}`
}

export const SYSTEM_CAPABILITIES: SystemCapability[] = CAPABILITY_SPECS.map((spec) => ({
  ...spec,
  name: toolNameForMethod(spec.method),
  label: spec.title,
  exposure: DIRECT_METHODS.has(spec.method) ? 'direct' : 'deferred',
  readOnly: READ_ONLY_METHODS.has(spec.method)
}))

export function systemCapability(name: string): SystemCapability {
  const found = SYSTEM_CAPABILITIES.find((capability) => capability.name === name)
  if (!found) throw new Error(`未定义的系统工具：${name}`)
  return found
}
