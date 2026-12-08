/**
 * 保险库服务（主进程）。
 *
 * 关键约束：
 * - 整个保险库文档（元数据 + 授权 + 密钥值）用 Electron safeStorage 整包加密后落盘；
 * - 解密后的文档只在主进程内存中存在，界面拿到的 View 永远不含值；
 * - runtime 每次解析只拿本次命令引用到的值，主进程每次重新校验授权；
 * - 日志只记条目数量 / bot id，不记密钥值，也不回显密文。
 *
 * safeStorage 的同步 API 在 Electron 45 已标记弃用，这里统一走
 * isAsyncEncryptionAvailable / encryptStringAsync / decryptStringAsync。
 */
import { randomUUID } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync
} from 'node:fs'
import { dirname } from 'node:path'
import { safeStorage } from 'electron'
import {
  VAULT_NAME_PATTERN,
  type VaultAgentEntry,
  type VaultCreateInput,
  type VaultEntryView,
  type VaultGrant,
  type VaultRequestInspection,
  type VaultUpdateInput,
  type VaultView
} from '../shared/vault'

const FILE_VERSION = 1
const DOC_VERSION = 1
const MAX_NAME_LENGTH = 64
const MAX_DESCRIPTION_LENGTH = 500
const MAX_VALUE_BYTES = 16 * 1024
const MAX_GRANTS = 200
const MAX_RESOLVE_NAMES = 50
/** 最近使用时间不必每次解析都落盘，合并一小段时间再写。 */
const PERSIST_DEBOUNCE_MS = 1_500

interface StoredEntry {
  id: string
  name: string
  description: string
  value: string
  enabled: boolean
  grants: VaultGrant[]
  createdAt: string
  updatedAt: string
  valueUpdatedAt: string
  lastUsedAt: string | null
  lastUsedByBotId: string | null
}

interface VaultDocument {
  version: number
  entries: StoredEntry[]
  updatedAt: string | null
}

interface VaultFile {
  version: number
  /** safeStorage.encryptStringAsync(JSON.stringify(VaultDocument)) 的 base64。 */
  payload: string
}

/** 主进程网络 / IPC 层用到的调用者身份；organizationId 可空（系统管家）。 */
export interface VaultAgentIdentity {
  botId: string
  organizationId: string | null
}

export class VaultService {
  private entries: StoredEntry[] = []
  private updatedAt: string | null = null
  private loadError: string | null = null
  private persistTimer: NodeJS.Timeout | null = null
  private dirty = false
  /** 保证多次异步写盘按调用顺序落盘，避免旧快照覆盖新快照。 */
  private persistChain: Promise<void> = Promise.resolve()
  private persistVersion = 0
  private persistedVersion = 0

  private constructor(private readonly filePath: string) {}

  static async open(filePath: string): Promise<VaultService> {
    const service = new VaultService(filePath)
    await service.load()
    return service
  }

  /** 供启动日志 / 排障使用；不包含任何密钥。 */
  getPath(): string {
    return this.filePath
  }

  /** 设置页视图：条目元数据 + 授权 + 最近使用，绝不含值。 */
  listView(): VaultView {
    if (this.loadError) {
      return { entries: [], updatedAt: this.updatedAt, error: this.loadError }
    }
    const entries = this.entries
      .slice()
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .map((entry) => this.toView(entry))
    return { entries, updatedAt: this.updatedAt }
  }

  /** `vault_list` 工具视图：只返回被授权、启用且值可用的条目名。 */
  listForAgent(identity: VaultAgentIdentity): VaultAgentEntry[] {
    this.requireReadable()
    return this.entries
      .filter(
        (entry) =>
          entry.enabled &&
          entry.value.length > 0 &&
          entry.grants.some((grant) => this.grantAllows(grant, identity))
      )
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((entry) => ({
        name: entry.name,
        description: entry.description
      }))
  }

