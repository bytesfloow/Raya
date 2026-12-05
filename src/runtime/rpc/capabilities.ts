/**
 * 系统命令能力表。
 *
 * 一个能力只在这里定义一次：CLI 路径、RPC 方法、说明、用法、参数 / 结果 schema
 * 与处理函数。CLI 的 --help / --schema 和运行时的请求分发都读这份定义。
 *
 * 本版只开放只读能力；写能力后续按同一形状补充。
 */
import type { ModelSettingsService } from '../settings/model-settings'

export interface RpcContext {
  modelSettings: ModelSettingsService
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
  handler: (params: unknown, ctx: RpcContext) => Promise<unknown> | unknown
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
  handler: (params, ctx) => {
    assertNoParams(params)
    return ctx.modelSettings.getProviderOverview()
  }
}

export const CAPABILITIES: RpcCapability[] = [providerList]

export function describeCapabilities(method?: string): RpcCapabilityDescriptor[] {
  const list = method
    ? CAPABILITIES.filter((capability) => capability.method === method)
    : CAPABILITIES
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
