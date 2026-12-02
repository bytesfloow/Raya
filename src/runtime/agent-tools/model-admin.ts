/**
 * 供应商 / 模型域的唯一写工具：只改「应用默认模型」与「按 bot 的模型覆盖」。
 *
 * 这个工具的职责被刻意收窄：它只构造 set_default / set_override 两种操作，
 * 参数表里没有、也不允许出现任何能携带密钥的字段。绑定供应商、写入 / 清除密钥、
 * 移除供应商都只能在设置页完成 —— 密钥明文永远不进模型上下文。
 *
 * 写操作仍然只有一条生效路径：ProposalService 的确认卡片 → ModelSettingsService.applyOperation。
 */
import type { OrganizationRepository } from '../../persistence'
import type { ProposalService } from '../organization/proposals'
import type { ModelSettingsService } from '../settings/model-settings'
import type { ModelCatalogProvider, ModelSettingsOperation } from '../../shared/model-settings'
import { LookupError, resolveBot } from './support'
import {
  ToolArgumentError,
  proposalOutcomeResult,
  toolFailure,
  type ProposalOutcome,
  type ToolResult
} from './result'
import { actionParam, requiredText, textParam } from './params'

export interface ModelAdminToolOptions {
  repo: OrganizationRepository
  proposals: ProposalService
  /** 当前会话 id：确认卡片会落在发起的那个会话里。 */
  conversationId: string
  modelSettings?: ModelSettingsService
}

export const MANAGE_MODEL_TOOL_NAME = 'manage_model'

const MANAGE_ACTIONS = ['set_default', 'set_override'] as const

function requireModelSettings(options: ModelAdminToolOptions): ModelSettingsService {
  if (!options.modelSettings) {
    throw new ToolArgumentError('当前运行时没有注入模型设置服务，无法修改模型分配。')
  }
  return options.modelSettings
}

/* --------------------------------- 目标解析 --------------------------------- */

/** 提供商按 id 或显示名解析；大小写不敏感，避免模型凭直觉写「deepseek」。 */
function resolveProvider(
  settings: ModelSettingsService,
  ref: string
): ModelCatalogProvider {
  const text = ref.trim()
  if (!text) throw new ToolArgumentError('provider 不能为空。')
  const lowered = text.toLowerCase()
  const providers = settings.getCatalog().providers
  const provider =
    providers.find((item) => item.id === text) ??
    providers.find((item) => item.name === text) ??
    providers.find((item) => item.id.toLowerCase() === lowered) ??
    providers.find((item) => item.name.toLowerCase() === lowered) ??
    null
  if (!provider) {
    throw new LookupError(
      'not_found',
      `找不到提供商「${text}」。先用 read_models 的 action=catalog 看本机支持的提供商。`
    )
  }
  return provider
}

function resolveModel(provider: ModelCatalogProvider, ref: string): string {
  const text = ref.trim()
  if (!text) throw new ToolArgumentError('model 不能为空。')
  const lowered = text.toLowerCase()
  const model =
    provider.models.find((item) => item.id === text) ??
    provider.models.find((item) => item.name === text) ??
    provider.models.find((item) => item.id.toLowerCase() === lowered) ??
    provider.models.find((item) => item.name.toLowerCase() === lowered) ??
    null
  if (!model) {
    throw new LookupError(
      'not_found',
      `「${provider.name}」没有模型「${text}」。先用 read_models 确认该提供商的模型 id。`
    )
  }
  return model.id
}

/* --------------------------------- 操作组装 --------------------------------- */

function buildOperation(
  options: ModelAdminToolOptions,
  params: Record<string, unknown>
): { operation: ModelSettingsOperation; target: string } {
  const settings = requireModelSettings(options)
  const action = actionParam(params, MANAGE_ACTIONS)

  if (action === 'set_default') {
    const provider = resolveProvider(settings, requiredText(params, 'provider', '提供商 id 或名称'))
    const modelId = resolveModel(
      provider,
      requiredText(params, 'model', '模型 id 或名称')
    )
    return {
      operation: { kind: 'set_default', providerId: provider.id, modelId },
      target: `${provider.name} / ${modelId}`
    }
  }

  const bot = resolveBot(options.repo, requiredText(params, 'bot', 'bot id 或名称'))
  const providerRef = textParam(params, 'provider')
  const modelRef = textParam(params, 'model')
  // 任一为空即表示清除该 bot 的覆盖，回到应用默认模型。
  if (!providerRef || !modelRef) {
    return { operation: { kind: 'set_override', botId: bot.id, ref: null }, target: bot.name }
  }
  const provider = resolveProvider(settings, providerRef)
  const modelId = resolveModel(provider, modelRef)
  return {
    operation: {
      kind: 'set_override',
      botId: bot.id,
      ref: { providerId: provider.id, modelId }
    },
    target: `${bot.name} · ${provider.name} / ${modelId}`
  }
}

/* ---------------------------------- 工具实现 ---------------------------------- */

export function createManageModelTool(options: ModelAdminToolOptions): unknown {
  return {
    name: MANAGE_MODEL_TOOL_NAME,
    label: '修改模型分配',
    description:
      '改模型的分配，只有两种动作。action=set_default 需要 provider 与 model，改整个应用的默认模型；' +
      'action=set_override 需要 bot，再加 provider 与 model 改这个 bot 的模型覆盖；provider 或 model 任一个留空表示清除覆盖、回到默认。' +
      'provider / model / bot 都可以给 id 或显示名。能选的模型限于本机已绑定供应商的预选模型（read_models 的 action=get 里的 candidates）。' +
      '写操作先出确认卡片：只有 status="applied" 才生效，status="rejected" 是用户拒绝，不是故障。' +
      '每条会话最多一张待确认卡片：本会话已有待确认时本次调用立即失败并返回旧卡标题，' +
      '不要声称同一条会话能出两张卡；不同会话的变更可以并行推进。' +
      '密钥不由本工具修改，绑定供应商、填写或清除密钥、移除供应商都需要在设置页面操作：这个工具没有任何参数能携带密钥。',
    annotations: { destructiveHint: true },
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: [...MANAGE_ACTIONS],
          description: 'set_default 改应用默认模型、set_override 改某个 bot 的模型覆盖。'
        },
        provider: {
          type: 'string',
          description:
            '提供商 id 或显示名，例如 deepseek 或 DeepSeek。set_default 必填；set_override 留空表示清除覆盖。'
        },
        model: {
          type: 'string',
          description:
            '模型 id 或显示名，例如 deepseek-v4-pro 或 DeepSeek V4 Pro。set_default 必填；set_override 留空表示清除覆盖。'
        },
        bot: {
          type: 'string',
          description: 'set_override 必填：目标 bot 的 id 或名称。'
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
        const { operation, target: label } = buildOperation(options, params)
        target = label
        // 只把这两种操作交给确认卡片；载荷里没有任何密钥字段。
        const outcome = await options.proposals.propose(
          {
            kind: 'model_settings',
            input: {
              defaultProviderId: operation.kind === 'set_default' ? operation.providerId : '',
              defaultModelId: operation.kind === 'set_default' ? operation.modelId : '',
              overrides: {},
              operations: [operation]
            }
          },
          signal,
          options.conversationId
        )
        const result: ProposalOutcome = {
          status: outcome.status,
          proposalId: outcome.proposal.id,
          message: outcome.message,
          changesApplied: outcome.status === 'applied'
        }
        return proposalOutcomeResult(result)
      } catch (error) {
        return toolFailure('修改模型分配', target, error)
      }
    }
  }
}