  /**
   * `vault_request` 出卡片前的只读检查：只返回元数据，不含值。
   * 不要求已有授权，否则 agent 无法为缺失条目发起请求。
   */
  inspectForAgent(identity: VaultAgentIdentity, rawName: string): VaultRequestInspection {
    this.requireReadable()
    const name = this.validateName(rawName)
    const entry = this.entries.find((item) => item.name === name)
    if (!entry) {
      return {
        exists: false,
        enabled: false,
        hasValue: false,
        description: '',
        grants: [],
        usable: false
      }
    }
    return {
      exists: true,
      enabled: entry.enabled,
      hasValue: entry.value.length > 0,
      description: entry.description,
      grants: entry.grants.map((grant) => ({ ...grant })),
      usable:
        entry.enabled &&
        entry.value.length > 0 &&
        entry.grants.some((grant) => this.grantAllows(grant, identity))
    }
  }

  /**
   * 用户在密钥卡片里提交后的唯一写入路径：
   * - 不存在则新建，并授权给发起 bot；
   * - 已存在则更新值、启用并补上发起 bot 的授权，保留原有授权；
   * - 已有条目本来可用时必须显式 rotate，避免 agent 误覆盖。
   */
  async applyAgentRequest(input: {
    identity: VaultAgentIdentity
    name: string
    description: string
    value: string
    rotate: boolean
  }): Promise<{ name: string; created: boolean }> {
    await this.requireWritable()
    const name = this.validateName(input.name)
    const description = this.validateDescription(input.description)
    const value = this.validateValue(input.value)
    const now = new Date().toISOString()
    const entry = this.entries.find((item) => item.name === name)

    if (!entry) {
      const previousUpdatedAt = this.updatedAt
      const created: StoredEntry = {
        id: randomUUID(),
        name,
        description,
        value,
        enabled: true,
        grants: [{ type: 'bot', id: input.identity.botId }],
        createdAt: now,
        updatedAt: now,
        valueUpdatedAt: now,
        lastUsedAt: null,
        lastUsedByBotId: null
      }
      this.entries.push(created)
      this.updatedAt = now
      try {
        await this.persistNow()
      } catch (error) {
        this.entries = this.entries.filter((item) => item.id !== created.id)
        this.updatedAt = previousUpdatedAt
        throw error
      }
      console.log(
        `[raya:vault] request created entry=${name} bot=${input.identity.botId}`
      )
      return { name, created: true }
    }

    const usable =
      entry.enabled &&
      entry.value.length > 0 &&
      entry.grants.some((grant) => this.grantAllows(grant, input.identity))
    if (usable && !input.rotate) {
      throw new Error(
        `保险库条目「${name}」当前可用；覆盖密钥需要显式轮换。`
      )
    }

    const previous = {
      ...entry,
      grants: entry.grants.map((grant) => ({ ...grant }))
    }
    const previousUpdatedAt = this.updatedAt
    entry.value = value
    entry.valueUpdatedAt = now
    entry.updatedAt = now
    entry.enabled = true
    // 已有描述是权威信息；只有原本为空时才用请求里的用途补全。
    if (!entry.description && description) entry.description = description
    entry.grants = this.validateGrants([
      ...entry.grants,
      { type: 'bot', id: input.identity.botId }
    ])
    this.updatedAt = now
    try {
      await this.persistNow()
    } catch (error) {
      Object.assign(entry, previous)
      this.updatedAt = previousUpdatedAt
      throw error
    }
    console.log(
      `[raya:vault] request updated entry=${name} bot=${input.identity.botId} rotate=${input.rotate}`
    )
    return { name, created: false }
  }

