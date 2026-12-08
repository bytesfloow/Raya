/**
 * 系统管理与保险库原生工具。
 *
 * 这些能力原来由 `raya` / `vault` CLI 通过命名管道 RPC 提供。现在直接调用运行时服务：
 * - 供应商 / 模型工具只装配给系统管家；
 * - `vault_list` 所有角色可用，`vault_request` 只给系统管家 / Chief；
 * - 只读、高频工具常驻；写操作与填写卡片按需由 `tool_search` 加载。
 *
 * 身份由当前会话注入，模型只能传业务参数，不能冒充其他 bot。
 */
import type { AgentIdentity, AgentServices } from '../agent-tools/support'
import { failureResult, textResult, type ToolResult } from '../agent-tools/result'
import {
  SYSTEM_CAPABILITIES,
  systemCapability,
  type SystemCapability,
  type SystemToolContext
} from './capabilities'
import { toSystemToolError } from './errors'
import { formatSystemToolResult } from './format'

export interface RayaToolDefinition {
  name: string
  label: string
  description: string
  parameters: Record<string, unknown>
  exposure?: 'direct' | 'deferred'
  annotations?: Record<string, unknown>
  execute(
    toolCallId: string,
    params: Record<string, unknown>,
    signal?: AbortSignal
  ): Promise<ToolResult>
}

export interface SystemToolsOptions {
  identity: AgentIdentity
  services: AgentServices
}

function toolDescription(capability: SystemCapability): string {
  return `${capability.description}\n用法：${capability.usage}`
}

function toolFromCapability(
  capability: SystemCapability,
  context: SystemToolContext
): RayaToolDefinition {
  return {
    name: capability.name,
    label: capability.label,
    description: toolDescription(capability),
    parameters: capability.paramsSchema,
    exposure: capability.exposure,
    annotations: {
      readOnlyHint: capability.readOnly,
      openWorldHint: false
    },
    async execute(
      _toolCallId: string,
      params: Record<string, unknown>,
      signal?: AbortSignal
    ): Promise<ToolResult> {
      try {
        const result = await capability.handler(params, context, { signal })
        return textResult(formatSystemToolResult(capability.name, result), {
          tool: capability.name
        })
      } catch (error) {
        const mapped = toSystemToolError(error)
        const hint = mapped.hint ? `\n建议：${mapped.hint}` : ''
        return failureResult(
          `${capability.label}没有完成：${mapped.message}${hint}`,
          mapped.code,
          mapped.details
        )
      }
    }
  }
}

/**
 * 按角色装配系统 / 保险库工具。
 *
 * `raya_provider_list/show/models` 与 `vault_list` 常驻，其余延迟。
 * worker 只拿 `vault_list`；Chief 多一个 `vault_request`；系统管家拿全部。
 */
export function createSystemTools(options: SystemToolsOptions): RayaToolDefinition[] {
  const { identity, services } = options
  // 没有保险库 broker 时（例如只跑工具装配的单测），不装配任何系统 / 保险库工具。
  if (!services.vaultRequests) return []

  const names: string[] = []
  if (identity.role === 'system') {
    // 供应商 / 模型工具需要模型设置与密钥卡片服务；缺失时只保留保险库工具。
    if (services.modelSettings && services.providerKeys) {
      for (const capability of SYSTEM_CAPABILITIES) {
        if (capability.method.startsWith('provider.') || capability.method.startsWith('model.')) {
          names.push(capability.name)
        }
      }
    }
    names.push('vault_list', 'vault_request')
  } else if (identity.role === 'chief') {
    names.push('vault_list', 'vault_request')
  } else {
    names.push('vault_list')
  }

  const context: SystemToolContext = {
    identity,
    modelSettings: services.modelSettings,
    vault: services.vaultRequests,
    providerKeys: services.providerKeys
  }
  return names.map((name) => toolFromCapability(systemCapability(name), context))
}