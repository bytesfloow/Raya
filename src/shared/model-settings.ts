/**
 * 供应商 / 模型设置的共享 DTO。
 *
 * 只放可序列化、且不含任何密钥明文的数据：
 * - 目录从本机 PI SDK 的 ModelRuntime 只读探查得到，不在 Raya 里另造供应商体系；
 * - 「已配置 / 未配置」一律用布尔表示，密钥明文只在运行时的加密存储里出现；
 * - UI 与 Main bot 共用同一组操作（ModelSettingsOperation）作为生效入口。
 */

export interface ModelRef {
  providerId: string
  modelId: string
}

/**
 * 思考级别：与 PI SDK 的 ThinkingLevel 对齐。
 * 设置值里的 null 表示「沿用本机 PI 的默认级别」，不是 off。
 */
export type ModelThinkingLevel = 'off' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max'

export const MODEL_THINKING_LEVELS: readonly ModelThinkingLevel[] = [
  'off',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max'
]

export const MODEL_THINKING_LEVEL_LABELS: Record<ModelThinkingLevel, string> = {
  off: '关闭',
  minimal: '最低',
  low: '低',
  medium: '中',
  high: '高',
  xhigh: '很高',
  max: '最高'
}

/** 真正写入 Raya 状态的设置（不含密钥）。 */
export interface ModelSettingsData {
  defaultProviderId: string
  defaultModelId: string
  /** botId -> 覆盖；不存在的 bot 表示使用系统默认。 */
  overrides: Record<string, ModelRef>
  /** 全局思考级别；null 表示沿用本机 PI 默认。 */
  thinkingLevel: ModelThinkingLevel | null
  /** botId -> 思考级别覆盖；不存在的 bot 用全局值。 */
  thinkingOverrides: Record<string, ModelThinkingLevel>
  updatedAt: string | null
}

/** 已绑定的一家供应商，以及它在Raya 内预选的模型 id。 */
export interface BoundProvider {
  providerId: string
  preselected: string[]
}

/** 预选模型生成的候选项；「模型」页的唯一候选来源。 */
export interface ModelCandidate extends ModelRef {
  providerName: string
  modelName: string
  /** 形如「DeepSeek / DeepSeek V4 Pro」。 */
  label: string
  /** Raya 是否保存了这家供应商的密钥（只暴露布尔）。 */
  keyConfigured: boolean
  /** 是否真的可用：不需要密钥，或已经有 Raya / 本机 PI 的凭据。 */
  available: boolean
}

/** 系统命令读取的提供商概览：目录 + 绑定 / 密钥状态；不含任何密钥明文。 */
export interface ProviderOverviewItem {
  id: string
  name: string
  bound: boolean
  keyRequired: boolean
  /** Raya 是否保存了密钥；未绑定时为 null（不适用）。 */
  keyConfigured: boolean | null
  /** 已绑定的供应商是否可用；未绑定时为 null（不适用）。 */
  available: boolean | null
  preselected: Array<{ id: string; name: string }>
  /** 本机目录里的模型数量；完整模型列表留给后续独立命令，避免列表输出过大。 */
  modelCount: number
  /** 凭据来源：Raya 密钥 / 本机 PI / 未配置 / 不需要。 */
  credentialSource?: ProviderCredentialSource
}

export interface ProviderDefaultView {
  providerId: string
  modelId: string
  providerName: string
  modelName: string
  available: boolean
}

export interface ProviderOverrideView {
  botId: string
  botName: string
  teamName: string | null
  providerId: string
  modelId: string
  providerName: string
  modelName: string
}

/** `raya_provider_list` 的只读数据：默认模型、bot 覆盖与全部提供商目录。 */
export interface ProviderOverview {
  customized: boolean
  default: ProviderDefaultView | null
  overrides: ProviderOverrideView[]
  providers: ProviderOverviewItem[]
  source: string
  error: string | null
}

/** 界面看到的已绑定供应商：只有布尔状态，没有密钥明文。 */
export interface BoundProviderView extends BoundProvider {
  name: string
  abbr: string
  keyRequired: boolean
  /** Raya 是否保存了密钥。 */
  keyConfigured: boolean
  /** 是否可用于生效（Raya 密钥或本机 PI 凭据）。 */
  available: boolean
  preselectedModels: Array<{ id: string; name: string }>
  /** 本机目录中该供应商支持的全部模型，用于编辑页勾选。 */
  models: Array<{ id: string; name: string }>
}

/** 凭据来源；`none` 表示需要密钥但 Raya 与本机 PI 都没有。 */
export type ProviderCredentialSource = 'raya' | 'pi' | 'none' | 'not_required'

/** 拦截说明：界面只用 title / text；命令层额外读取 hint / details。 */
export interface ModelBlockInfo {
  title: string
  text: string
  /** 可操作建议，直接展示给智能体或用户。 */
  hint?: string
  /** 结构化引用位置，供命令输出；界面可以忽略。 */
  details?: unknown
}

/** 单个 bot 的展示信息。 */
export interface BotLabelView {
  id: string
  name: string
  teamName: string | null
}

/** 带展示名的模型引用；命令结果统一用它描述 before / after。 */
export interface ModelRefLabel extends ModelRef {
  providerName: string
  modelName: string
}

/** 命令层看到的供应商状态。 */
export interface ProviderStatusView {
  id: string
  name: string
  bound: boolean
  keyRequired: boolean
  keyConfigured: boolean
  credentialSource: ProviderCredentialSource
  available: boolean
}