  /**
   * shell 执行前的解析入口。任何一个名称不存在 / 未授权 / 已停用都整体失败，
   * 调用方不得用部分结果执行命令（fail closed）。
   */
  resolveForAgent(
    identity: VaultAgentIdentity,
    names: string[],
    conversationId: string
  ): Record<string, string> {
    this.requireReadable()
    const requested = this.normalizeRequestedNames(names)
    if (requested.length === 0) return {}

    const values: Record<string, string> = {}
    const used: StoredEntry[] = []
    for (const name of requested) {
      const entry = this.entries.find((item) => item.name === name)
      if (!entry) {
        throw new Error(`保险库中没有名为「${name}」的条目。请在「设置 → 保险库」中添加。`)
      }
      if (!entry.enabled) {
        throw new Error(`保险库条目「${name}」已停用，当前不能使用。`)
      }
      if (!entry.grants.some((grant) => this.grantAllows(grant, identity))) {
        throw new Error(
          `当前成员没有使用保险库条目「${name}」的授权。请让用户在「设置 → 保险库」中授权。`
        )
      }
      if (!entry.value) {
        throw new Error(`保险库条目「${name}」的密钥值为空，请在设置中重新录入。`)
      }
      values[name] = entry.value
      used.push(entry)
    }

    const now = new Date().toISOString()
    for (const entry of used) {
      entry.lastUsedAt = now
      entry.lastUsedByBotId = identity.botId
    }
    this.schedulePersist()
    console.log(
      `[raya:vault] resolve bot=${identity.botId} conversation=${conversationId} count=${used.length}`
    )
    return values
  }

  async create(input: VaultCreateInput): Promise<VaultView> {
    await this.requireWritable()
    const name = this.validateName(input.name)
    if (this.entries.some((entry) => entry.name === name)) {
      throw new Error(`保险库中已经有名为「${name}」的条目。引用名不能重复。`)
    }
    const now = new Date().toISOString()
    const value = this.validateValue(input.value)
    const previousUpdatedAt = this.updatedAt
    const entry: StoredEntry = {
      id: randomUUID(),
      name,
      description: this.validateDescription(input.description),
      value,
      enabled: input.enabled !== false,
      grants: this.validateGrants(input.grants),
      createdAt: now,
      updatedAt: now,
      valueUpdatedAt: now,
      lastUsedAt: null,
      lastUsedByBotId: null
    }
    this.entries.push(entry)
    this.updatedAt = now
    try {
      await this.persistNow()
    } catch (error) {
      // 写盘失败时按 id 回滚，避免并发操作时误删别的条目。
      this.entries = this.entries.filter((item) => item.id !== entry.id)
      this.updatedAt = previousUpdatedAt
      throw error
    }
    console.log(`[raya:vault] created entry=${name}`)
    return this.listView()
  }

  async update(input: VaultUpdateInput): Promise<VaultView> {
    await this.requireWritable()
    const entry = this.entries.find((item) => item.id === input.id)
    if (!entry) throw new Error('要修改的保险库条目不存在。')
    const now = new Date().toISOString()
    const previous = {
      ...entry,
      grants: entry.grants.map((grant) => ({ ...grant }))
    }
    const previousUpdatedAt = this.updatedAt
    entry.description = this.validateDescription(input.description)
    entry.enabled = input.enabled !== false
    entry.grants = this.validateGrants(input.grants)
    entry.updatedAt = now
    if (typeof input.value === 'string' && input.value.length > 0) {
      entry.value = this.validateValue(input.value)
      entry.valueUpdatedAt = now
    }
    this.updatedAt = now
    try {
      await this.persistNow()
    } catch (error) {
      Object.assign(entry, previous)
      this.updatedAt = previousUpdatedAt
      throw error
    }
    console.log(`[raya:vault] updated entry=${entry.name} valueReplaced=${Boolean(input.value)}`)
    return this.listView()
  }

  async remove(id: string): Promise<VaultView> {
    await this.requireWritable()
    const index = this.entries.findIndex((entry) => entry.id === id)
    if (index === -1) throw new Error('要删除的保险库条目不存在。')
    const previousUpdatedAt = this.updatedAt
    const [entry] = this.entries.splice(index, 1)
    this.updatedAt = new Date().toISOString()
    try {
      await this.persistNow()
    } catch (error) {
      this.entries.splice(index, 0, entry)
      this.updatedAt = previousUpdatedAt
      throw error
    }
    console.log(`[raya:vault] deleted entry=${entry.name}`)
    return this.listView()
  }

