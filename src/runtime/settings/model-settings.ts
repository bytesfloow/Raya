/**
 * 供应商 / 模型设置服务。
 *
 * - 提供商 / 模型目录：只从本机 PI SDK 的 ModelRuntime 只读探查，不在 Raya 里另造体系；
 * - 非密钥设置：复用 SQLite app_state 保存（与团队数据同一份持久化）；
 * - 密钥：单独写入工作目录下的 raya-model-keys.json，用 Electron safeStorage 加密，
 *   明文只短暂存在于内存，绝不进入提案 payload、聊天、通知或日志；
 * - 界面与 Main bot 共用 validateOperation / previewOperation / applyOperation：
 *   UI 校验后立即生效，Main bot 先出确认卡片，确认后走同一个 applyOperation。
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
import type {
  BotRecord,
  OrganizationView,
  ProposalChange
} from '../../shared/organization'
import type {
  BoundProvider,
  BoundProviderView,
  ModelBlockInfo,
  ModelCandidate,
  ModelCatalogProvider,
  ModelCatalogView,
  ModelRef,
  ModelSettingsInput,
  ModelSettingsOperation,
  ModelSettingsView
} from '../../shared/model-settings'

export const MODEL_SETTINGS_STATE_KEY = 'raya.model_settings.v1'
const KEY_FILE_VERSION = 1

interface StoredData {
  defaultProviderId: string
  defaultModelId: string
  overrides: Record<string, ModelRef>
  updatedAt: string | null
  /** 已绑定供应商 + 预选模型；非密钥，存 SQLite。 */
  boundProviders: BoundProvider[]
}

interface KeyFile {
  version: number
  keys: Record<string, string>
}

export interface ModelSettingsPreview {
  title: string
  summary: string
  changes: ProposalChange[]
  warnings: string[]
}