/** 供应商的默认 / 覆盖引用位置。 */
export interface ProviderReferenceView {
  kind: 'default' | 'override'
  botId: string | null
  botName: string | null
  teamName: string | null
  modelId: string
  modelName: string
}

export interface ProviderUsageView {
  defaultModelId: string | null
  defaultModelName: string | null
  overrides: Array<{
    botId: string
    botName: string
    teamName: string | null
    modelId: string
    modelName: string
  }>
}

export interface ProviderDetailView {
  provider: ProviderStatusView
  preselected: Array<{ id: string; name: string }>
  modelCount: number
  usages: ProviderUsageView
}

export interface ProviderModelItem {
  id: string
  name: string
  reasoning: boolean
  contextWindow: number | null
  maxTokens: number | null
  input: string[]
  preselected: boolean
  isDefault: boolean
  usedByBots: number
}

export interface ProviderModelList {
  provider: { id: string; name: string; bound: boolean }
  models: ProviderModelItem[]
  total: number
  limit: number
  offset: number
  truncated: boolean
}

export interface ProviderBindResult {
  ok: true
  changed: boolean
  alreadyBound: boolean
  provider: ProviderStatusView
  preselected: Array<{ id: string; name: string }>
  default: { before: ModelRefLabel | null; after: ModelRefLabel | null; changed: boolean }
}

export interface ProviderSelectResult {
  ok: true
  changed: boolean
  provider: ProviderStatusView
  preselected: Array<{ id: string; name: string }>
}

export interface ProviderUnbindResult {
  ok: true
  changed: boolean
  alreadyUnbound: boolean
  provider: ProviderStatusView
  removedPreselected: Array<{ id: string; name: string }>
  keyRemoved: boolean
}

export interface ProviderKeyResult {
  ok: true
  changed: boolean
  provider: ProviderStatusView
}

export interface ProviderDefaultResult {
  ok: true
  changed: boolean
  default: { before: ModelRefLabel | null; after: ModelRefLabel | null; changed: boolean }
}

export interface ProviderOverrideResult {
  ok: true
  changed: boolean
  bot: BotLabelView
  override: { before: ModelRefLabel | null; after: ModelRefLabel | null; changed: boolean }
}

/** 解绑 / 移除密钥 / 清除覆盖的 --dry-run 预览。 */
export interface ProviderCommandPreview {
  ok: true
  dryRun: true
  changed: false
  blocked: boolean
  references: ProviderReferenceView[]
  /** 具体会移除什么；不同命令只填相关字段。 */
  wouldRemove: {
    binding?: boolean
    key?: boolean
    preselected?: Array<{ id: string; name: string }>
    override?: ModelRefLabel | null
  }
  /** 被拦截时的可操作建议。 */
  hint?: string
  blockText?: string
}

/** 界面读取到的设置视图：设置值 + 每个提供商的已配置布尔。 */
export interface ModelSettingsView extends ModelSettingsData {
  boundProviders: BoundProviderView[]
  candidates: ModelCandidate[]
  keyConfigured: Record<string, boolean>
  /** 当前生效的默认模型是否可用；false 表示这家供应商已经没有密钥。 */
  defaultAvailable: boolean
  /** false 表示尚未保存过，完全沿用本机 PI 的默认模型。 */
  customized: boolean
}

export interface ModelCatalogModel {
  id: string
  name: string
  /** 以下字段来自本机 PI 目录，用于选择模型时展示；旧调用方可以忽略。 */
  reasoning?: boolean
  contextWindow?: number
  maxTokens?: number
  input?: string[]
}

export interface ModelCatalogProvider {
  id: string
  name: string
  /** 该提供商是否支持填写 API 密钥（由 PI 的 auth 能力决定）。 */
  keyRequired: boolean
  /** 本机 PI 或 Raya 是否已经为其配置凭据；只暴露布尔。 */
  configured: boolean
  models: ModelCatalogModel[]
}

export interface ModelCatalogView {
  providers: ModelCatalogProvider[]
  /** 目录来源说明；error 非空时目录可能不完整。 */
  source: string
  error: string | null
}

/**
 * 界面 / Main bot 共用的最小操作单元。
 * UI 与系统命令都直接调用 applyOperation，不存在待确认状态。
 * 密钥只在内存中随载荷流转，绝不写入数据库或日志。
 */
export type ModelSettingsOperation =
  | { kind: 'bind_provider'; providerId: string; apiKey?: string | null; preselected: string[] }
  | { kind: 'set_preselected'; providerId: string; preselected: string[] }
  | { kind: 'set_default'; providerId: string; modelId: string }
  | { kind: 'set_override'; botId: string; ref: ModelRef | null }
  /** 设置全局思考级别；null 表示恢复为本机 PI 默认。 */
  | { kind: 'set_thinking_level'; level: ModelThinkingLevel | null }
  /** 设置单个 bot 的思考级别覆盖；null 表示跟随全局。 */
  | { kind: 'set_thinking_override'; botId: string; level: ModelThinkingLevel | null }
  /**
   * 保存密钥。空串与省略字段都表示「不修改」（与占位提示「已配置，填写则替换」一致）；
   * 删除密钥必须显式走 remove_key，不会被空值静默触发。
   */
  | { kind: 'save_key'; providerId: string; apiKey?: string | null }
  /** 显式移除 Raya 保存的这家供应商密钥；没有密钥时校验直接拒绝。 */
  | { kind: 'remove_key'; providerId: string }
  | { kind: 'remove_provider'; providerId: string }

/** 系统命令与界面共用的模型设置载荷；密钥只在内存中随载荷流转。 */
export interface ModelSettingsInput {
  operations: ModelSettingsOperation[]
}