  async setEnabled(id: string, enabled: boolean): Promise<VaultView> {
    await this.requireWritable()
    const entry = this.entries.find((item) => item.id === id)
    if (!entry) throw new Error('要修改的保险库条目不存在。')
    const previousEnabled = entry.enabled
    const previousEntryUpdatedAt = entry.updatedAt
    const previousUpdatedAt = this.updatedAt
    entry.enabled = enabled
    entry.updatedAt = new Date().toISOString()
    this.updatedAt = entry.updatedAt
    try {
      await this.persistNow()
    } catch (error) {
      entry.enabled = previousEnabled
      entry.updatedAt = previousEntryUpdatedAt
      this.updatedAt = previousUpdatedAt
      throw error
    }
    console.log(`[raya:vault] set enabled entry=${entry.name} enabled=${enabled}`)
    return this.listView()
  }

  /** 文件损坏 / 无法解密时的恢复入口：删除密文并写入一个空保险库。 */
  async reset(): Promise<VaultView> {
    this.entries = []
    this.updatedAt = null
    this.loadError = null
    this.dirty = false
    if (this.persistTimer) {
      clearTimeout(this.persistTimer)
      this.persistTimer = null
    }
    try {
      if (existsSync(this.filePath)) unlinkSync(this.filePath)
    } catch (error) {
      console.error(
        `[raya:vault] reset unlink failed: ${error instanceof Error ? error.message : 'unknown'}`
      )
    }
    try {
      await this.persistNow()
    } catch (error) {
      // 文件已经删除，内存也为空；即使加密不可用，重启后仍会得到一个空保险库。
      console.error(
        `[raya:vault] reset persist failed: ${
          error instanceof Error ? error.message : 'unknown'
        }`
      )
    }
    console.log('[raya:vault] reset completed')
    return this.listView()
  }

  /** Raya 退出前把合并中的最近使用时间写盘。 */
  async flush(): Promise<void> {
    if (this.persistTimer) {
      clearTimeout(this.persistTimer)
      this.persistTimer = null
    }
    if (!this.dirty) {
      await this.persistChain.catch(() => undefined)
      return
    }
    try {
      await this.persistNow()
    } catch (error) {
      console.error(
        `[raya:vault] flush failed: ${error instanceof Error ? error.message : 'unknown'}`
      )
    }
  }

  /* ------------------------------- 持久化 ------------------------------- */

  private async load(): Promise<void> {
    if (!existsSync(this.filePath)) {
      this.entries = []
      this.updatedAt = null
      return
    }
    try {
      const raw = readFileSync(this.filePath, 'utf8')
      let file: Partial<VaultFile>
      try {
        file = JSON.parse(raw) as Partial<VaultFile>
      } catch {
        throw new Error('保险库文件内容无法解析。')
      }
      if (file.version !== FILE_VERSION || typeof file.payload !== 'string' || !file.payload) {
        throw new Error('保险库文件格式不受支持。')
      }
      if (!(await safeStorage.isAsyncEncryptionAvailable())) {
        throw new Error('系统加密不可用，无法解密保险库。')
      }
      const decrypted = await safeStorage.decryptStringAsync(
        Buffer.from(file.payload, 'base64')
      )
      // 解密后的 JSON 解析错误可能带出明文片段，统一换成不含内容的说明。
      let doc: Partial<VaultDocument>
      try {
        doc = JSON.parse(decrypted.result) as Partial<VaultDocument>
      } catch {
        throw new Error('保险库内容无法解析。')
      }
      if (doc.version !== DOC_VERSION || !Array.isArray(doc.entries)) {
        throw new Error('保险库内容格式不受支持。')
      }
      this.entries = doc.entries.map((entry) => this.parseStoredEntry(entry))
      this.updatedAt = typeof doc.updatedAt === 'string' ? doc.updatedAt : null
      console.log(`[raya:vault] loaded entries=${this.entries.length}`)
    } catch (error) {
      const detail = error instanceof Error ? error.message : '未知错误'
      this.entries = []
      this.updatedAt = null
      this.loadError = `保险库无法读取：${detail} 可以清空保险库后重新录入。`
      console.error(`[raya:vault] load failed: ${detail}`)
    }
  }

