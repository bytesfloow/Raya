/**
 * 系统命令能力表。
 *
 * 一个能力只在这里定义一次：CLI 路径、RPC 方法、说明、用法、参数 / 结果 schema
 * 与处理函数。CLI 的 --help / --schema 和运行时的请求分发都读这份定义。
 *
 * `hidden` 能力只给其他内置工具包（例如 `vault`）使用，不出现在 `raya --help`
 * 与 `--schema` 里；它们仍通过同一套 RPC 分发和身份校验。
 */
import type { VaultAgentEntry } from '../../shared/vault'
import {
  ModelSettingsBlockedError,
  ModelSettingsCommandError,
  type ModelKeyRequestPort,
  type ModelSettingsService
} from '../settings/model-settings'
import type { ProviderKeyRpcService } from '../provider-keys/types'
import { ProviderKeyRequestError } from '../provider-keys/types'
import { requireRpcIdentity, type RpcIdentity } from './auth'
import { RpcError } from './errors'

export interface VaultRequestParams {
  name: string
  description: string
  rotate: boolean
}

export interface VaultRequestOutcome {
  name: string
  created: boolean
}

export interface VaultListOutcome {
  entries: VaultAgentEntry[]
  /** 当前角色是否能发起 `vault request`；worker 只能查看和使用已有条目。 */
  canRequest: boolean
}

/** `vault` 工具包需要的运行时保险库能力；具体实现由 VaultRequestBroker 提供。 */
export interface VaultRpcService {
  list(token: string | undefined): Promise<VaultListOutcome>
  request(
    token: string | undefined,
    params: VaultRequestParams,
    signal?: AbortSignal
  ): Promise<VaultRequestOutcome>
}

export interface RpcCall {
  token?: string
  /** socket 关闭 / 命令被取消时触发；长请求应据此清理。 */
  signal?: AbortSignal
}

export interface RpcContext {
  modelSettings: ModelSettingsService
  rpcAuthSecret: string
  vault: VaultRpcService
  /** 供应商密钥卡片；只有系统管家的 provider 写命令会用到。 */
  providerKeys: ProviderKeyRpcService
}

export interface RpcCapability {
  /** CLI 里的命令路径，例如 ['provider', 'list']。 */
  command: string[]
  /** RPC 方法名，例如 provider.list。 */
  method: string
  title: string
  description: string
  usage: string
  paramsSchema: Record<string, unknown>
  resultSchema?: Record<string, unknown>
  /** 不进入 `raya` 的 describe 输出；只由对应的内置工具包调用。 */
  hidden?: boolean
  handler: (
    params: unknown,
    ctx: RpcContext,
    call?: RpcCall
  ) => Promise<unknown> | unknown
}

/** `describe` 返回给 CLI 的定义：去掉不可序列化的处理函数。 */
export interface RpcCapabilityDescriptor {
  command: string[]
  method: string
  title: string
  description: string
  usage: string
  paramsSchema: Record<string, unknown>
  resultSchema?: Record<string, unknown>
}

function assertNoParams(params: unknown): void {
  if (params === undefined || params === null) return
  if (
    typeof params !== 'object' ||
    Array.isArray(params) ||
    Object.keys(params).length > 0
  ) {
    throw new RpcError('usage', '这个命令不接受参数。')
  }
}

function requireSystemCall(call: RpcCall | undefined, ctx: RpcContext): RpcIdentity {
  return requireRpcIdentity(call?.token, ctx.rpcAuthSecret, ['system'])
}

function readRecord(params: unknown, command: string): Record<string, unknown> {
  if (params === undefined || params === null) return {}
  if (typeof params !== 'object' || Array.isArray(params)) {
    throw new RpcError('usage', `${command} 的参数无效。`, `用 ${command} --help 查看用法。`)
  }
  return params as Record<string, unknown>
}

