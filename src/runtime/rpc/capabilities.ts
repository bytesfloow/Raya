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
import type { ModelSettingsService } from '../settings/model-settings'
import { requireRpcIdentity, type RpcIdentity } from './auth'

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
    throw new Error('这个命令不接受参数。')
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
    requireRpcIdentity(call?.token, ctx.rpcAuthSecret, ['system'])
    return ctx.modelSettings.getProviderOverview()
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

export const CAPABILITIES: RpcCapability[] = [providerList, vaultList, vaultRequest]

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

/** 供运行时把签名身份与 broker 的 caller 结构对齐。 */
export type { RpcIdentity }