  /**
   * 把调用时刻的快照排进写盘队列。快照在调用时序列化，队列保证落盘顺序，
   * 因此后发起的写一定覆盖先发起的写。
   */
  private persistNow(): Promise<void> {
    if (this.loadError) return Promise.reject(new Error(this.loadError))
    if (this.persistTimer) {
      clearTimeout(this.persistTimer)
      this.persistTimer = null
    }
    const snapshot = JSON.stringify({
      version: DOC_VERSION,
      entries: this.entries,
      updatedAt: this.updatedAt
    } satisfies VaultDocument)
    const version = ++this.persistVersion

    const run = async (): Promise<void> => {
      if (!(await safeStorage.isAsyncEncryptionAvailable())) {
        throw new Error('系统加密不可用，无法保存保险库。')
      }
      let payload: string
      try {
        payload = (await safeStorage.encryptStringAsync(snapshot)).toString('base64')
      } catch (error) {
        console.error(
          `[raya:vault] encrypt failed: ${
            error instanceof Error ? error.message : 'unknown'
          }`
        )
        throw new Error('保险库内容加密失败，未写入磁盘。')
      }
      const file: VaultFile = { version: FILE_VERSION, payload }
      const tempPath = `${this.filePath}.tmp`
      try {
        mkdirSync(dirname(this.filePath), { recursive: true })
        writeFileSync(tempPath, JSON.stringify(file), { encoding: 'utf8', mode: 0o600 })
        renameSync(tempPath, this.filePath)
        this.persistedVersion = Math.max(this.persistedVersion, version)
        if (this.persistedVersion >= this.persistVersion) this.dirty = false
      } catch (error) {
        try {
          if (existsSync(tempPath)) unlinkSync(tempPath)
        } catch {
          // 清理失败不影响原始错误。
        }
        console.error(
          `[raya:vault] write failed: ${
            error instanceof Error ? error.message : 'unknown'
          }`
        )
        throw new Error('保险库写入磁盘失败。')
      }
    }

    const task = this.persistChain.then(run, run)
    this.persistChain = task.catch(() => undefined)
    return task
  }

  private schedulePersist(): void {
    if (this.loadError) return
    this.dirty = true
    if (this.persistTimer) return
    this.persistTimer = setTimeout(() => {
      this.persistTimer = null
      if (!this.dirty) return
      void this.persistNow().catch((error: unknown) => {
        console.error(
          `[raya:vault] debounced persist failed: ${
            error instanceof Error ? error.message : 'unknown'
          }`
        )
      })
    }, PERSIST_DEBOUNCE_MS)
    this.persistTimer.unref?.()
  }

  private requireReadable(): void {
    if (this.loadError) throw new Error(this.loadError)
  }

  private async requireWritable(): Promise<void> {
    this.requireReadable()
    if (!(await safeStorage.isAsyncEncryptionAvailable())) {
      throw new Error('系统加密不可用，无法保存保险库。')
    }
  }

  /* ------------------------------- 校验 ------------------------------- */

  private parseStoredEntry(raw: StoredEntry): StoredEntry {
    if (!raw || typeof raw !== 'object') throw new Error('保险库条目格式无效。')
    const now = new Date().toISOString()
    const createdAt = typeof raw.createdAt === 'string' ? raw.createdAt : now
    const entry: StoredEntry = {
      id: typeof raw.id === 'string' && raw.id ? raw.id : randomUUID(),
      name: this.validateName(raw.name),
      description: this.validateDescription(raw.description),
      value: this.validateValue(raw.value),
      enabled: raw.enabled !== false,
      grants: this.validateGrants(raw.grants),
      createdAt,
      updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : createdAt,
      valueUpdatedAt:
        typeof raw.valueUpdatedAt === 'string' ? raw.valueUpdatedAt : createdAt,
      lastUsedAt: typeof raw.lastUsedAt === 'string' ? raw.lastUsedAt : null,
      lastUsedByBotId:
        typeof raw.lastUsedByBotId === 'string' ? raw.lastUsedByBotId : null
    }
    return entry
  }

