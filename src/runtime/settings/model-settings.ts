/**
 * 供应商 / 模型设置服务。
 *
 * - 提供商 / 模型目录：只从本机 PI SDK 的 ModelRuntime 只读探查，不在 Raya 里另造体系；
 * - 非密钥设置：复用 SQLite app_state 保存（与团队数据同一份持久化）；
 * - 密钥：单独写入工作目录下的 raya-model-keys.json，用 Electron safeStorage 加密，
 *   明文只短暂存在于内存，绝不进入数据库、聊天、通知或日志；
 * - 界面与 Main bot 共用 validateOperation / applyOperation，校验通过后立即生效。
 */
import { randomUUID } from 'node:crypto'
import { readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { modelCrypto } from './crypto-bridge'
import type {
  AuthOperationOptions,
  Credential,
  CredentialInfo,
  CredentialStore
} from '@earendil-works/pi-ai'
import type { OrganizationRepository } from '../../persistence'
import {
  MODEL_THINKING_LEVELS,
  MODEL_THINKING_LEVEL_LABELS
} from '../../shared/model-settings'
import type { BotRecord } from '../../shared/organization'
import type {
  BotLabelView,
  BoundProvider,
  BoundProviderView,
  ModelBlockInfo,
  ModelCandidate,
  ModelCatalogModel,
  ModelCatalogProvider,
  ModelCatalogView,
  ModelRef,
  ModelRefLabel,
  ModelSettingsOperation,
  ModelSettingsView,
  ModelThinkingLevel,
  ProviderBindResult,
  ProviderCommandPreview,
  ProviderCredentialSource,
  ProviderDefaultResult,
  ProviderDetailView,
  ProviderKeyResult,
  ProviderModelItem,
  ProviderModelList,
  ProviderOverrideResult,
  ProviderReferenceView,
  ProviderSelectResult,
  ProviderStatusView,
  ProviderUnbindResult,
  ProviderUsageView,
  ProviderDefaultView,
  ProviderOverrideView,
  ProviderOverview,
  ProviderOverviewItem
} from '../../shared/model-settings'

export const MODEL_SETTINGS_STATE_KEY = 'raya.model_settings.v1'
const KEY_FILE_VERSION = 1

interface StoredData {
  defaultProviderId: string
  defaultModelId: string
  overrides: Record<string, ModelRef>
  thinkingLevel: ModelThinkingLevel | null
  thinkingOverrides: Record<string, ModelThinkingLevel>
  updatedAt: string | null
  /** 已绑定供应商 + 预选模型；非密钥，存 SQLite。 */
  boundProviders: BoundProvider[]
}

interface KeyFile {
  version: number
  keys: Record<string, string>
}

/** 预选 / 移除被引用时的拦截：调用方只展示说明，不执行会失败的变更。 */
export class ModelSettingsBlockedError extends Error {
  constructor(readonly info: ModelBlockInfo) {
    super(info.text)
    this.name = 'ModelSettingsBlockedError'
  }
}

/** 命令层可区分的业务错误；由 RPC 能力表转成结构化回执。 */
export class ModelSettingsCommandError extends Error {
  constructor(
    readonly code: 'usage' | 'not_found' | 'ambiguous' | 'conflict',
    message: string,
    readonly hint?: string,
    readonly details?: unknown
  ) {
    super(message)
    this.name = 'ModelSettingsCommandError'
  }
}

/**
 * 需要用户填写供应商密钥时的回调。
 * 命令层把它接到对话卡片上；`applyKey` 在卡片提交的调用栈里执行，
 * 失败时卡片保留并显示错误，用户可以重试。
 */
export interface ModelKeyRequestPort {
  request(info: {
    providerId: string
    providerName: string
    purpose: string
    replacing: boolean
    applyKey: (value: string) => Promise<void>
  }): Promise<void>
}

/** 只读读取本机 PI 的 auth.json；所有写操作只发生在内存快照里，绝不回写 PI 配置。 */
class PiSnapshotCredentialStore implements CredentialStore {
  private readonly credentials = new Map<string, Credential>()

  constructor(authPath: string) {
    try {
      const raw = readFileSync(authPath, 'utf8')
      const parsed = JSON.parse(raw) as Record<string, unknown>
      for (const [providerId, value] of Object.entries(parsed)) {
        if (!value || typeof value !== 'object') continue
        const credential = value as Credential
        if (credential.type === 'api_key' || credential.type === 'oauth') {
          this.credentials.set(providerId, credential)
        }
      }
    } catch {
      // 没有 auth.json 是正常情况；保持空快照即可。
    }
  }

  async read(providerId: string, _options?: AuthOperationOptions): Promise<Credential | undefined> {
    const value = this.credentials.get(providerId)
    return value ? { ...value } : undefined
  }

  /** 同步判断本机 PI 是否已为这家供应商配置凭据；只返回布尔，不读明文。 */
  hasCredential(providerId: string): boolean {
    return this.credentials.has(providerId)
  }

  async list(_options?: AuthOperationOptions): Promise<readonly CredentialInfo[]> {
    return Array.from(this.credentials.entries()).map(([providerId, credential]) => ({
      providerId,
      type: credential.type
    }))
  }

  async modify(
    providerId: string,
    fn: (current: Credential | undefined) => Promise<Credential | undefined>,
    options?: AuthOperationOptions
  ): Promise<Credential | undefined> {
    const current = await this.read(providerId, options)
    const next = await fn(current)
    // 契约：fn 返回 undefined 表示“保持原样”，不是删除；只有显式 delete 才移除。
    if (next === undefined) return current
    this.credentials.set(providerId, next)
    return next
  }

  async delete(providerId: string, _options?: AuthOperationOptions): Promise<void> {
    this.credentials.delete(providerId)
  }
}

/** PI 凭据只读 + Raya 密钥覆盖；PI 的 auth.json / settings.json 永不被写入。 */
export class OverlayCredentialStore implements CredentialStore {
  private readonly overlay = new Map<string, Credential | null>()

  constructor(
    private readonly base: CredentialStore,
    private readonly readRayaKey: (providerId: string) => string | null,
    private readonly listRayaKeyProviders: () => string[]
  ) {}

  /**
   * 优先级：显式 overlay > Raya 加密密钥 > PI auth.json。
   *
   * overlay 里的 `null` 只由 delete()（登出）写入，表示“已注销，屏蔽底层凭据”；
   * 它是唯一合法的 null，绝不由 modify() 产生——PI 契约里 modify 的 fn 返回
   * undefined 意思是“保持不变”，把它当删除会永久封死该供应商。
   */
  async read(providerId: string, options?: AuthOperationOptions): Promise<Credential | undefined> {
    const inOverlay = this.overlay.get(providerId)
    if (inOverlay === null) return undefined
    if (inOverlay) return inOverlay
    const key = this.readRayaKey(providerId)
    if (key) return { type: 'api_key', key }
    return this.base.read(providerId, options)
  }

  async list(options?: AuthOperationOptions): Promise<readonly CredentialInfo[]> {
    const baseList = await this.base.list(options)
    const ids = new Map<string, CredentialInfo['type']>(
      baseList.map((item) => [item.providerId, item.type] as const)
    )
    for (const providerId of this.listRayaKeyProviders()) ids.set(providerId, 'api_key')
    // overlay 最后叠加，与 read() 优先级一致：先覆盖，再用 null（登出）真正移除。
    for (const [providerId, value] of this.overlay) {
      if (value) ids.set(providerId, value.type)
      else ids.delete(providerId)
    }
    return Array.from(ids, ([providerId, type]) => ({ providerId, type }))
  }

  async modify(
    providerId: string,
    fn: (current: Credential | undefined) => Promise<Credential | undefined>,
    options?: AuthOperationOptions
  ): Promise<Credential | undefined> {
    const current = await this.read(providerId, options)
    const next = await fn(current)
    // undefined = 保持不变（例如 OAuth 刷新时发现已经不是 oauth 了）。
    if (next === undefined) return current
    this.overlay.set(providerId, next)
    return next
  }

  async delete(providerId: string, _options?: AuthOperationOptions): Promise<void> {
    // 登出：写 null 做屏蔽，不删条目——删条目会回落到底层 PI 凭据或 Raya 密钥。
    // 只影响本次会话的内存覆盖，不删除用户本机 PI 的凭据。
    this.overlay.set(providerId, null)
  }
}

function isThinkingLevel(value: unknown): value is ModelThinkingLevel {
  return (
    typeof value === 'string' &&
    (MODEL_THINKING_LEVELS as readonly string[]).includes(value)
  )
}

function emptyStored(): StoredData {
  return {
    defaultProviderId: '',
    defaultModelId: '',
    overrides: {},
    thinkingLevel: null,
    thinkingOverrides: {},
    updatedAt: null,
    boundProviders: []
  }
}

const ABBREVIATIONS: Record<string, string> = {
  deepseek: 'DS',
  google: 'GE',
  'google-vertex': 'GV',
  zai: 'ZP',
  'zai-coding-cn': 'ZP',
  openai: 'OA',
  anthropic: 'AN',
  openrouter: 'OR'
}

function abbrFor(providerId: string, name: string): string {
  if (ABBREVIATIONS[providerId]) return ABBREVIATIONS[providerId]
  const letters = name.replace(/[^A-Za-z0-9\u4e00-\u9fa5]/g, '')
  return letters.slice(0, 2).toUpperCase() || '?'
}

export class ModelSettingsService {
  private readonly keyFilePath: string
  private cachedSettings: StoredData
  /** providerId -> 加密后的 base64；只用于写盘。 */
  private keyCache: Record<string, string> = {}
  /** providerId -> 解密后的明文；只存在于进程内存。 */
  private plainKeys: Record<string, string> = {}
  private readonly crypto = modelCrypto
  private catalogCache: ModelCatalogView | null = null
  private runtime: import('@earendil-works/pi-coding-agent').ModelRuntime | null = null
  private overlayStore: OverlayCredentialStore | null = null
  private piAuth: CredentialStore | null = null
  /** 旧版设置没有 boundProviders；首次读取目录后把默认/覆盖涉及的供应商迁移为已绑定。 */
  private needsBoundMigration = false

  private constructor(private readonly repo: OrganizationRepository, databasePath: string) {
    this.keyFilePath = join(dirname(databasePath), 'raya-model-keys.json')
    this.cachedSettings = this.readStored()
  }

  static async create(repo: OrganizationRepository, databasePath: string): Promise<ModelSettingsService> {
    const service = new ModelSettingsService(repo, databasePath)
    await service.initRuntime()
    return service
  }

  private async initRuntime(): Promise<void> {
    const sdk = await import('@earendil-works/pi-coding-agent')
    this.piAuth = new PiSnapshotCredentialStore(join(sdk.getAgentDir(), 'auth.json'))
    this.overlayStore = new OverlayCredentialStore(
      this.piAuth,
      (providerId) => this.getPlainKey(providerId),
      () => Object.keys(this.keyCache)
    )
    this.runtime = await sdk.ModelRuntime.create({
      credentials: this.overlayStore,
      allowModelNetwork: false,
      refreshOnCreate: false
    })
    await this.loadKeys()
  }

  /** 交给 PI 会话使用的模型运行时：复用 PI 凭据，叠加 Raya 密钥，不写 PI 配置。 */
  getSessionModelRuntime(): unknown | null {
    return this.runtime
  }

  private readStored(): StoredData {
    const raw = this.repo.getAppStateValue(MODEL_SETTINGS_STATE_KEY)
    if (!raw) return emptyStored()
    try {
      const value = JSON.parse(raw) as Partial<StoredData>
      const legacy = !Array.isArray(value.boundProviders)
      this.needsBoundMigration = legacy
      return {
        defaultProviderId: typeof value.defaultProviderId === 'string' ? value.defaultProviderId : '',
        defaultModelId: typeof value.defaultModelId === 'string' ? value.defaultModelId : '',
        overrides: value.overrides && typeof value.overrides === 'object' ? value.overrides : {},
        thinkingLevel: isThinkingLevel(value.thinkingLevel) ? value.thinkingLevel : null,
        thinkingOverrides:
          value.thinkingOverrides && typeof value.thinkingOverrides === 'object'
            ? Object.fromEntries(
                Object.entries(value.thinkingOverrides).filter(([, level]) =>
                  isThinkingLevel(level)
                )
              )
            : {},
        updatedAt: typeof value.updatedAt === 'string' ? value.updatedAt : null,
        boundProviders: Array.isArray(value.boundProviders)
          ? value.boundProviders
              .filter((item) => item && typeof item.providerId === 'string')
              .map((item) => ({
                providerId: item.providerId,
                preselected: Array.isArray(item.preselected)
                  ? item.preselected.filter((id): id is string => typeof id === 'string')
                  : []
              }))
          : []
      }
    } catch {
      return emptyStored()
    }
  }

  private persistStored(next: StoredData): void {
    this.repo.setAppStateValue(MODEL_SETTINGS_STATE_KEY, JSON.stringify(next))
    this.cachedSettings = next
  }

  private readKeyFile(): KeyFile {
    try {
      const raw = readFileSync(this.keyFilePath, 'utf8')
      const value = JSON.parse(raw) as Partial<KeyFile>
      if (value.version !== KEY_FILE_VERSION || !value.keys || typeof value.keys !== 'object') {
        return { version: KEY_FILE_VERSION, keys: {} }
      }
      return { version: KEY_FILE_VERSION, keys: value.keys as Record<string, string> }
    } catch {
      return { version: KEY_FILE_VERSION, keys: {} }
    }
  }

  private getPlainKey(providerId: string): string | null {
    return this.plainKeys[providerId] ?? null
  }

  private writeKeyFile(keys: Record<string, string>): void {
    const payload: KeyFile = { version: KEY_FILE_VERSION, keys }
    const temp = `${this.keyFilePath}.${randomUUID()}.tmp`
    writeFileSync(temp, JSON.stringify(payload), { encoding: 'utf8', mode: 0o600 })
    renameSync(temp, this.keyFilePath)
  }

  private async loadKeys(): Promise<void> {
    this.keyCache = { ...this.readKeyFile().keys }
    this.plainKeys = {}
    for (const [providerId, encrypted] of Object.entries(this.keyCache)) {
      try {
        this.plainKeys[providerId] = await this.crypto.decrypt(encrypted)
      } catch (error) {
        console.error(`[raya:settings] decrypt key failed provider=${providerId}`, error)
      }
    }
  }

  getCatalog(): ModelCatalogView {
    if (this.catalogCache) return this.catalogCache
    if (!this.runtime) {
      this.catalogCache = {
        providers: [],
        source: '本机 PI SDK（尚未就绪）',
        error: '本机 PI 运行时尚未初始化。'
      }
      return this.catalogCache
    }
    const providers: ModelCatalogProvider[] = []
    for (const provider of this.runtime.getProviders()) {
      const models = this.runtime.getModels(provider.id)
      if (models.length === 0) continue
      providers.push({
        id: provider.id,
        name: provider.name || provider.id,
        // PI 的 auth.apiKey 是对象（有 name），不是 login 布尔；只要有该能力就允许填密钥。
        keyRequired: Boolean(provider.auth.apiKey),
        configured: Boolean(this.getPlainKey(provider.id)),
        models: models.map((model) => ({
          id: model.id,
          name: model.name || model.id,
          reasoning: typeof model.reasoning === 'boolean' ? model.reasoning : undefined,
          contextWindow: typeof model.contextWindow === 'number' ? model.contextWindow : undefined,
          maxTokens: typeof model.maxTokens === 'number' ? model.maxTokens : undefined,
          input: Array.isArray(model.input) ? model.input.map((item) => String(item)) : undefined
        }))
      })
    }
    providers.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'))
    this.catalogCache = {
      providers,
      source: '本机 PI SDK · ModelRuntime（只读）',
      error: this.runtime.getError() ?? null
    }
    return this.catalogCache
  }

  private migrateLegacyBindings(): void {
    if (!this.needsBoundMigration) return
    this.needsBoundMigration = false
    const refs: ModelRef[] = []
    if (this.cachedSettings.defaultProviderId && this.cachedSettings.defaultModelId) {
      refs.push({
        providerId: this.cachedSettings.defaultProviderId,
        modelId: this.cachedSettings.defaultModelId
      })
    }
    for (const ref of Object.values(this.cachedSettings.overrides)) refs.push(ref)
    const bound = new Map<string, string[]>()
    for (const ref of refs) {
      const list = bound.get(ref.providerId) ?? []
      if (!list.includes(ref.modelId)) list.push(ref.modelId)
      bound.set(ref.providerId, list)
    }
    if (!bound.size) return
    this.persistStored({
      ...this.cachedSettings,
      boundProviders: Array.from(bound, ([providerId, preselected]) => ({ providerId, preselected }))
    })
  }

  private providerById(providerId: string): ModelCatalogProvider | null {
    return this.getCatalog().providers.find((item) => item.id === providerId) ?? null
  }

  private modelName(providerId: string, modelId: string): string {
    return (
      this.providerById(providerId)?.models.find((model) => model.id === modelId)?.name ?? modelId
    )
  }

  private providerName(providerId: string): string {
    return this.providerById(providerId)?.name ?? providerId
  }

  /** Raya 自己保存的密钥是否存在；本机 PI 登录的凭据不在这里，也不由 Raya 删除。 */
  private hasRayaKey(providerId: string): boolean {
    return Boolean(this.keyCache[providerId])
  }

  /** 空串 / 纯空白 / 省略都表示「不修改」；只有显式 remove_key 才删除密钥。 */
  private isBlankKey(key: string | null | undefined): boolean {
    return (key ?? '').trim().length === 0
  }

  /**
   * 这家供应商的模型现在能不能真的调用：不需要密钥，或已有 Raya / 本机 PI 的凭据。
   * 模型可用性以它为准，未配置密钥的供应商不得成为生效默认。
   */
  isProviderAvailable(providerId: string): boolean {
    const provider = this.providerById(providerId)
    if (!provider) return false
    if (!provider.keyRequired) return true
    if (this.hasRayaKey(providerId)) return true
    if (this.getPlainKey(providerId)) return true
    return this.piAuth instanceof PiSnapshotCredentialStore
      ? this.piAuth.hasCredential(providerId)
      : false
  }

  /** 凭据来源只用于展示与命令提示，不暴露任何值。 */
  credentialSource(providerId: string): ProviderCredentialSource {
    const provider = this.providerById(providerId)
    const bound = this.getView().boundProviders.find((item) => item.providerId === providerId)
    return this.credentialSourceFor(
      providerId,
      provider?.keyRequired ?? bound?.keyRequired ?? false
    )
  }

  private candidatesFrom(boundProviders: BoundProvider[]): ModelCandidate[] {
    const out: ModelCandidate[] = []
    for (const bound of boundProviders) {
      const provider = this.providerById(bound.providerId)
      if (!provider) continue
      const available = this.isProviderAvailable(provider.id)
      for (const modelId of bound.preselected) {
        const model = provider.models.find((item) => item.id === modelId)
        if (!model) continue
        out.push({
          providerId: provider.id,
          modelId: model.id,
          providerName: provider.name,
          modelName: model.name,
          label: `${provider.name} / ${model.name}`,
          keyConfigured: this.hasRayaKey(provider.id),
          available
        })
      }
    }
    return out
  }

  /**
   * 兜底清理：默认 / 覆盖若不在候选池或已经不可用，回落到第一项可用候选；
   * 一项可用的都没有时清空默认（沿用本机 PI 默认），而不是静默指向必然失败的供应商。
   */
  private ensureValidity(): void {
    const options = this.candidatesFrom(this.cachedSettings.boundProviders)
    const available = options.filter((item) => item.available)
    const labels = new Set(options.map((item) => `${item.providerId}\u0000${item.modelId}`))
    const availableLabels = new Set(
      available.map((item) => `${item.providerId}\u0000${item.modelId}`)
    )
    const keyOf = (ref: ModelRef): string => `${ref.providerId}\u0000${ref.modelId}`
    const defaultRef: ModelRef = {
      providerId: this.cachedSettings.defaultProviderId,
      modelId: this.cachedSettings.defaultModelId
    }
    const defaultIsUsable = availableLabels.has(keyOf(defaultRef))
    if (!defaultRef.providerId || !labels.has(keyOf(defaultRef)) || !defaultIsUsable) {
      const first = available[0] ?? (defaultRef.providerId && labels.has(keyOf(defaultRef))
        ? options.find((item) => keyOf(item) === keyOf(defaultRef))
        : undefined)
      this.cachedSettings.defaultProviderId = first?.providerId ?? ''
      this.cachedSettings.defaultModelId = first?.modelId ?? ''
    }
    for (const [botId, ref] of Object.entries(this.cachedSettings.overrides)) {
      // 覆盖落到不可用供应商时改为「使用系统默认」，界面上可见地失效。
      if (!availableLabels.has(keyOf(ref))) delete this.cachedSettings.overrides[botId]
    }
  }

  private commit(next: StoredData): void {
    this.cachedSettings = next
    this.ensureValidity()
    this.persistStored({ ...this.cachedSettings })
    this.catalogCache = null
  }

  getView(): ModelSettingsView {
    this.migrateLegacyBindings()
    const settings = this.readStored()
    this.cachedSettings = settings
    this.migrateLegacyBindings()
    const catalog = this.getCatalog()
    const keyConfigured: Record<string, boolean> = {}
    const boundProviders: BoundProviderView[] = settings.boundProviders.map((bound) => {
      const provider = catalog.providers.find((item) => item.id === bound.providerId)
      const configured = Boolean(this.keyCache[bound.providerId])
      keyConfigured[bound.providerId] = configured
      const available = this.isProviderAvailable(bound.providerId)
      return {
        providerId: bound.providerId,
        preselected: [...bound.preselected],
        name: provider?.name ?? bound.providerId,
        abbr: abbrFor(bound.providerId, provider?.name ?? bound.providerId),
        keyRequired: provider?.keyRequired ?? false,
        keyConfigured: configured,
        available,
        preselectedModels: (provider?.models ?? [])
          .filter((model) => bound.preselected.includes(model.id))
          .map((model) => ({ id: model.id, name: model.name })),
        models: (provider?.models ?? []).map((model) => ({ id: model.id, name: model.name }))
      }
    })
    const candidates = this.candidatesFrom(settings.boundProviders)
    const defaultCandidate = candidates.find(
      (item) =>
        item.providerId === settings.defaultProviderId && item.modelId === settings.defaultModelId
    )
    return {
      ...settings,
      overrides: { ...settings.overrides },
      boundProviders,
      candidates,
      keyConfigured,
      // 未自定义默认时完全沿用本机 PI，不存在「不可用」问题。
      defaultAvailable: settings.defaultProviderId
        ? Boolean(defaultCandidate?.available)
        : true,
      customized: Boolean(settings.defaultProviderId && settings.defaultModelId)
    }
  }

  private botById(botId: string): BotRecord | null {
    const base = this.repo.getSnapshotBase()
    if (base.mainBot.id === botId) return base.mainBot
    // 系统管家是独立 bot，也要能设置 / 清除模型覆盖。
    for (const org of base.organizations) {
      const found = org.bots.find((bot) => bot.id === botId)
      if (found) return found
    }
    return base.unassignedBots.find((bot) => bot.id === botId) ?? null
  }

  /** 取消预选前调用；被引用时返回拦截信息。 */
  checkUncheck(providerId: string, modelId: string): ModelBlockInfo | null {
    const bound = this.cachedSettings.boundProviders.find((item) => item.providerId === providerId)
    if (!bound || !bound.preselected.includes(modelId)) return null
    const references = this.getModelReferences(providerId, modelId)
    if (!references.length) return null
    const isDefault = references.some((reference) => reference.kind === 'default')
    const model = this.modelName(providerId, modelId)
    const parts: string[] = []
    if (isDefault) parts.push('它是当前的全局默认模型')
    for (const reference of references) {
      if (reference.kind !== 'override') continue
      const team = reference.teamName ? `「${reference.teamName}」的` : ''
      parts.push(`${team}${reference.botName ?? reference.botId} 正在用它作为覆盖`)
    }
    const tail = isDefault
      ? '请先在「模型」里改用其他预选模型，再取消这一项。'
      : '请先在「模型」里改掉，再取消这一项。'
    return {
      title: `现在不能取消「${model}」`,
      text: `${parts.join('，')}。${tail}`,
      hint: tail,
      details: { references }
    }
  }

  /** 移除供应商前调用；任一默认 / 覆盖引用就拦截。 */
  checkRemove(providerId: string): ModelBlockInfo | null {
    const bound = this.cachedSettings.boundProviders.find((item) => item.providerId === providerId)
    if (!bound) return null
    const references = this.getProviderReferences(providerId)
    if (!references.length) return null
    const providerName = this.providerName(providerId)
    const parts = references.map((reference) => {
      if (reference.kind === 'default') {
        return `全局默认模型正在使用它的预选模型「${reference.modelName}」`
      }
      const team = reference.teamName ? `「${reference.teamName}」的` : ''
      return `${team}${reference.botName ?? reference.botId} 覆盖为「${providerName} / ${reference.modelName}」`
    })
    const tail = '请先在「模型」里改掉这些设置，再来移除。'
    return {
      title: `现在不能移除「${providerName}」`,
      text: `${parts.join('，')}。${tail}`,
      hint: tail,
      details: { references }
    }
  }

  /** 校验失败直接抛错，变更不会执行；被引用时抛 ModelSettingsBlockedError。 */
  validateOperation(op: ModelSettingsOperation): void {
    const catalog = this.getCatalog()
    const provider = (id: string): ModelCatalogProvider => {
      const found = catalog.providers.find((item) => item.id === id)
      if (!found) throw new Error(`本机 PI 不支持提供商「${id}」。`)
      return found
    }
    const assertPreselected = (id: string, models: string[]): void => {
      if (!Array.isArray(models)) throw new Error('预选模型列表无效。')
      const item = provider(id)
      for (const modelId of models) {
        if (!item.models.some((model) => model.id === modelId)) {
          throw new Error(`「${item.name}」不支持模型「${modelId}」。`)
        }
      }
      if (new Set(models).size !== models.length) throw new Error('预选模型有重复项。')
    }
    const assertKey = (providerId: string, key: string | null | undefined): void => {
      if (key === null || key === undefined) return
      if (key.length > 4096) throw new Error(`「${this.providerName(providerId)}」的密钥过长。`)
      if (!provider(providerId).keyRequired) {
        throw new Error(`「${this.providerName(providerId)}」不需要在此填写密钥。`)
      }
    }
    const assertCandidate = (providerId: string, modelId: string): void => {
      const candidate = this.candidatesFrom(this.cachedSettings.boundProviders).find(
        (item) => item.providerId === providerId && item.modelId === modelId
      )
      if (!candidate) {
        throw new Error(
          `「${this.providerName(providerId)} / ${this.modelName(providerId, modelId)}」不在已预选模型里。`
        )
      }
      // 未配置密钥的供应商不得成为生效默认 / 覆盖：先在设置里填密钥。
      if (!candidate.available) {
        throw new Error(
          `「${this.providerName(providerId)} / ${this.modelName(providerId, modelId)}」现在不可用：` +
            `「${this.providerName(providerId)}」还没有配置密钥（或凭据已失效）。` +
            '请先在「设置 → 供应商」填写这家供应商的密钥，再选择它的模型。'
        )
      }
    }
    const assertBound = (providerId: string): void => {
      if (!this.cachedSettings.boundProviders.some((item) => item.providerId === providerId)) {
        throw new Error(`「${this.providerName(providerId)}」尚未绑定。`)
      }
    }

    switch (op.kind) {
      case 'bind_provider': {
        provider(op.providerId)
        if (this.cachedSettings.boundProviders.some((item) => item.providerId === op.providerId)) {
          throw new Error(`「${this.providerName(op.providerId)}」已在绑定列表中。`)
        }
        assertPreselected(op.providerId, op.preselected)
        assertKey(op.providerId, op.apiKey)
        return
      }
      case 'set_preselected': {
        assertBound(op.providerId)
        assertPreselected(op.providerId, op.preselected)
        const bound = this.cachedSettings.boundProviders.find(
          (item) => item.providerId === op.providerId
        )!
        for (const modelId of bound.preselected) {
          if (op.preselected.includes(modelId)) continue
          const info = this.checkUncheck(op.providerId, modelId)
          if (info) throw new ModelSettingsBlockedError(info)
        }
        return
      }
      case 'set_default': {
        assertCandidate(op.providerId, op.modelId)
        return
      }
      case 'set_override': {
        const bot = this.botById(op.botId)
        if (!bot) throw new Error(`找不到 bot「${op.botId}」，无法设置模型覆盖。`)
        if (op.ref) assertCandidate(op.ref.providerId, op.ref.modelId)
        return
      }
      case 'set_thinking_level': {
        if (op.level !== null && !isThinkingLevel(op.level)) {
          throw new Error(`未知的思考级别：${String(op.level)}。`)
        }
        return
      }
      case 'set_thinking_override': {
        if (!this.botById(op.botId)) {
          throw new Error(`找不到 bot「${op.botId}」，无法设置思考级别。`)
        }
        if (op.level !== null && !isThinkingLevel(op.level)) {
          throw new Error(`未知的思考级别：${String(op.level)}。`)
        }
        return
      }
      case 'save_key': {
        assertBound(op.providerId)
        // 空串 = 不修改：与占位提示一致，绝不静默删除密钥。
        if (this.isBlankKey(op.apiKey)) return
        assertKey(op.providerId, op.apiKey)
        return
      }
      case 'remove_key': {
        assertBound(op.providerId)
        if (!this.hasRayaKey(op.providerId)) {
          throw new Error(
            `「${this.providerName(op.providerId)}」没有由 Raya 保存的密钥，不需要移除。` +
              '如果它使用的是本机 PI 登录的凭据，请在终端用 pi 注销，Raya 不会删除本机 PI 凭据。'
          )
        }
        return
      }
      case 'remove_provider': {
        assertBound(op.providerId)
        const info = this.checkRemove(op.providerId)
        if (info) throw new ModelSettingsBlockedError(info)
        return
      }
    }
  }

  /** 唯一生效入口：校验通过后写状态 / 密钥。UI 与 Main bot 都走这里。 */
  async applyOperation(op: ModelSettingsOperation): Promise<string> {
    this.validateOperation(op)
    const previousDefault = {
      providerId: this.cachedSettings.defaultProviderId,
      modelId: this.cachedSettings.defaultModelId
    }
    const previousOverrideCount = Object.keys(this.cachedSettings.overrides).length
    let keys = { ...this.keyCache }
    let plainKeys = { ...this.plainKeys }
    let keyChanged = false
    const bound = [...this.cachedSettings.boundProviders]

    switch (op.kind) {
      case 'bind_provider': {
        bound.push({ providerId: op.providerId, preselected: [...op.preselected] })
        // 空串与省略都表示「这次不写密钥」，绝不把空值当成删除。
        const bindKey = (op.apiKey ?? '').trim()
        if (bindKey.length > 0) {
          keys[op.providerId] = await this.crypto.encrypt(bindKey)
          plainKeys[op.providerId] = bindKey
          keyChanged = true
        }
        break
      }
      case 'set_preselected': {
        const index = bound.findIndex((item) => item.providerId === op.providerId)
        bound[index] = { providerId: op.providerId, preselected: [...op.preselected] }
        break
      }
      case 'set_default': {
        // 校验已保证在候选池里，这里只落库。
        break
      }
      case 'set_override': {
        break
      }
      case 'set_thinking_level':
      case 'set_thinking_override': {
        break
      }
      case 'save_key': {
        // 从磁盘恢复的卡片已被剔除 apiKey；undefined 表示不改动。
        // 空串同样表示「不修改」：删除必须显式调用 remove_key。
        const savedKey = (op.apiKey ?? '').trim()
        if (savedKey.length === 0) break
        keys[op.providerId] = await this.crypto.encrypt(savedKey)
        plainKeys[op.providerId] = savedKey
        keyChanged = true
        break
      }
      case 'remove_key': {
        delete keys[op.providerId]
        delete plainKeys[op.providerId]
        keyChanged = true
        break
      }
      case 'remove_provider': {
        const index = bound.findIndex((item) => item.providerId === op.providerId)
        if (index >= 0) bound.splice(index, 1)
        delete keys[op.providerId]
        delete plainKeys[op.providerId]
        keyChanged = true
        break
      }
    }

    const overrides: Record<string, ModelRef> = { ...this.cachedSettings.overrides }
    const thinkingOverrides: Record<string, ModelThinkingLevel> = {
      ...this.cachedSettings.thinkingOverrides
    }
    let thinkingLevel = this.cachedSettings.thinkingLevel
    if (op.kind === 'set_thinking_level') {
      thinkingLevel = op.level
    }
    if (op.kind === 'set_thinking_override') {
      if (op.level) thinkingOverrides[op.botId] = op.level
      else delete thinkingOverrides[op.botId]
    }
    if (op.kind === 'set_default') {
      this.cachedSettings.defaultProviderId = op.providerId
      this.cachedSettings.defaultModelId = op.modelId
    }
    if (op.kind === 'set_override') {
      if (op.ref) overrides[op.botId] = { ...op.ref }
      else delete overrides[op.botId]
    }

    // 先落到密钥缓存与文件，再 commit：否则 ensureValidity 会拿旧密钥判断可用性，
    // 移除密钥后的回落 / 失效会被它自己挡掉。
    if (keyChanged) {
      this.writeKeyFile(keys)
      this.keyCache = keys
      this.plainKeys = plainKeys
      this.catalogCache = null
    }
    this.commit({
      ...this.cachedSettings,
      boundProviders: bound,
      overrides,
      thinkingLevel,
      thinkingOverrides,
      updatedAt: new Date().toISOString()
    })
    const result = this.describeOperationResult(op)
    if (op.kind !== 'remove_key' && op.kind !== 'remove_provider') return result
    // 密钥移除后默认 / 覆盖可能已经回落：把变化写进结果，界面与用户都能看见。
    const next = this.cachedSettings
    const defaultChanged =
      previousDefault.providerId !== next.defaultProviderId ||
      previousDefault.modelId !== next.defaultModelId
    const overridesDropped = previousOverrideCount - Object.keys(next.overrides).length
    const notes: string[] = []
    if (defaultChanged) {
      notes.push(
        next.defaultProviderId
          ? `默认模型已回落到「${this.providerName(next.defaultProviderId)} / ${this.modelName(
              next.defaultProviderId,
              next.defaultModelId
            )}」。`
          : '没有可用的默认模型：已回落到本机 PI 默认，请到「设置 → 模型」重新选择。'
      )
    }
    if (!defaultChanged && next.defaultProviderId && !this.getView().defaultAvailable) {
      notes.push(
        `默认模型「${this.providerName(next.defaultProviderId)} / ${this.modelName(
          next.defaultProviderId,
          next.defaultModelId
        )}」现在不可用：请到「设置 → 模型」改用其他模型，或补上这家供应商的密钥。`
      )
    }
    if (overridesDropped > 0) {
      notes.push(`有 ${overridesDropped} 个 bot 的模型覆盖已回到「使用系统默认」。`)
    }
    return notes.length > 0 ? `${result}${notes.join('')}` : result
  }

  private describeOperationLabel(op: ModelSettingsOperation): string {
    switch (op.kind) {
      case 'bind_provider':
        return `绑定供应商「${this.providerName(op.providerId)}」`
      case 'set_preselected':
        return `更新「${this.providerName(op.providerId)}」的预选模型`
      case 'set_default':
        return '设置默认模型'
      case 'set_override':
        return `设置「${this.botById(op.botId)?.name ?? op.botId}」的模型覆盖`
      case 'set_thinking_level':
        return '设置全局思考级别'
      case 'set_thinking_override':
        return `设置「${this.botById(op.botId)?.name ?? op.botId}」的思考级别`
      case 'save_key':
        return `保存「${this.providerName(op.providerId)}」的密钥`
      case 'remove_key':
        return `移除「${this.providerName(op.providerId)}」的密钥`
      case 'remove_provider':
        return `移除「${this.providerName(op.providerId)}」的绑定`
    }
  }

  private describeOperationResult(op: ModelSettingsOperation): string {
    switch (op.kind) {
      case 'bind_provider':
        return `已绑定「${this.providerName(op.providerId)}」，预选与密钥已生效。`
      case 'set_preselected':
        return `已更新「${this.providerName(op.providerId)}」的预选模型。`
      case 'set_default':
        return `已设置默认模型：${this.providerName(op.providerId)} / ${this.modelName(op.providerId, op.modelId)}。`
      case 'set_override': {
        const bot = this.botById(op.botId)
        return op.ref
          ? `已设置「${bot?.name ?? op.botId}」的模型覆盖。`
          : `已取消「${bot?.name ?? op.botId}」的模型覆盖。`
      }
      case 'set_thinking_level':
        return op.level
          ? `全局思考级别已设为「${MODEL_THINKING_LEVEL_LABELS[op.level]}」。`
          : '全局思考级别已恢复为沿用本机 PI 默认。'
      case 'set_thinking_override': {
        const bot = this.botById(op.botId)
        return op.level
          ? `已设置「${bot?.name ?? op.botId}」的思考级别为「${MODEL_THINKING_LEVEL_LABELS[op.level]}」。`
          : `已取消「${bot?.name ?? op.botId}」的思考级别覆盖。`
      }
      case 'save_key':
        return !this.isBlankKey(op.apiKey)
          ? `已保存「${this.providerName(op.providerId)}」的密钥。`
          : `「${this.providerName(op.providerId)}」的密钥保持不变（空值不会删除密钥）。`
      case 'remove_key':
        return `已移除「${this.providerName(op.providerId)}」的密钥；要恢复请重新填写。`
      case 'remove_provider':
        return `已移除「${this.providerName(op.providerId)}」的绑定。`
    }
  }

  /** bot / 团队被删除后，把指向已不存在 bot 的模型覆盖清掉，避免残留。 */
  pruneOverrides(): void {
    const settings = this.readStored()
    const stale = Object.keys(settings.overrides).filter((botId) => !this.botById(botId))
    const staleThinking = Object.keys(settings.thinkingOverrides).filter(
      (botId) => !this.botById(botId)
    )
    if (stale.length === 0 && staleThinking.length === 0) return
    const overrides = { ...settings.overrides }
    for (const botId of stale) delete overrides[botId]
    const thinkingOverrides = { ...settings.thinkingOverrides }
    for (const botId of staleThinking) delete thinkingOverrides[botId]
    this.commit({
      ...settings,
      overrides,
      thinkingOverrides,
      updatedAt: new Date().toISOString()
    })
    console.log(`[raya:models] pruned ${stale.length} model / ${staleThinking.length} thinking override(s)`)
  }

  /** 批量执行模型设置操作；中途失败时如实列出哪些已生效、哪些没生效。 */
  async applyOperations(operations: ModelSettingsOperation[]): Promise<string> {
    if (!Array.isArray(operations) || operations.length === 0) {
      throw new Error('没有需要保存的供应商或模型变更。')
    }
    // 多动作没有事务：中途失败时前面的动作已经落盘。绝不能笼统说「数据没有变化」，
    // 必须如实列出哪些已生效、哪些没生效。
    const done: string[] = []
    let failure: string | null = null
    for (const op of operations) {
      try {
        done.push(await this.applyOperation(op))
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error)
        failure = `${this.describeOperationLabel(op)}：${detail}`
        break
      }
    }
    if (!failure) return done.join('\n')
    const doneText = done.length > 0 ? `\n已生效：\n${done.map((item) => `- ${item}`).join('\n')}` : '\n已生效：无'
    return `这次变更只完成了一部分。${doneText}\n未生效：\n- ${failure}\n请重新发起未生效的那部分。`
  }

  /** 指定 bot 应使用的模型；未保存过设置时返回 null，沿用本机 PI 默认。 */
  resolveRef(botId: string): ModelRef | null {
    const settings = this.readStored()
    if (!settings.defaultProviderId || !settings.defaultModelId) return null
    return (
      settings.overrides[botId] ?? {
        providerId: settings.defaultProviderId,
        modelId: settings.defaultModelId
      }
    )
  }

  /** 把引用解析为 PI 的 Model 对象；解析失败返回 null，调用方应回退到 PI 默认。 */
  resolveModel(ref: ModelRef): unknown | null {
    if (!this.runtime) return null
    return this.runtime.getModel(ref.providerId, ref.modelId) ?? null
  }

  /** 某个 bot 实际使用的思考级别；null 表示沿用本机 PI 默认。 */
  resolveThinkingLevel(botId: string): ModelThinkingLevel | null {
    const settings = this.readStored()
    return settings.thinkingOverrides[botId] ?? settings.thinkingLevel ?? null
  }

  /**
   * 系统命令的只读概览：目录 + 绑定 / 密钥状态 + 默认与覆盖。
   * 只暴露布尔状态，永远不返回密钥明文。
   */
  getProviderOverview(): ProviderOverview {
    const view = this.getView()
    const catalog = this.getCatalog()
    const catalogById = new Map(catalog.providers.map((provider) => [provider.id, provider]))
    const boundById = new Map(view.boundProviders.map((provider) => [provider.providerId, provider]))

    const providers: ProviderOverviewItem[] = catalog.providers.map((provider) => {
      const bound = boundById.get(provider.id)
      return {
        id: provider.id,
        name: provider.name,
        bound: Boolean(bound),
        keyRequired: provider.keyRequired,
        keyConfigured: bound ? bound.keyConfigured : null,
        available: bound ? bound.available : null,
        preselected: bound ? bound.preselectedModels.map((model) => ({ ...model })) : [],
        modelCount: provider.models.length,
        credentialSource: this.credentialSourceFor(provider.id, provider.keyRequired)
      }
    })
    // 目录可能暂时读不到 / 不完整：已绑定的供应商仍然要出现。
    for (const bound of view.boundProviders) {
      if (catalogById.has(bound.providerId)) continue
      providers.push({
        id: bound.providerId,
        name: bound.name,
        bound: true,
        keyRequired: bound.keyRequired,
        keyConfigured: bound.keyConfigured,
        available: bound.available,
        preselected: bound.preselectedModels.map((model) => ({ ...model })),
        modelCount: bound.models.length,
        credentialSource: this.credentialSourceFor(bound.providerId, bound.keyRequired)
      })
    }
    providers.sort((a, b) => {
      if (a.bound !== b.bound) return a.bound ? -1 : 1
      return a.name.localeCompare(b.name, 'zh-CN')
    })

    const defaultProvider = catalogById.get(view.defaultProviderId)
    const defaultModel = defaultProvider?.models.find(
      (model) => model.id === view.defaultModelId
    )
    const defaultView: ProviderDefaultView | null = view.customized
      ? {
          providerId: view.defaultProviderId,
          modelId: view.defaultModelId,
          providerName: defaultProvider?.name ?? view.defaultProviderId,
          modelName: defaultModel?.name ?? view.defaultModelId,
          available: view.defaultAvailable
        }
      : null

    const overrides: ProviderOverrideView[] = Object.entries(view.overrides).map(
      ([botId, ref]) => {
        const bot = this.botById(botId)
        const provider = catalogById.get(ref.providerId)
        const model = provider?.models.find((item) => item.id === ref.modelId)
        const team = bot?.organizationId ? this.repo.getOrganization(bot.organizationId) : null
        return {
          botId,
          botName: bot?.name ?? botId,
          teamName: team?.name ?? null,
          providerId: ref.providerId,
          modelId: ref.modelId,
          providerName: provider?.name ?? ref.providerId,
          modelName: model?.name ?? ref.modelId
        }
      }
    )
    overrides.sort((a, b) => a.botName.localeCompare(b.botName, 'zh-CN'))

    return {
      customized: view.customized,
      default: defaultView,
      overrides,
      providers,
      source: catalog.source,
      error: catalog.error
    }
  }

  /* ------------------------- 供应商 / 模型命令 ------------------------- */

  /** 按 id 或唯一名称解析供应商；目录暂时缺失但已绑定时仍允许只读查询。 */
  resolveProvider(ref: string): ModelCatalogProvider {
    const text = (ref ?? '').trim()
    if (!text) {
      throw new ModelSettingsCommandError('usage', '请提供供应商标识或名称。', '例如调用 raya_provider_show，provider 传 "deepseek"。')
    }
    const catalog = this.getCatalog().providers
    const byId = catalog.find((provider) => provider.id === text)
    if (byId) return byId

    const exact = catalog.filter((provider) => provider.name === text)
    const insensitive = catalog.filter(
      (provider) => provider.name.toLocaleLowerCase() === text.toLocaleLowerCase()
    )
    const matches = exact.length > 0 ? exact : insensitive
    if (matches.length === 1) return matches[0]
    if (matches.length > 1) {
      throw new ModelSettingsCommandError(
        'ambiguous',
        `供应商名称「${text}」不唯一。`,
        `请改用 id 指定：${matches.map((provider) => `${provider.name}（${provider.id}）`).join('、')}。`,
        { candidates: matches.map((provider) => ({ id: provider.id, name: provider.name })) }
      )
    }

    const bound = this.getView().boundProviders.find(
      (provider) => provider.providerId === text || provider.name === text
    )
    if (bound) {
      return {
        id: bound.providerId,
        name: bound.name,
        keyRequired: bound.keyRequired,
        configured: bound.keyConfigured,
        models: bound.models.map((model) => ({ ...model }))
      }
    }

    const ids = catalog.slice(0, 8).map((provider) => `${provider.id}（${provider.name}）`)
    throw new ModelSettingsCommandError(
      'not_found',
      `找不到供应商「${text}」。`,
      ids.length > 0 ? `可用供应商：${ids.join('、')}。用 raya_provider_list 查看全部。` : '用 raya_provider_list 查看可用供应商。'
    )
  }

  /** 按 id 或唯一名称解析模型；模型 id 优先，名称重名时要求改用 id。 */
  resolveModelRef(providerId: string, ref: string): ModelCatalogModel {
    const provider = this.providerById(providerId)
    if (!provider) {
      throw new ModelSettingsCommandError(
        'not_found',
        `找不到供应商「${providerId}」。`,
        '用 raya_provider_list 查看可用供应商。'
      )
    }
    const text = (ref ?? '').trim()
    if (!text) {
      throw new ModelSettingsCommandError(
        'usage',
        '请提供模型 id 或名称。',
        `先用 raya_provider_models 查看可用模型。`
      )
    }
    const byId = provider.models.find((model) => model.id === text)
    if (byId) return byId
    const exact = provider.models.filter((model) => model.name === text)
    const insensitive = provider.models.filter(
      (model) => model.name.toLocaleLowerCase() === text.toLocaleLowerCase()
    )
    const matches = exact.length > 0 ? exact : insensitive
    if (matches.length === 1) return matches[0]
    if (matches.length > 1) {
      throw new ModelSettingsCommandError(
        'ambiguous',
        `模型名称「${text}」在「${provider.name}」下不唯一。`,
        `请改用模型 id：${matches.map((model) => `${model.name}（${model.id}）`).join('、')}。`,
        { candidates: matches.map((model) => ({ id: model.id, name: model.name })) }
      )
    }
    const ids = provider.models.slice(0, 8).map((model) => `${model.id}（${model.name}）`)
    throw new ModelSettingsCommandError(
      'not_found',
      `「${provider.name}」下找不到模型「${text}」。`,
      ids.length > 0 ? `可用模型：${ids.join('、')}。用 raya_provider_models 查看全部。` : '用 raya_provider_models 查看可用模型。'
    )
  }

  /** 按 bot id、唯一名称或「团队/名称」解析 bot；不提供全量成员清单。 */
  resolveBot(ref: string): { bot: BotRecord; label: BotLabelView } {
    const text = (ref ?? '').trim()
    if (!text) {
      throw new ModelSettingsCommandError('usage', '请提供 bot 名称或 id。', '例如调用 raya_model_override_set，bot 传 "研发一组/小明"。')
    }
    const all = this.allBotEntries()
    const byId = all.find((entry) => entry.bot.id === text)
    if (byId) return { bot: byId.bot, label: this.botLabelFor(byId.bot) }

    const qualified = text.includes('/')
      ? text.split('/').map((part) => part.trim()).filter(Boolean)
      : []
    if (qualified.length === 2) {
      const [teamName, botName] = qualified
      const matches = all.filter(
        (entry) => entry.teamName === teamName && entry.bot.name === botName
      )
      if (matches.length === 1) {
        return { bot: matches[0].bot, label: this.botLabelFor(matches[0].bot) }
      }
      if (matches.length > 1) throw this.ambiguousBotError(text, matches)
    }

    const exact = all.filter((entry) => entry.bot.name === text)
    if (exact.length === 1) return { bot: exact[0].bot, label: this.botLabelFor(exact[0].bot) }
    if (exact.length > 1) throw this.ambiguousBotError(text, exact)

    const insensitive = all.filter(
      (entry) => entry.bot.name.toLocaleLowerCase() === text.toLocaleLowerCase()
    )
    if (insensitive.length === 1) {
      return { bot: insensitive[0].bot, label: this.botLabelFor(insensitive[0].bot) }
    }
    if (insensitive.length > 1) throw this.ambiguousBotError(text, insensitive)

    throw new ModelSettingsCommandError(
      'not_found',
      `找不到 bot「${text}」。`,
      '用准确的 bot 名称、bot id 或「团队/名称」指定；重名时必须带团队。',
      { candidates: all.map((entry) => this.botLabelFor(entry.bot)) }
    )
  }

  getProviderStatus(providerId: string): ProviderStatusView {
    const catalog = this.providerById(providerId)
    const bound = this.getView().boundProviders.find(
      (item) => item.providerId === providerId
    )
    const keyRequired = catalog?.keyRequired ?? bound?.keyRequired ?? false
    return {
      id: providerId,
      name: catalog?.name ?? bound?.name ?? providerId,
      bound: Boolean(bound),
      keyRequired,
      keyConfigured: this.hasRayaKey(providerId),
      credentialSource: this.credentialSourceFor(providerId, keyRequired),
      available: this.isProviderAvailable(providerId)
    }
  }

  getProviderDetail(ref: string): ProviderDetailView {
    const provider = this.resolveProvider(ref)
    const view = this.getView()
    const bound = view.boundProviders.find((item) => item.providerId === provider.id)
    const usages = this.providerUsages(provider.id, view)
    return {
      provider: this.getProviderStatus(provider.id),
      preselected: (bound?.preselectedModels ?? []).map((model) => ({ ...model })),
      modelCount: provider.models.length || bound?.models.length || 0,
      usages
    }
  }

  getProviderModels(
    ref: string,
    options: { query?: string; limit?: number; offset?: number } = {}
  ): ProviderModelList {
    const provider = this.resolveProvider(ref)
    const catalogProvider = this.providerById(provider.id)
    if (!catalogProvider) {
      throw new ModelSettingsCommandError(
        'not_found',
        `本机目录里暂时没有「${provider.name}」的模型。`,
        '先调用 raya_provider_list 查看目录状态。'
      )
    }
    const view = this.getView()
    const bound = view.boundProviders.find((item) => item.providerId === provider.id)
    const selected = new Set(bound?.preselected ?? [])
    const defaultId = view.defaultProviderId === provider.id ? view.defaultModelId : null
    const overrides = Object.entries(view.overrides).filter(
      ([, item]) => item.providerId === provider.id
    )
    const query = (options.query ?? '').trim().toLocaleLowerCase()
    const filtered = catalogProvider.models.filter((model) => {
      if (!query) return true
      return (
        model.id.toLocaleLowerCase().includes(query) ||
        model.name.toLocaleLowerCase().includes(query)
      )
    })
    const total = filtered.length
    const limit = Math.min(200, Math.max(1, Math.floor(options.limit ?? 50)))
    const offset = Math.max(0, Math.floor(options.offset ?? 0))
    const models: ProviderModelItem[] = filtered.slice(offset, offset + limit).map((model) => ({
      id: model.id,
      name: model.name,
      reasoning: model.reasoning === true,
      contextWindow: typeof model.contextWindow === 'number' ? model.contextWindow : null,
      maxTokens: typeof model.maxTokens === 'number' ? model.maxTokens : null,
      input: Array.isArray(model.input) ? [...model.input] : [],
      preselected: selected.has(model.id),
      isDefault: defaultId === model.id,
      usedByBots: overrides.filter(([, item]) => item.modelId === model.id).length
    }))
    return {
      provider: { id: provider.id, name: provider.name, bound: Boolean(bound) },
      models,
      total,
      limit,
      offset,
      truncated: offset + models.length < total
    }
  }

  getDefaultRef(): ModelRefLabel | null {
    const view = this.getView()
    if (!view.customized) return null
    return this.modelRefLabel(view.defaultProviderId, view.defaultModelId)
  }

  getBotOverride(botId: string): ModelRefLabel | null {
    const ref = this.getView().overrides[botId]
    return ref ? this.modelRefLabel(ref.providerId, ref.modelId) : null
  }

  getProviderReferences(providerId: string): ProviderReferenceView[] {
    const view = this.getView()
    const references: ProviderReferenceView[] = []
    if (view.defaultProviderId === providerId && view.defaultModelId) {
      references.push({
        kind: 'default',
        botId: null,
        botName: null,
        teamName: null,
        modelId: view.defaultModelId,
        modelName: this.modelName(providerId, view.defaultModelId)
      })
    }
    for (const [botId, ref] of Object.entries(view.overrides)) {
      if (ref.providerId !== providerId) continue
      const bot = this.botById(botId)
      const label = bot
        ? this.botLabelFor(bot)
        : { id: botId, name: botId, teamName: null }
      references.push({
        kind: 'override',
        botId,
        botName: label.name,
        teamName: label.teamName,
        modelId: ref.modelId,
        modelName: this.modelName(providerId, ref.modelId)
      })
    }
    references.sort((left, right) => {
      if (left.kind !== right.kind) return left.kind === 'default' ? -1 : 1
      return (left.botName ?? '').localeCompare(right.botName ?? '', 'zh-CN')
    })
    return references
  }

  getModelReferences(providerId: string, modelId: string): ProviderReferenceView[] {
    return this.getProviderReferences(providerId).filter(
      (reference) => reference.modelId === modelId
    )
  }

  /** 移除密钥前的严格检查：被默认 / 覆盖引用时返回拦截说明。 */
  checkKeyRemoval(providerId: string): ModelBlockInfo | null {
    const provider = this.providerById(providerId)
    const bound = this.getView().boundProviders.find(
      (item) => item.providerId === providerId
    )
    const name = provider?.name ?? bound?.name ?? providerId
    if (!this.hasRayaKey(providerId)) {
      throw new ModelSettingsCommandError(
        'not_found',
        `「${name}」没有由 Raya 保存的密钥，不需要移除。`,
        '如果它使用的是本机 PI 登录的凭据，请在终端用 pi 注销；Raya 不会删除本机 PI 凭据。'
      )
    }
    const references = this.getProviderReferences(providerId)
    if (references.length === 0) return null
    const detail = references
      .map((reference) => {
        if (reference.kind === 'default') {
          return `全局默认模型正在使用「${reference.modelName}」`
        }
        const team = reference.teamName ? `「${reference.teamName}」的` : ''
        return `${team}${reference.botName ?? reference.botId} 覆盖为「${reference.modelName}」`
      })
      .join('；')
    return {
      title: `现在不能移除「${name}」的密钥`,
      text: `${detail}。请先把默认模型或相关 bot 的覆盖改掉，再移除密钥。`,
      hint: '先调用 raya_model_default_set 或 raya_model_override_clear 改掉引用，再重试。',
      details: { references }
    }
  }

  /** 绑定供应商并设置预选模型；需要密钥时先通过回调让用户填写。 */
  async bindProvider(
    ref: string,
    models: string[] | 'all',
    keys: ModelKeyRequestPort
  ): Promise<ProviderBindResult> {
    const provider = this.resolveProvider(ref)
    if (!this.providerById(provider.id)) {
      throw new ModelSettingsCommandError(
        'not_found',
        `本机目录里暂时没有「${provider.name}」，无法绑定。`,
        '先调用 raya_provider_list 查看目录状态。'
      )
    }
    const preselected = this.resolveModelIds(provider, models)
    const view = this.getView()
    const bound = view.boundProviders.find((item) => item.providerId === provider.id)
    if (bound) {
      if (this.sameIds(bound.preselected, preselected)) {
        return {
          ok: true,
          changed: false,
          alreadyBound: true,
          provider: this.getProviderStatus(provider.id),
          preselected: this.modelSummaries(provider, preselected),
          default: this.refChange(this.getDefaultRef(), this.getDefaultRef())
        }
      }
      throw new ModelSettingsCommandError(
        'conflict',
        `「${provider.name}」已在绑定列表中，但预选模型不同。`,
        `用 raya_provider_select 整表替换预选模型。`,
        { current: [...bound.preselected], requested: preselected }
      )
    }
    this.validateOperation({
      kind: 'bind_provider',
      providerId: provider.id,
      preselected,
      apiKey: null
    })
    const before = this.getDefaultRef()
    if (provider.keyRequired && !this.isProviderAvailable(provider.id)) {
      await keys.request({
        providerId: provider.id,
        providerName: provider.name,
        purpose: `绑定 ${provider.name} 并预选 ${preselected.length} 个模型`,
        replacing: this.hasRayaKey(provider.id),
        applyKey: async (value) => {
          await this.applyOperation({
            kind: 'bind_provider',
            providerId: provider.id,
            preselected,
            apiKey: value
          })
        }
      })
    } else {
      await this.applyOperation({
        kind: 'bind_provider',
        providerId: provider.id,
        preselected
      })
    }
    const after = this.getDefaultRef()
    return {
      ok: true,
      changed: true,
      alreadyBound: false,
      provider: this.getProviderStatus(provider.id),
      preselected: this.modelSummaries(provider, preselected),
      default: this.refChange(before, after)
    }
  }

  /** 整表替换某个已绑定供应商的预选模型；被引用的模型不能取消。 */
  async selectProviderModels(
    ref: string,
    models: string[] | 'all'
  ): Promise<ProviderSelectResult> {
    const provider = this.resolveProvider(ref)
    const preselected = this.resolveModelIds(provider, models)
    const view = this.getView()
    const bound = view.boundProviders.find((item) => item.providerId === provider.id)
    if (!bound) {
      throw new ModelSettingsCommandError(
        'not_found',
        `「${provider.name}」尚未绑定。`,
        `先调用 raya_provider_bind 绑定。`
      )
    }
    if (this.sameIds(bound.preselected, preselected)) {
      return {
        ok: true,
        changed: false,
        provider: this.getProviderStatus(provider.id),
        preselected: this.modelSummaries(provider, preselected)
      }
    }
    this.validateOperation({
      kind: 'set_preselected',
      providerId: provider.id,
      preselected
    })
    await this.applyOperation({
      kind: 'set_preselected',
      providerId: provider.id,
      preselected
    })
    return {
      ok: true,
      changed: true,
      provider: this.getProviderStatus(provider.id),
      preselected: this.modelSummaries(provider, preselected)
    }
  }

  /** 解除绑定；被默认 / 覆盖引用时抛 ModelSettingsBlockedError。 */
  async unbindProvider(
    ref: string,
    options: { dryRun?: boolean } = {}
  ): Promise<ProviderUnbindResult | ProviderCommandPreview> {
    const provider = this.resolveProvider(ref)
    const view = this.getView()
    const bound = view.boundProviders.find((item) => item.providerId === provider.id)
    const status = this.getProviderStatus(provider.id)
    if (!bound) {
      if (options.dryRun) {
        return {
          ok: true,
          dryRun: true,
          changed: false,
          blocked: false,
          references: [],
          wouldRemove: { binding: false, key: false, preselected: [] }
        }
      }
      return {
        ok: true,
        changed: false,
        alreadyUnbound: true,
        provider: status,
        removedPreselected: [],
        keyRemoved: false
      }
    }
    const info = this.checkRemove(provider.id)
    const references = this.getProviderReferences(provider.id)
    const keyRemoved = this.hasRayaKey(provider.id)
    if (options.dryRun) {
      return {
        ok: true,
        dryRun: true,
        changed: false,
        blocked: Boolean(info),
        references,
        wouldRemove: {
          binding: true,
          key: keyRemoved,
          preselected: bound.preselectedModels.map((model) => ({ ...model }))
        },
        hint: info?.hint,
        blockText: info?.text
      }
    }
    if (info) throw new ModelSettingsBlockedError(info)
    await this.applyOperation({ kind: 'remove_provider', providerId: provider.id })
    return {
      ok: true,
      changed: true,
      alreadyUnbound: false,
      provider: this.getProviderStatus(provider.id),
      removedPreselected: bound.preselectedModels.map((model) => ({ ...model })),
      keyRemoved
    }
  }

  /** 填写 / 替换 Raya 保存的供应商密钥；值只通过回调短暂经过内存。 */
  async setProviderKey(ref: string, keys: ModelKeyRequestPort): Promise<ProviderKeyResult> {
    const provider = this.resolveProvider(ref)
    const view = this.getView()
    if (!view.boundProviders.some((item) => item.providerId === provider.id)) {
      throw new ModelSettingsCommandError(
        'not_found',
        `「${provider.name}」尚未绑定。`,
        `先调用 raya_provider_bind 绑定，再填写密钥。`
      )
    }
    this.validateOperation({ kind: 'save_key', providerId: provider.id, apiKey: null })
    const replacing = this.hasRayaKey(provider.id)
    await keys.request({
      providerId: provider.id,
      providerName: provider.name,
      purpose: replacing ? `替换 ${provider.name} 的密钥` : `填写 ${provider.name} 的密钥`,
      replacing,
      applyKey: async (value) => {
        await this.applyOperation({
          kind: 'save_key',
          providerId: provider.id,
          apiKey: value
        })
      }
    })
    return {
      ok: true,
      changed: true,
      provider: this.getProviderStatus(provider.id)
    }
  }

  /** 移除 Raya 保存的密钥；被默认 / 覆盖引用时抛 ModelSettingsBlockedError。 */
  async removeProviderKey(
    ref: string,
    options: { dryRun?: boolean } = {}
  ): Promise<ProviderKeyResult | ProviderCommandPreview> {
    const provider = this.resolveProvider(ref)
    const view = this.getView()
    if (!view.boundProviders.some((item) => item.providerId === provider.id)) {
      throw new ModelSettingsCommandError(
        'not_found',
        `「${provider.name}」尚未绑定。`,
        '未绑定的供应商没有由 Raya 保存的密钥需要移除。'
      )
    }
    const info = this.checkKeyRemoval(provider.id)
    const references = this.getProviderReferences(provider.id)
    if (options.dryRun) {
      return {
        ok: true,
        dryRun: true,
        changed: false,
        blocked: Boolean(info),
        references,
        wouldRemove: { key: true },
        hint: info?.hint,
        blockText: info?.text
      }
    }
    if (info) throw new ModelSettingsBlockedError(info)
    await this.applyOperation({ kind: 'remove_key', providerId: provider.id })
    return {
      ok: true,
      changed: true,
      provider: this.getProviderStatus(provider.id)
    }
  }

  async setDefaultModel(
    providerRef: string,
    modelRef: string
  ): Promise<ProviderDefaultResult> {
    const provider = this.resolveProvider(providerRef)
    const model = this.resolveModelRef(provider.id, modelRef)
    this.getView()
    this.validateOperation({
      kind: 'set_default',
      providerId: provider.id,
      modelId: model.id
    })
    const before = this.getDefaultRef()
    if (before && before.providerId === provider.id && before.modelId === model.id) {
      return { ok: true, changed: false, default: this.refChange(before, before) }
    }
    await this.applyOperation({
      kind: 'set_default',
      providerId: provider.id,
      modelId: model.id
    })
    return {
      ok: true,
      changed: true,
      default: this.refChange(before, this.getDefaultRef())
    }
  }

  async setBotOverride(
    botRef: string,
    providerRef: string,
    modelRef: string
  ): Promise<ProviderOverrideResult> {
    const { bot, label } = this.resolveBot(botRef)
    const provider = this.resolveProvider(providerRef)
    const model = this.resolveModelRef(provider.id, modelRef)
    this.getView()
    this.validateOperation({
      kind: 'set_override',
      botId: bot.id,
      ref: { providerId: provider.id, modelId: model.id }
    })
    const before = this.getBotOverride(bot.id)
    if (
      before &&
      before.providerId === provider.id &&
      before.modelId === model.id
    ) {
      return {
        ok: true,
        changed: false,
        bot: label,
        override: this.refChange(before, before)
      }
    }
    await this.applyOperation({
      kind: 'set_override',
      botId: bot.id,
      ref: { providerId: provider.id, modelId: model.id }
    })
    return {
      ok: true,
      changed: true,
      bot: label,
      override: this.refChange(before, this.getBotOverride(bot.id))
    }
  }

  async clearBotOverride(
    botRef: string,
    options: { dryRun?: boolean } = {}
  ): Promise<ProviderOverrideResult | ProviderCommandPreview> {
    const { bot, label } = this.resolveBot(botRef)
    const before = this.getBotOverride(bot.id)
    if (!before) {
      if (options.dryRun) {
        return {
          ok: true,
          dryRun: true,
          changed: false,
          blocked: false,
          references: [],
          wouldRemove: { override: null }
        }
      }
      return {
        ok: true,
        changed: false,
        bot: label,
        override: this.refChange(null, null)
      }
    }
    if (options.dryRun) {
      return {
        ok: true,
        dryRun: true,
        changed: false,
        blocked: false,
        references: [],
        wouldRemove: { override: before }
      }
    }
    await this.applyOperation({ kind: 'set_override', botId: bot.id, ref: null })
    return {
      ok: true,
      changed: true,
      bot: label,
      override: this.refChange(before, null)
    }
  }

  /* ---------------------------- 内部辅助 ---------------------------- */

  private credentialSourceFor(
    providerId: string,
    keyRequired: boolean
  ): ProviderCredentialSource {
    if (!keyRequired) return 'not_required'
    if (this.hasRayaKey(providerId)) return 'raya'
    if (this.piAuth instanceof PiSnapshotCredentialStore && this.piAuth.hasCredential(providerId)) {
      return 'pi'
    }
    return 'none'
  }

  private allBotEntries(): Array<{ bot: BotRecord; teamName: string | null }> {
    const base = this.repo.getSnapshotBase()
    const entries: Array<{ bot: BotRecord; teamName: string | null }> = []
    const seen = new Set<string>()
    for (const organization of this.repo.listOrganizations()) {
      for (const bot of organization.bots) {
        if (seen.has(bot.id)) continue
        seen.add(bot.id)
        entries.push({ bot, teamName: organization.name })
      }
    }
    if (!seen.has(base.mainBot.id)) {
      entries.push({ bot: base.mainBot, teamName: '系统' })
      seen.add(base.mainBot.id)
    }
    for (const bot of base.unassignedBots) {
      if (seen.has(bot.id)) continue
      entries.push({ bot, teamName: '未分配' })
    }
    return entries
  }

  private botLabelFor(bot: BotRecord): BotLabelView {
    return {
      id: bot.id,
      name: bot.name,
      teamName: bot.isMain
        ? '系统'
        : bot.organizationId
          ? this.repo.getOrganization(bot.organizationId)?.name ?? '未知团队'
          : '未分配'
    }
  }

  private ambiguousBotError(
    ref: string,
    matches: Array<{ bot: BotRecord; teamName: string | null }>
  ): ModelSettingsCommandError {
    const candidates = matches.map((entry) => this.botLabelFor(entry.bot))
    return new ModelSettingsCommandError(
      'ambiguous',
      `bot 名称「${ref}」匹配到 ${matches.length} 个对象。`,
      `请用「团队/名称」或 bot id 指定：${candidates
        .map((item) => `${item.teamName ?? ''}/${item.name}（${item.id}）`)
        .join('、')}。`,
      { candidates }
    )
  }

  private modelRefLabel(providerId: string, modelId: string): ModelRefLabel {
    const provider = this.providerById(providerId)
    return {
      providerId,
      modelId,
      providerName: provider?.name ?? providerId,
      modelName: this.modelName(providerId, modelId)
    }
  }

  private providerUsages(providerId: string, view: ModelSettingsView): ProviderUsageView {
    const defaultModelId =
      view.defaultProviderId === providerId ? view.defaultModelId : null
    const overrides = Object.entries(view.overrides)
      .filter(([, ref]) => ref.providerId === providerId)
      .map(([botId, ref]) => {
        const bot = this.botById(botId)
        const label = bot
          ? this.botLabelFor(bot)
          : { id: botId, name: botId, teamName: null }
        return {
          botId,
          botName: label.name,
          teamName: label.teamName,
          modelId: ref.modelId,
          modelName: this.modelName(providerId, ref.modelId)
        }
      })
      .sort((left, right) => left.botName.localeCompare(right.botName, 'zh-CN'))
    return {
      defaultModelId,
      defaultModelName: defaultModelId
        ? this.modelName(providerId, defaultModelId)
        : null,
      overrides
    }
  }

  private resolveModelIds(
    provider: ModelCatalogProvider,
    models: string[] | 'all'
  ): string[] {
    if (models === 'all') {
      if (provider.models.length === 0) {
        throw new ModelSettingsCommandError(
          'not_found',
          `「${provider.name}」在本机目录里没有模型。`,
          '先调用 raya_provider_list 查看目录状态。'
        )
      }
      return provider.models.map((model) => model.id)
    }
    if (!Array.isArray(models) || models.length === 0) {
      throw new ModelSettingsCommandError(
        'usage',
        '请用 models 指定至少一个模型，或用 allModels 选择全部。',
        `先用 raya_provider_models 查看模型 id（provider 传 "${provider.id}"）。`
      )
    }
    const ids = models.map((ref) => this.resolveModelRef(provider.id, ref).id)
    if (new Set(ids).size !== ids.length) {
      throw new ModelSettingsCommandError('usage', '预选模型有重复项。', '每个模型只写一次。')
    }
    return ids
  }

  private modelSummaries(
    provider: ModelCatalogProvider,
    ids: string[]
  ): Array<{ id: string; name: string }> {
    return ids.map((id) => ({
      id,
      name: provider.models.find((model) => model.id === id)?.name ?? id
    }))
  }

  private sameIds(left: string[], right: string[]): boolean {
    if (left.length !== right.length) return false
    const set = new Set(left)
    return right.every((id) => set.has(id))
  }

  private refChange(
    before: ModelRefLabel | null,
    after: ModelRefLabel | null
  ): { before: ModelRefLabel | null; after: ModelRefLabel | null; changed: boolean } {
    const changed =
      (before?.providerId ?? '') !== (after?.providerId ?? '') ||
      (before?.modelId ?? '') !== (after?.modelId ?? '')
    return { before, after, changed }
  }
}