/** 预选 / 移除被引用时的拦截：调用方只展示说明，不给会失败的确认按钮。 */
export class ModelSettingsBlockedError extends Error {
  constructor(readonly info: ModelBlockInfo) {
    super(info.text)
    this.name = 'ModelSettingsBlockedError'
  }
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

function emptyStored(): StoredData {
  return {
    defaultProviderId: '',
    defaultModelId: '',
    overrides: {},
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
        models: models.map((model) => ({ id: model.id, name: model.name || model.id }))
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

  private assertModel(providerId: string, modelId: string): void {
    const provider = this.providerById(providerId)
    if (!provider) throw new Error(`本机 PI 不支持提供商「${providerId}」。`)
    if (!provider.models.some((model) => model.id === modelId)) {
      throw new Error(`本机 PI 的「${provider.name}」不支持模型「${modelId}」。`)
    }
  }

  private botTeamName(bot: BotRecord): string {
    if (!bot.organizationId) return '系统'
    return this.repo.getOrganization(bot.organizationId)?.name ?? bot.organizationId
  }

  /** 返回引用了某一预选模型的所有位置；默认与 bot 覆盖共用这一套规则。 */
  private modelUsages(providerId: string, modelId: string): Array<{ bot?: BotRecord }> {
    const uses: Array<{ bot?: BotRecord }> = []
    if (
      this.cachedSettings.defaultProviderId === providerId &&
      this.cachedSettings.defaultModelId === modelId
    ) {
      uses.push({})
    }
    for (const [botId, ref] of Object.entries(this.cachedSettings.overrides)) {
      if (ref.providerId === providerId && ref.modelId === modelId) {
        const bot = this.botById(botId)
        if (bot) uses.push({ bot })
      }
    }
    return uses
  }

  /** 取消预选前调用；被引用时返回只有说明文字的拦截信息。 */
  checkUncheck(providerId: string, modelId: string): ModelBlockInfo | null {
    const bound = this.cachedSettings.boundProviders.find((item) => item.providerId === providerId)
    if (!bound || !bound.preselected.includes(modelId)) return null
    const uses = this.modelUsages(providerId, modelId)
    if (!uses.length) return null
    const isDefault = uses.some((use) => !use.bot)
    const bots = uses.map((use) => use.bot).filter((bot): bot is BotRecord => Boolean(bot))
    const model = this.modelName(providerId, modelId)
    const parts: string[] = []
    if (isDefault) parts.push('它是当前的应用默认模型')
    for (const bot of bots) {
      const team = bot.isMain ? '' : `「${this.botTeamName(bot)}」的`
      parts.push(`${team}${bot.name}${bot.isMain ? ' ' : ''}正在用它作为覆盖`)
    }
    const tail = isDefault
      ? '请先在「模型」里改用其他预选模型，再取消这一项。'
      : '请先在「模型」里改掉，再取消这一项。'
    return { title: `现在不能取消「${model}」`, text: `${parts.join('，')}。${tail}` }
  }

  /** 移除供应商前调用；任一预选被引用就拦截。 */
  checkRemove(providerId: string): ModelBlockInfo | null {
    const bound = this.cachedSettings.boundProviders.find((item) => item.providerId === providerId)
    if (!bound) return null
    const parts: string[] = []
    let isDefault = false
    for (const modelId of bound.preselected) {
      const label = `${this.providerName(providerId)} / ${this.modelName(providerId, modelId)}`
      if (
        this.cachedSettings.defaultProviderId === providerId &&
        this.cachedSettings.defaultModelId === modelId
      ) {
        parts.push(`应用默认模型正在使用它的预选模型「${this.modelName(providerId, modelId)}」`)
        isDefault = true
      }
      for (const [botId, ref] of Object.entries(this.cachedSettings.overrides)) {
        if (ref.providerId !== providerId || ref.modelId !== modelId) continue
        const bot = this.botById(botId)
        if (!bot) continue
        const team = bot.isMain ? '' : `「${this.botTeamName(bot)}」的`
        parts.push(`${team}${bot.name}${bot.isMain ? ' ' : ''}${isDefault ? '也' : ''}覆盖为「${label}」`)
      }
    }
    if (!parts.length) return null
    return {
      title: `现在不能移除「${this.providerName(providerId)}」`,
      text: `${parts.join('，')}。请先在「模型」里改掉这些设置，再来移除。`
    }
  }

  /** 校验失败直接抛错，提案服务不会生成卡片；被引用时抛 ModelSettingsBlockedError。 */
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

  private keyChangeLabel(key: string | null | undefined): string {
    return key && key.length > 0 ? '已配置' : '未配置'
  }

  previewOperation(op: ModelSettingsOperation): ModelSettingsPreview {
    this.validateOperation(op)
    const changes: ProposalChange[] = []
    switch (op.kind) {
      case 'bind_provider': {
        changes.push({ label: '绑定供应商', before: null, after: this.providerName(op.providerId) })
        changes.push({
          label: '预选模型',
          before: null,
          after: op.preselected.length
            ? op.preselected.map((id) => this.modelName(op.providerId, id)).join('、')
            : '尚未预选模型'
        })
        changes.push({
          label: `${this.providerName(op.providerId)} 密钥`,
          before: '未配置',
          after: this.keyChangeLabel(op.apiKey)
        })
        break
      }
      case 'set_preselected': {
        const before = this.cachedSettings.boundProviders
          .find((item) => item.providerId === op.providerId)!
          .preselected.map((id) => this.modelName(op.providerId, id))
          .join('、')
        changes.push({
          label: `${this.providerName(op.providerId)} 预选模型`,
          before: before || '尚未预选模型',
          after: op.preselected.length
            ? op.preselected.map((id) => this.modelName(op.providerId, id)).join('、')
            : '尚未预选模型'
        })
        break
      }
      case 'set_default': {
        const label = `${this.providerName(op.providerId)} / ${this.modelName(op.providerId, op.modelId)}`
        const before = this.cachedSettings.defaultProviderId
          ? `${this.providerName(this.cachedSettings.defaultProviderId)} / ${this.modelName(
              this.cachedSettings.defaultProviderId,
              this.cachedSettings.defaultModelId
            )}`
          : '本机 PI 默认'
        changes.push({ label: '应用默认模型', before, after: label })
        break
      }
      case 'set_override': {
        const bot = this.botById(op.botId)!
        const before = this.cachedSettings.overrides[op.botId]
          ? `${this.providerName(this.cachedSettings.overrides[op.botId].providerId)} / ${this.modelName(
              this.cachedSettings.overrides[op.botId].providerId,
              this.cachedSettings.overrides[op.botId].modelId
            )}`
          : '使用系统默认'
        const after = op.ref
          ? `${this.providerName(op.ref.providerId)} / ${this.modelName(op.ref.providerId, op.ref.modelId)}`
          : '使用系统默认'
        changes.push({ label: `${bot.name} 的模型`, before, after })
        break
      }
      case 'save_key': {
        // 空值 = 不修改，预览里也不描述成「未配置」。
        if (this.isBlankKey(op.apiKey)) break
        const before = this.keyCache[op.providerId] ? '已配置' : '未配置'
        const after = this.keyChangeLabel(op.apiKey)
        if (before !== after) {
          changes.push({ label: `${this.providerName(op.providerId)} 密钥`, before, after })
        }
        break
      }
      case 'remove_key': {
        changes.push({
          label: `${this.providerName(op.providerId)} 密钥`,
          before: '已配置',
          after: '移除（之后该供应商的模型不可作为默认）'
        })
        break
      }
      case 'remove_provider': {
        changes.push({
          label: '供应商绑定',
          before: this.providerName(op.providerId),
          after: '已解除绑定（含预选模型与密钥）'
        })
        break
      }
    }
    return {
      title: '保存供应商与模型设置',
      summary: '确认后生效。密钥只会加密保存，不会出现在这条确认里。',
      changes,
      warnings: [
        '预选、默认模型和覆盖确认后立即生效；新会话使用新模型，已打开的会话会切换。',
        '取消不会改变任何供应商、模型或密钥。'
      ]
    }
  }

  previewOperations(operations: ModelSettingsOperation[]): ModelSettingsPreview {
    if (!Array.isArray(operations) || operations.length === 0) {
      throw new Error('没有需要确认的供应商或模型变更。')
    }
    const previews = operations.map((op) => this.previewOperation(op))
    return {
      title: '保存供应商与模型设置',
      summary: '确认后生效。密钥只会加密保存，不会出现在这条确认里。',
      changes: previews.flatMap((item) => item.changes),
      warnings: previews[0].warnings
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

  /** 兼容旧卡片；新交互一律走 applyOperation。 */
  validate(input: ModelSettingsInput): void {
    if (input.operations) {
      for (const op of input.operations) this.validateOperation(op)
      return
    }
    this.assertModel(input.defaultProviderId, input.defaultModelId)
    for (const [botId, ref] of Object.entries(input.overrides ?? {})) {
      const bot = this.botById(botId)
      if (!bot) throw new Error(`找不到 bot「${botId}」，无法设置模型覆盖。`)
      if (!ref) continue
      this.assertModel(ref.providerId, ref.modelId)
    }
    const catalog = this.getCatalog()
    for (const [providerId, key] of Object.entries(input.apiKeys ?? {})) {
      const provider = catalog.providers.find((item) => item.id === providerId)
      if (!provider) throw new Error(`本机 PI 不支持提供商「${providerId}」，无法填写密钥。`)
      if (!provider.keyRequired) {
        throw new Error(`「${provider.name}」不需要在此填写密钥。`)
      }
      if (key !== null && key !== undefined && key.length > 4096) {
        throw new Error(`「${provider.name}」的密钥过长。`)
      }
    }
  }

  /** 兼容旧卡片；新交互一律走 previewOperation(s)。 */
  preview(input: ModelSettingsInput): ModelSettingsPreview {
    if (input.operations) return this.previewOperations(input.operations)
    this.validate(input)
    const catalog = this.getCatalog()
    const current = this.getView()
    const providerName = (id: string): string =>
      catalog.providers.find((item) => item.id === id)?.name ?? id
    const modelName = (providerId: string, modelId: string): string =>
      catalog.providers
        .find((item) => item.id === providerId)
        ?.models.find((model) => model.id === modelId)?.name ?? modelId

    const changes: ProposalChange[] = []
    const nextDefault = `${providerName(input.defaultProviderId)} / ${modelName(
      input.defaultProviderId,
      input.defaultModelId
    )}`
    const previousDefault = current.customized
      ? `${providerName(current.defaultProviderId)} / ${modelName(
          current.defaultProviderId,
          current.defaultModelId
        )}`
      : '本机 PI 默认'
    changes.push({ label: '应用默认模型', before: previousDefault, after: nextDefault })

    for (const [botId, ref] of Object.entries(input.overrides ?? {})) {
      const bot = this.botById(botId)
      if (!bot) continue
      const before = current.overrides[botId]
      const beforeText = before
        ? `${providerName(before.providerId)} / ${modelName(before.providerId, before.modelId)}`
        : '使用系统默认'
      const afterText = ref
        ? `${providerName(ref.providerId)} / ${modelName(ref.providerId, ref.modelId)}`
        : '使用系统默认'
      changes.push({ label: `${bot.name} 的模型`, before: beforeText, after: afterText })
    }

    for (const [providerId, key] of Object.entries(input.apiKeys ?? {})) {
      // 空串与 null 都表示不改动；删除只能走显式 remove_key。
      if (key === null || key === undefined || key.length === 0) continue
      // 只写布尔状态，绝不把密钥字符串放进任何可见字段。
      const before = current.keyConfigured[providerId] ? '已配置' : '未配置'
      const after = '已配置'
      if (before !== after) {
        changes.push({ label: `${providerName(providerId)} 密钥`, before, after })
      }
    }

    return {
      title: '保存模型设置',
      summary: '将更新默认模型和按 bot 的覆盖。已填写的密钥只会保存，不会出现在这条确认里。',
      changes,
      warnings: [
        '确认后才会写入本地设置；取消不会改变任何模型或密钥。',
        '新会话使用这里的模型；已打开的会话会在确认后切换到新模型。'
      ]
    }
  }

  /** bot / 团队被删除后，把指向已不存在 bot 的模型覆盖清掉，避免残留。 */
  pruneOverrides(): void {
    const settings = this.readStored()
    const stale = Object.keys(settings.overrides).filter((botId) => !this.botById(botId))
    if (stale.length === 0) return
    const overrides = { ...settings.overrides }
    for (const botId of stale) delete overrides[botId]
    this.commit({ ...settings, overrides, updatedAt: new Date().toISOString() })
    console.log(`[raya:models] pruned ${stale.length} stale model override(s)`)
  }

  /** 兼容旧卡片；新交互一律走 applyOperation。 */
  async apply(input: ModelSettingsInput): Promise<string> {
    if (input.operations) {
      // 多动作没有事务：中途失败时前面的动作已经落盘。绝不能笼统说「数据没有变化」，
      // 必须如实列出哪些已生效、哪些没生效。
      const done: string[] = []
      let failure: string | null = null
      for (const op of input.operations) {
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
    this.validate(input)
    const keys = { ...this.keyCache }
    const plainKeys = { ...this.plainKeys }
    let keyChanges = 0
    if (input.apiKeys) {
      for (const [providerId, key] of Object.entries(input.apiKeys)) {
        // 空串 = 不修改：旧入口同样不得把空值当删除。
        if (key === null || key === undefined || key.length === 0) continue
        keys[providerId] = await this.crypto.encrypt(key)
        plainKeys[providerId] = key
        keyChanges += 1
      }
    }

    const overrides: Record<string, ModelRef> = { ...this.cachedSettings.overrides }
    for (const [botId, ref] of Object.entries(input.overrides ?? {})) {
      if (ref) overrides[botId] = { ...ref }
      else delete overrides[botId]
    }
    this.commit({
      ...this.cachedSettings,
      defaultProviderId: input.defaultProviderId,
      defaultModelId: input.defaultModelId,
      overrides,
      updatedAt: new Date().toISOString()
    })
    if (keyChanges > 0) {
      this.writeKeyFile(keys)
      this.keyCache = keys
      this.plainKeys = plainKeys
      this.catalogCache = null
    }
    const provider = this.getCatalog().providers.find((item) => item.id === input.defaultProviderId)
    const model = provider?.models.find((item) => item.id === input.defaultModelId)
    const keyNote = input.apiKeys ? `，更新了 ${keyChanges} 项密钥（仅加密保存）` : ''
    return `已保存模型设置：默认 ${provider?.name ?? input.defaultProviderId} / ${
      model?.name ?? input.defaultModelId
    }${keyNote}。`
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

  /** 供 Main bot 只读展示，永远不包含密钥。 */
  describeForBot(): Record<string, unknown> {
    const view = this.getView()
    const catalog = this.getCatalog()
    const allBots = [
      this.repo.getSnapshotBase().mainBot,
      ...this.repo.getSnapshotBase().organizations.flatMap((org: OrganizationView) => org.bots)
    ]
    return {
      default: view.customized
        ? { providerId: view.defaultProviderId, modelId: view.defaultModelId }
        : null,
      overrides: Object.fromEntries(
        Object.entries(view.overrides).map(([botId, ref]) => [
          botId,
          { ...ref, botName: allBots.find((bot) => bot.id === botId)?.name ?? botId }
        ])
      ),
      boundProviders: view.boundProviders.map((item) => ({
        providerId: item.providerId,
        name: item.name,
        keyConfigured: item.keyConfigured,
        preselected: item.preselected
      })),
      candidates: view.candidates.map((item) => ({
        label: item.label,
        keyConfigured: item.keyConfigured,
        available: item.available
      })),
      defaultAvailable: view.defaultAvailable,
      providers: catalog.providers.map((item) => ({
        id: item.id,
        name: item.name,
        keyRequired: item.keyRequired,
        configured: item.configured,
        models: item.models.map((model) => model.id)
      })),
      note: '密钥只显示已配置 / 未配置，不返回明文。预选模型是「模型」页候选的唯一来源。'
    }
  }
}
