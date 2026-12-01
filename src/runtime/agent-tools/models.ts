/**
 * 模型域工具：只读查看供应商 / 模型目录与当前模型分配。
 *
 * 只读是有意为之：改默认模型、按 bot 覆盖或写入密钥都在设置页完成，
 * 工具层不提供写入路径，密钥内容（明文）永远不进模型上下文。
 */
import type { ModelSettingsService } from '../settings/model-settings'
import { ToolArgumentError, textResult, toolFailure, type ToolResult } from './result'

export interface ModelToolOptions {
  modelSettings?: ModelSettingsService
}

export const READ_MODELS_TOOL_NAME = 'read_models'

/** 装配顺序同时也是 toolNamesForRole 的顺序。 */
export const MODEL_TOOL_NAMES = [READ_MODELS_TOOL_NAME] as const

const READ_ACTIONS = ['catalog', 'get'] as const

function describeCatalog(modelSettings: ModelSettingsService): Record<string, unknown> {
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

function actionParam(params: Record<string, unknown>): string {
  const raw = params.action
  if (typeof raw !== 'string' || !READ_ACTIONS.includes(raw as (typeof READ_ACTIONS)[number])) {
    throw new ToolArgumentError(`action 必须是 ${READ_ACTIONS.join(' / ')} 之一。`)
  }
  return raw
}

function requireModelSettings(options: ModelToolOptions): ModelSettingsService {
  if (!options.modelSettings) {
    throw new ToolArgumentError('当前运行时没有注入模型设置服务，无法读取模型目录。')
  }
  return options.modelSettings
}

export function createReadModelsTool(options: ModelToolOptions): unknown {
  return {
    name: READ_MODELS_TOOL_NAME,
    label: '读取模型设置',
    description:
      '只读。action=catalog 返回本机 PI 支持的提供商与各自的可用模型（每个提供商最多列 40 个，超出会标 truncated）；' +
      'action=get 返回当前应用默认模型、每个 bot 的模型覆盖、可绑定提供商与候选模型。' +
      '密钥只以「已配置 / 未配置」布尔值出现，绝不返回密钥内容；' +
      '它不能修改默认模型、不能写密钥、不能切换供应商，这些操作在设置页完成。',
    promptSnippet: '查看本机 PI 的提供商 / 模型目录，或当前默认模型与按 bot 覆盖。',
    exposure: 'direct',
    annotations: { readOnlyHint: true, idempotentHint: true },
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: [...READ_ACTIONS],
          description: 'catalog 看提供商与模型；get 看当前默认模型与按 bot 覆盖。'
        }
      },
      required: ['action'],
      additionalProperties: false
    },
    async execute(
      _toolCallId: string,
      params: Record<string, unknown>
    ): Promise<ToolResult> {
      try {
        const action = actionParam(params)
        const settings = requireModelSettings(options)
        const payload =
          action === 'catalog' ? describeCatalog(settings) : settings.describeForBot()
        return textResult(JSON.stringify(payload, null, 2), { action })
      } catch (error) {
        return toolFailure('读取模型设置', null, error)
      }
    }
  }
}