function assertOnly(
  record: Record<string, unknown>,
  allowed: readonly string[],
  command: string
): void {
  for (const key of Object.keys(record)) {
    if (!allowed.includes(key)) {
      throw new RpcError(
        'usage',
        `未知参数「${key}」。`,
        `用 ${command} --help 查看支持的参数。`
      )
    }
  }
}

function readText(
  record: Record<string, unknown>,
  key: string,
  label: string,
  command: string
): string {
  const value = record[key]
  if (typeof value !== 'string' || !value.trim()) {
    throw new RpcError('usage', `${label}不能为空。`, `用 ${command} --help 查看用法。`)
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
    throw new RpcError('usage', `${label}必须是布尔值。`)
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
    throw new RpcError('usage', `${label}必须是整数。`)
  }
  return value
}

function readModelSelection(
  record: Record<string, unknown>,
  command: string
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
    throw new RpcError('usage', '--models 与 --all-models 只能选一个。', `用 ${command} --help 查看用法。`)
  }
  if (allModels) return 'all'
  if (!models || models.length === 0) {
    throw new RpcError(
      'usage',
      '请用 --models 指定至少一个模型，或用 --all-models 选择全部。',
      `先用 raya provider models <provider> 查看模型 id。`
    )
  }
  return models
}

function providerKeyPort(
  ctx: RpcContext,
  call: RpcCall | undefined
): ModelKeyRequestPort {
  return {
    request: (info) =>
      ctx.providerKeys.request(
        call?.token,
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

const providerList: RpcCapability = {
  command: ['provider', 'list'],
  method: 'provider.list',
  title: '列出模型提供商',
  description:
    '列出本机 PI 支持的提供商、绑定与密钥状态、预选模型、默认模型和 bot 覆盖。密钥只显示状态，不返回明文。',
  usage: 'raya provider list [--json]',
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
  handler: (params, ctx, call) => {
    assertNoParams(params)
    // 模型目录是系统级只读信息，仍然只对系统管家开放。
    requireSystemCall(call, ctx)
    return ctx.modelSettings.getProviderOverview()
  }
}

const providerShow: RpcCapability = {
  command: ['provider', 'show'],
  method: 'provider.show',
  title: '查看供应商详情',
  description:
    '查看一家供应商的绑定、密钥来源、可用性、预选模型，以及全局默认和 bot 覆盖对它的引用。',
  usage: 'raya provider show PROVIDER [--json]',
  paramsSchema: {
    type: 'object',
    properties: {
      provider: { type: 'string', description: '供应商 id 或唯一名称' }
    },
    required: ['provider'],
    additionalProperties: false
  },
  handler: (params, ctx, call) => {
    requireSystemCall(call, ctx)
    const record = readRecord(params, 'raya provider show')
    assertOnly(record, ['provider'], 'raya provider show')
    return ctx.modelSettings.getProviderDetail(
      readText(record, 'provider', '供应商标识', 'raya provider show')
    )
  }
}

const providerModels: RpcCapability = {
  command: ['provider', 'models'],
  method: 'provider.models',
  title: '列出供应商模型',
  description:
    '列出某家供应商在本机目录里的模型，并标记已预选、当前默认和正在被 bot 覆盖使用的模型。',
  usage: 'raya provider models PROVIDER [--query TEXT] [--limit N] [--offset N] [--json]',
  paramsSchema: {
    type: 'object',
    properties: {
      provider: { type: 'string' },
      query: { type: 'string' },
      limit: { type: 'integer', minimum: 1, maximum: 200 },
      offset: { type: 'integer', minimum: 0 }
    },
    required: ['provider'],
    additionalProperties: false
  },
  handler: (params, ctx, call) => {
    requireSystemCall(call, ctx)
    const record = readRecord(params, 'raya provider models')
    assertOnly(record, ['provider', 'query', 'limit', 'offset'], 'raya provider models')
    return ctx.modelSettings.getProviderModels(
      readText(record, 'provider', '供应商标识', 'raya provider models'),
      {
        query: readOptionalText(record, 'query'),
        limit: readInteger(record, 'limit', '--limit'),
        offset: readInteger(record, 'offset', '--offset')
      }
    )
  }
}

const providerBind: RpcCapability = {
  command: ['provider', 'bind'],
  method: 'provider.bind',
  title: '绑定供应商',
  description:
    '把一家供应商绑进 Raya 并设置预选模型；需要密钥且本机没有凭据时，先在对话里弹卡片，用户提交后才完成绑定。',
  usage: 'raya provider bind PROVIDER (--models a,b | --all-models) [--json]',
  paramsSchema: {
    type: 'object',
    properties: {
      provider: { type: 'string' },
      models: { type: 'array', items: { type: 'string' } },
      allModels: { type: 'boolean' }
    },
    required: ['provider'],
    additionalProperties: false
  },
  handler: (params, ctx, call) => {
    requireSystemCall(call, ctx)
    const record = readRecord(params, 'raya provider bind')
    assertOnly(record, ['provider', 'models', 'allModels'], 'raya provider bind')
    return ctx.modelSettings.bindProvider(
      readText(record, 'provider', '供应商标识', 'raya provider bind'),
      readModelSelection(record, 'raya provider bind'),
      providerKeyPort(ctx, call)
    )
  }
}

const providerUnbind: RpcCapability = {
  command: ['provider', 'unbind'],
  method: 'provider.unbind',
  title: '解除供应商绑定',
  description:
    '解除一家供应商在 Raya 内的绑定并删除 Raya 保存的密钥；被默认或 bot 覆盖引用时拒绝。',
  usage: 'raya provider unbind PROVIDER --force [--dry-run] [--json]',
  paramsSchema: {
    type: 'object',
    properties: {
      provider: { type: 'string' },
      force: { type: 'boolean' },
      dryRun: { type: 'boolean' }
    },
    required: ['provider'],
    additionalProperties: false
  },
  handler: (params, ctx, call) => {
    requireSystemCall(call, ctx)
    const record = readRecord(params, 'raya provider unbind')
    assertOnly(record, ['provider', 'force', 'dryRun'], 'raya provider unbind')
    const dryRun = readBoolean(record, 'dryRun', '--dry-run')
    if (!dryRun && !readBoolean(record, 'force', '--force')) {
      throw new RpcError(
        'usage',
        '解除绑定是破坏性操作，必须加 --force。',
        '先加 --force 重试；只想看影响范围时用 --dry-run。'
      )
    }
    return ctx.modelSettings.unbindProvider(
      readText(record, 'provider', '供应商标识', 'raya provider unbind'),
      { dryRun }
    )
  }
}

const providerSelect: RpcCapability = {
  command: ['provider', 'select'],
  method: 'provider.select',
  title: '调整预选模型',
  description:
    '整表替换一家已绑定供应商的预选模型；被全局默认或 bot 覆盖引用的模型不能取消。',
  usage: 'raya provider select PROVIDER (--models a,b | --all-models) [--json]',
  paramsSchema: {
    type: 'object',
    properties: {
      provider: { type: 'string' },
      models: { type: 'array', items: { type: 'string' } },
      allModels: { type: 'boolean' }
    },
    required: ['provider'],
    additionalProperties: false
  },
  handler: (params, ctx, call) => {
    requireSystemCall(call, ctx)
    const record = readRecord(params, 'raya provider select')
    assertOnly(record, ['provider', 'models', 'allModels'], 'raya provider select')
    return ctx.modelSettings.selectProviderModels(
      readText(record, 'provider', '供应商标识', 'raya provider select'),
      readModelSelection(record, 'raya provider select')
    )
  }
}

const providerKeySet: RpcCapability = {
  command: ['provider', 'key', 'set'],
  method: 'provider.keySet',
  title: '填写供应商密钥',
  description:
    '在对话里弹出供应商密钥卡片，用户提交后写入 Raya 的模型密钥存储；已有密钥时会覆盖。',
  usage: 'raya provider key set PROVIDER [--json]',
  paramsSchema: {
    type: 'object',
    properties: {
      provider: { type: 'string' }
    },
    required: ['provider'],
    additionalProperties: false
  },
  handler: (params, ctx, call) => {
    requireSystemCall(call, ctx)
    const record = readRecord(params, 'raya provider key set')
    assertOnly(record, ['provider'], 'raya provider key set')
    return ctx.modelSettings.setProviderKey(
      readText(record, 'provider', '供应商标识', 'raya provider key set'),
      providerKeyPort(ctx, call)
    )
  }
}

const providerKeyRemove: RpcCapability = {
  command: ['provider', 'key', 'remove'],
  method: 'provider.keyRemove',
  title: '移除供应商密钥',
  description:
    '移除 Raya 保存的供应商密钥；被全局默认或 bot 覆盖引用时拒绝。本机 PI 凭据不受影响。',
  usage: 'raya provider key remove PROVIDER --force [--dry-run] [--json]',
  paramsSchema: {
    type: 'object',
    properties: {
      provider: { type: 'string' },
      force: { type: 'boolean' },
      dryRun: { type: 'boolean' }
    },
    required: ['provider'],
    additionalProperties: false
  },
  handler: (params, ctx, call) => {
    requireSystemCall(call, ctx)
    const record = readRecord(params, 'raya provider key remove')
    assertOnly(record, ['provider', 'force', 'dryRun'], 'raya provider key remove')
    const dryRun = readBoolean(record, 'dryRun', '--dry-run')
    if (!dryRun && !readBoolean(record, 'force', '--force')) {
      throw new RpcError(
        'usage',
        '移除密钥是破坏性操作，必须加 --force。',
        '先加 --force 重试；只想看影响范围时用 --dry-run。'
      )
    }
    return ctx.modelSettings.removeProviderKey(
      readText(record, 'provider', '供应商标识', 'raya provider key remove'),
      { dryRun }
    )
  }
}

const modelDefaultSet: RpcCapability = {
  command: ['model', 'default', 'set'],
  method: 'model.defaultSet',
  title: '设置默认模型',
  description:
    '把全局默认模型设为某家已绑定供应商的预选模型；模型不可用时拒绝。',
  usage: 'raya model default set PROVIDER --model MODEL [--json]',
  paramsSchema: {
    type: 'object',
    properties: {
      provider: { type: 'string' },
      model: { type: 'string' }
    },
    required: ['provider', 'model'],
    additionalProperties: false
  },
  handler: (params, ctx, call) => {
    requireSystemCall(call, ctx)
    const record = readRecord(params, 'raya model default set')
    assertOnly(record, ['provider', 'model'], 'raya model default set')
    return ctx.modelSettings.setDefaultModel(
      readText(record, 'provider', '供应商标识', 'raya model default set'),
      readText(record, 'model', '模型标识', 'raya model default set')
    )
  }
}

const modelOverrideSet: RpcCapability = {
  command: ['model', 'override', 'set'],
  method: 'model.overrideSet',
  title: '设置 bot 模型覆盖',
  description:
    '给单个 bot 指定模型；bot 可以用 id、唯一名称或「团队/名称」指定，模型必须已在候选池且可用。',
  usage: 'raya model override set --bot BOT --provider PROVIDER --model MODEL [--json]',
  paramsSchema: {
    type: 'object',
    properties: {
      bot: { type: 'string' },
      provider: { type: 'string' },
      model: { type: 'string' }
    },
    required: ['bot', 'provider', 'model'],
    additionalProperties: false
  },
  handler: (params, ctx, call) => {
    requireSystemCall(call, ctx)
    const record = readRecord(params, 'raya model override set')
    assertOnly(record, ['bot', 'provider', 'model'], 'raya model override set')
    return ctx.modelSettings.setBotOverride(
      readText(record, 'bot', 'bot 标识', 'raya model override set'),
      readText(record, 'provider', '供应商标识', 'raya model override set'),
      readText(record, 'model', '模型标识', 'raya model override set')
    )
  }
}

const modelOverrideClear: RpcCapability = {
  command: ['model', 'override', 'clear'],
  method: 'model.overrideClear',
  title: '清除 bot 模型覆盖',
  description: '清除单个 bot 的模型覆盖，让它回到使用系统默认模型。',
  usage: 'raya model override clear --bot BOT --force [--dry-run] [--json]',
  paramsSchema: {
    type: 'object',
    properties: {
      bot: { type: 'string' },
      force: { type: 'boolean' },
      dryRun: { type: 'boolean' }
    },
    required: ['bot'],
    additionalProperties: false
  },
  handler: (params, ctx, call) => {
    requireSystemCall(call, ctx)
    const record = readRecord(params, 'raya model override clear')
    assertOnly(record, ['bot', 'force', 'dryRun'], 'raya model override clear')
    const dryRun = readBoolean(record, 'dryRun', '--dry-run')
    if (!dryRun && !readBoolean(record, 'force', '--force')) {
      throw new RpcError(
        'usage',
        '清除覆盖是破坏性操作，必须加 --force。',
        '先加 --force 重试；只想看影响范围时用 --dry-run。'
      )
    }
    return ctx.modelSettings.clearBotOverride(
      readText(record, 'bot', 'bot 标识', 'raya model override clear'),
      { dryRun }
    )
  }
}

const vaultList: RpcCapability = {
  command: ['vault', 'list'],
  method: 'vault.list',
  title: '列出可用密钥',
  description: '列出当前 bot 已授权且启用的保险库条目；只返回名称和用途，不含密钥值。',
  usage: 'vault list [--json]',
  hidden: true,
  paramsSchema: {
    type: 'object',
    properties: {},
    additionalProperties: false
  },
  handler: async (params, ctx, call) => {
    assertNoParams(params)
    return ctx.vault.list(call?.token)
  }
}

const vaultRequest: RpcCapability = {
  command: ['vault', 'request'],
  method: 'vault.request',
  title: '请求填写密钥',
  description:
    '在对话中弹出密钥填写卡片，等待用户提交后保存到保险库并授权给当前 bot。只有系统管家 / Chief 可以使用。',
  usage: 'vault request NAME --description "用途" [--rotate] [--json]',
  hidden: true,
  paramsSchema: {
    type: 'object',
    properties: {
      name: { type: 'string' },
      description: { type: 'string' },
      rotate: { type: 'boolean' }
    },
    required: ['name', 'description'],
    additionalProperties: false
  },
  handler: (params, ctx, call) =>
    ctx.vault.request(call?.token, normalizeVaultRequestParams(params), call?.signal)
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

export const CAPABILITIES: RpcCapability[] = [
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

export function describeCapabilities(method?: string): RpcCapabilityDescriptor[] {
  const list = CAPABILITIES.filter((capability) => {
    if (capability.hidden) return false
    return method ? capability.method === method : true
  })
  return list.map((capability) => ({
    command: [...capability.command],
    method: capability.method,
    title: capability.title,
    description: capability.description,
    usage: capability.usage,
    paramsSchema: capability.paramsSchema,
    resultSchema: capability.resultSchema
  }))
}

/** 把领域错误翻译成 CLI 能按 code 处理的结构化错误。 */
export function toRpcError(error: unknown): RpcError {
  if (error instanceof RpcError) return error
  if (error instanceof ModelSettingsBlockedError) {
    return new RpcError('blocked', error.message, error.info.hint, error.info.details)
  }
  if (error instanceof ModelSettingsCommandError) {
    return new RpcError(
      error.code === 'ambiguous' ? 'conflict' : error.code,
      error.message,
      error.hint,
      error.details
    )
  }
  if (error instanceof ProviderKeyRequestError) {
    return new RpcError(
      error.code === 'expired' ? 'cancelled' : error.code,
      error.message,
      error.hint
    )
  }
  return new RpcError('failed', error instanceof Error ? error.message : String(error))
}

/** 供运行时把签名身份与 broker 的 caller 结构对齐。 */
export type { RpcIdentity }