  private validateName(raw: unknown): string {
    if (typeof raw !== 'string') throw new Error('引用名无效。')
    const name = raw.trim().toUpperCase()
    if (!name || name.length > MAX_NAME_LENGTH || !VAULT_NAME_PATTERN.test(name)) {
      throw new Error(
        '引用名只能使用大写字母、数字和下划线，必须以字母开头，长度不超过 64。'
      )
    }
    return name
  }

  private validateDescription(raw: unknown): string {
    if (raw === undefined || raw === null) return ''
    if (typeof raw !== 'string') throw new Error('用途说明无效。')
    const description = raw.trim()
    if (description.length > MAX_DESCRIPTION_LENGTH) {
      throw new Error(`用途说明不能超过 ${MAX_DESCRIPTION_LENGTH} 个字符。`)
    }
    return description
  }

  private validateValue(raw: unknown): string {
    if (typeof raw !== 'string' || raw.length === 0) {
      throw new Error('密钥值不能为空。')
    }
    if (raw.includes('\0')) throw new Error('密钥值不能包含空字符。')
    if (Buffer.byteLength(raw, 'utf8') > MAX_VALUE_BYTES) {
      throw new Error('密钥值过大，最多 16 KB。')
    }
    return raw
  }

  private validateGrants(raw: unknown): VaultGrant[] {
    if (raw === undefined || raw === null) return []
    if (!Array.isArray(raw)) throw new Error('授权范围无效。')
    const grants: VaultGrant[] = []
    const seen = new Set<string>()
    for (const item of raw) {
      if (!item || typeof item !== 'object') throw new Error('授权范围无效。')
      const grant = item as Record<string, unknown>
      if (grant.type === 'all') {
        if (!seen.has('all')) {
          seen.add('all')
          grants.push({ type: 'all' })
        }
        continue
      }
      if (grant.type !== 'organization' && grant.type !== 'bot') {
        throw new Error('授权范围无效。')
      }
      if (typeof grant.id !== 'string' || !grant.id.trim()) {
        throw new Error('授权对象无效。')
      }
      const key = `${grant.type}:${grant.id}`
      if (seen.has(key)) continue
      seen.add(key)
      grants.push({ type: grant.type, id: grant.id.trim() })
    }
    if (grants.some((grant) => grant.type === 'all')) return [{ type: 'all' }]
    if (grants.length > MAX_GRANTS) throw new Error(`授权对象不能超过 ${MAX_GRANTS} 个。`)
    return grants
  }

  private normalizeRequestedNames(names: string[]): string[] {
    if (!Array.isArray(names)) throw new Error('保险库引用无效。')
    if (names.length > MAX_RESOLVE_NAMES) {
      throw new Error(`一次最多引用 ${MAX_RESOLVE_NAMES} 个保险库条目。`)
    }
    const normalized: string[] = []
    const seen = new Set<string>()
    for (const raw of names) {
      if (typeof raw !== 'string') throw new Error('保险库引用无效。')
      const name = raw.trim().toUpperCase()
      if (!VAULT_NAME_PATTERN.test(name)) throw new Error(`保险库引用名无效：${raw}`)
      if (seen.has(name)) continue
      seen.add(name)
      normalized.push(name)
    }
    return normalized
  }

  private grantAllows(grant: VaultGrant, identity: VaultAgentIdentity): boolean {
    if (grant.type === 'all') return true
    if (grant.type === 'organization') {
      return Boolean(identity.organizationId && grant.id === identity.organizationId)
    }
    return grant.id === identity.botId
  }

  private toView(entry: StoredEntry): VaultEntryView {
    return {
      id: entry.id,
      name: entry.name,
      description: entry.description,
      enabled: entry.enabled,
      grants: entry.grants.map((grant) => ({ ...grant })),
      createdAt: entry.createdAt,
      updatedAt: entry.updatedAt,
      valueUpdatedAt: entry.valueUpdatedAt,
      lastUsedAt: entry.lastUsedAt,
      lastUsedByBotId: entry.lastUsedByBotId
    }
  }
}
