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

/** 真正写入应用状态的设置（不含密钥）。 */
export interface ModelSettingsData {
  defaultProviderId: string
  defaultModelId: string
  /** botId -> 覆盖；不存在的 bot 表示使用系统默认。 */
  overrides: Record<string, ModelRef>
  updatedAt: string | null
}

/** 已绑定的一家供应商，以及它在本应用内预选的模型 id。 */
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

/** 拦截说明：只有说明文字，按钮由界面决定（一律只有「知道了」）。 */
export interface ModelBlockInfo {
  title: string
  text: string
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

export interface ModelCatalogProvider {
  id: string
  name: string
  /** 该提供商是否支持填写 API 密钥（由 PI 的 auth 能力决定）。 */
  keyRequired: boolean
  /** 本机 PI 或 Raya 是否已经为其配置凭据；只暴露布尔。 */
  configured: boolean
  models: Array<{ id: string; name: string }>
}

export interface ModelCatalogView {
  providers: ModelCatalogProvider[]
  /** 目录来源说明；error 非空时目录可能不完整。 */
  source: string
  error: string | null
}

/**
 * 界面 / Main bot 共用的最小操作单元。
 * UI 校验后立即生效；Main bot 先生成确认卡片，确认后调用同一个 applyOperation。
 * 密钥只在内存中随载荷流转，绝不落进提案 JSON。
 */
export type ModelSettingsOperation =
  | { kind: 'bind_provider'; providerId: string; apiKey?: string | null; preselected: string[] }
  | { kind: 'set_preselected'; providerId: string; preselected: string[] }
  | { kind: 'set_default'; providerId: string; modelId: string }
  | { kind: 'set_override'; botId: string; ref: ModelRef | null }
  /**
   * 保存密钥。空串与省略字段都表示「不修改」（与占位提示「已配置，填写则替换」一致）；
   * 删除密钥必须显式走 remove_key，不会被空值静默触发。
   */
  | { kind: 'save_key'; providerId: string; apiKey?: string | null }
  /** 显式移除 Raya 保存的这家供应商密钥；没有密钥时校验直接拒绝。 */
  | { kind: 'remove_key'; providerId: string }
  | { kind: 'remove_provider'; providerId: string }

/** 界面 / Main bot 共用的待确认载荷；密钥只在内存中随载荷流转。 */


export interface ModelSettingsInput {
  defaultProviderId: string
  defaultModelId: string
  /** botId -> 覆盖；null 表示取消该 bot 的覆盖。 */
  overrides: Record<string, ModelRef | null>
  /** providerId -> 密钥；null 与空串都表示不改动（删除请用 remove_key）。仅在内存里存在。 */
  apiKeys?: Record<string, string | null>
  /** 新交互的操作列表；存在时优先走操作路径。旧卡片没有这个字段。 */
  operations?: ModelSettingsOperation[]
}
