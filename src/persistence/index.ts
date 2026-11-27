/**
 * Raya 持久化层：使用 Electron 自带 Node 的 `node:sqlite`（DatabaseSync）。
 *
 * 数据模型（见 shared/organization.ts）：
 * - organizations：组织；
 * - bots：bot，主键 + organization_id + is_chief + is_main；
 * - dispatch_edges：组织内的派发关系，带触发器保证两端属于同一组织。
 *
 * 「每个组织有且仅有一个 Chief」由 `bots(organization_id) WHERE is_chief = 1`
 * 的唯一索引保证；「Main bot 不属于任何组织」由 CHECK 约束保证；
 * 「一个 bot 只能属于一个组织」由 organization_id 单列天然保证。
 *
 * 本轮只做组织与 bot 模型，不实现任务派发、汇报、归档。
 */
import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import type {
  BotRecord,
  CreateBotInput,
  CreateOrganizationInput,
  DeleteBotInput,
  DispatchEdgeRecord,
  OrganizationRecord,
  OrganizationView,
  UpdateBotInput,
  UpdateOrganizationInput
} from '../shared/organization'

const DRIVER = 'node:sqlite' as const
const DEFAULT_CURRENT_ORG_KEY = 'current_organization_id'

const DEFAULT_ORG_ID = 'org-minimal'
const DEFAULT_ORG_NAME = '最小组织'
const MAIN_BOT_ID = 'bot-main'

interface BotRow {
  id: string
  name: string
  initials: string
  title: string
  responsibilities: string
  organization_id: string | null
  is_chief: number
  is_main: number
  created_at: string
  updated_at: string
}

interface OrganizationRow {
  id: string
  name: string
  description: string
  is_default: number
  created_at: string
  updated_at: string
}

interface EdgeRow {
  id: string
  organization_id: string
  from_bot_id: string
  to_bot_id: string
  created_at: string
}

export interface PersistenceOpenResult {
  status: 'ready' | 'error'
  driver: string
  databasePath: string
  message: string
}

export interface SnapshotBase {
  mainBot: BotRecord
  organizations: OrganizationView[]
  unassignedBots: BotRecord[]
  currentOrganizationId: string | null
  revision: number
}

export interface OrganizationRepository {
  readonly driver: string
  readonly databasePath: string
  open(): Promise<PersistenceOpenResult>
  close(): Promise<void>
  health(): PersistenceOpenResult
  getSnapshotBase(): SnapshotBase
  getBot(botId: string): BotRecord | null
  getOrganization(organizationId: string): OrganizationView | null
  listOrganizations(): OrganizationView[]
  getCurrentOrganizationId(): string | null
  setCurrentOrganization(organizationId: string): void
  createBot(input: CreateBotInput): BotRecord
  updateBot(input: UpdateBotInput): BotRecord
  deleteBot(input: DeleteBotInput): void
  createOrganization(input: CreateOrganizationInput): OrganizationView
  updateOrganization(input: UpdateOrganizationInput): OrganizationView
}

function nowIso(): string {
  return new Date().toISOString()
}

function requireText(value: string | undefined, field: string, maxLength = 120): string {
  const text = (value ?? '').trim()
  if (!text) throw new Error(`${field}不能为空。`)
  if (text.length > maxLength) throw new Error(`${field}过长（最多 ${maxLength} 个字符）。`)
  return text
}

function optionalText(value: string | undefined, field: string, maxLength = 2000): string {
  const text = (value ?? '').trim()
  if (text.length > maxLength) throw new Error(`${field}过长（最多 ${maxLength} 个字符）。`)
  return text
}

export function initialsForName(name: string): string {
  const trimmed = name.trim()
  if (!trimmed) return '??'
  const words = trimmed.match(/[A-Za-z0-9]+/g)
  if (words && words.length > 0) {
    return words
      .map((word) => word[0])
      .join('')
      .slice(0, 2)
      .toUpperCase()
  }
  return trimmed.slice(0, 2)
}

function rowToBot(row: BotRow): BotRecord {
  return {
    id: row.id,
    name: row.name,
    initials: row.initials,
    title: row.title,
    responsibilities: row.responsibilities,
    organizationId: row.organization_id,
    isChief: row.is_chief === 1,
    isMain: row.is_main === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  }
}

function rowToOrganization(row: OrganizationRow): OrganizationRecord {
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    isDefault: row.is_default === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  }
}

function rowToEdge(row: EdgeRow): DispatchEdgeRecord {
  return {
    id: row.id,
    organizationId: row.organization_id,
    fromBotId: row.from_bot_id,
    toBotId: row.to_bot_id,
    createdAt: row.created_at
  }
}

function describeSqliteError(error: unknown): string {
  if (!(error instanceof Error)) return String(error)
  const message = error.message
  if (message.includes('UNIQUE constraint failed: bots.organization_id')) {
    return '一个组织只能有一个 Chief，本次变更与现有数据冲突。'
  }
  if (message.includes('派发关系两端')) {
    return '派发关系两端的 bot 必须属于同一组织。'
  }
  if (message.includes('bot 仍有派发关系')) {
    return '该 bot 仍有派发关系，请先移除相关派发关系。'
  }
  return message
}

export class SqliteOrganizationRepository implements OrganizationRepository {
  readonly driver = DRIVER
  readonly databasePath: string

  private db: DatabaseSync | null = null
  private revision = 1
  private openResult: PersistenceOpenResult

  constructor(databasePath: string) {
    this.databasePath = databasePath
    this.openResult = {
      status: 'error',
      driver: DRIVER,
      databasePath,
      message: '数据库尚未打开。'
    }
  }

  async open(): Promise<PersistenceOpenResult> {
    try {
      this.db = new DatabaseSync(this.databasePath)
      this.db.exec('PRAGMA foreign_keys = ON;')
      this.db.exec('PRAGMA journal_mode = WAL;')
      this.db.exec('PRAGMA busy_timeout = 5000;')
      this.migrate()
      this.seedIfNeeded()
      this.openResult = {
        status: 'ready',
        driver: DRIVER,
        databasePath: this.databasePath,
        message: `SQLite 已就绪：${this.databasePath}`
      }
      return this.openResult
    } catch (error) {
      this.openResult = {
        status: 'error',
        driver: DRIVER,
        databasePath: this.databasePath,
        message: `打开 SQLite 失败：${describeSqliteError(error)}`
      }
      throw new Error(this.openResult.message)
    }
  }

  async close(): Promise<void> {
    if (!this.db) return
    try {
      this.db.close()
    } finally {
      this.db = null
    }
  }

  health(): PersistenceOpenResult {
    return { ...this.openResult }
  }

  getBot(botId: string): BotRecord | null {
    const row = this.requireDb()
      .prepare('SELECT * FROM bots WHERE id = ?')
      .get(botId) as BotRow | undefined
    return row ? rowToBot(row) : null
  }

  getOrganization(organizationId: string): OrganizationView | null {
    const row = this.requireDb()
      .prepare('SELECT * FROM organizations WHERE id = ?')
      .get(organizationId) as OrganizationRow | undefined
    if (!row) return null
    return this.assembleOrganization(row)
  }

  listOrganizations(): OrganizationView[] {
    const rows = this.requireDb()
      .prepare('SELECT * FROM organizations ORDER BY is_default DESC, created_at ASC')
      .all() as unknown as OrganizationRow[]
    return rows.map((row) => this.assembleOrganization(row))
  }

  getCurrentOrganizationId(): string | null {
    const db = this.requireDb()
    const row = db
      .prepare('SELECT value FROM app_state WHERE key = ?')
      .get(DEFAULT_CURRENT_ORG_KEY) as { value: string } | undefined
    if (row) {
      const exists = db
        .prepare('SELECT 1 AS found FROM organizations WHERE id = ?')
        .get(row.value) as { found: number } | undefined
      if (exists) return row.value
    }

    const fallback = db
      .prepare('SELECT id FROM organizations ORDER BY is_default DESC, created_at ASC LIMIT 1')
      .get() as { id: string } | undefined
    if (!fallback) return null
    this.setCurrentOrganization(fallback.id)
    return fallback.id
  }

  setCurrentOrganization(organizationId: string): void {
    const db = this.requireDb()
    const org = db
      .prepare('SELECT id FROM organizations WHERE id = ?')
      .get(organizationId) as { id: string } | undefined
    if (!org) throw new Error('要切换的组织不存在。')

    db.prepare(
      `INSERT INTO app_state (key, value) VALUES (?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`
    ).run(DEFAULT_CURRENT_ORG_KEY, organizationId)
    this.touchRevision()
  }

  getSnapshotBase(): SnapshotBase {
    const db = this.requireDb()
    const mainRow = db
      .prepare('SELECT * FROM bots WHERE is_main = 1 LIMIT 1')
      .get() as BotRow | undefined
    if (!mainRow) throw new Error('Main bot 记录缺失，数据库可能不完整。')

    const organizations = this.listOrganizations()
    const unassignedRows = db
      .prepare(
        'SELECT * FROM bots WHERE organization_id IS NULL AND is_main = 0 ORDER BY created_at ASC'
      )
      .all() as unknown as BotRow[]

    return {
      mainBot: rowToBot(mainRow),
      organizations,
      unassignedBots: unassignedRows.map(rowToBot),
      currentOrganizationId: this.getCurrentOrganizationId(),
      revision: this.revision
    }
  }

  createBot(input: CreateBotInput): BotRecord {
    const db = this.requireDb()
    const name = requireText(input.name, 'bot 名称', 40)
    const title = optionalText(input.title, '职位', 80) || '成员'
    const responsibilities = requireText(input.responsibilities, '职责说明', 1200)

    let organizationId: string | null
    if (input.organizationId === undefined) {
      organizationId = this.getCurrentOrganizationId()
      if (!organizationId) throw new Error('当前没有可用组织，请先创建或选择一个组织。')
    } else {
      organizationId = input.organizationId
    }
    if (organizationId) this.requireOrganization(organizationId)
    this.ensureUniqueBotName(name, organizationId, null)

    const id = `bot-${randomUUID()}`
    const now = nowIso()
    db.prepare(
      `INSERT INTO bots
        (id, name, initials, title, responsibilities, organization_id, is_chief, is_main, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 0, 0, ?, ?)`
    ).run(id, name, initialsForName(name), title, responsibilities, organizationId, now, now)

    this.touchRevision()
    return this.requireBot(id)
  }

  updateBot(input: UpdateBotInput): BotRecord {
    const db = this.requireDb()
    const current = this.requireBot(input.botId)
    if (current.isMain) {
      throw new Error('Main bot 是系统内置角色，不能通过组织管理工具修改。')
    }

    const nextName = input.name === undefined ? current.name : requireText(input.name, 'bot 名称', 40)
    const nextTitle =
      input.title === undefined ? current.title : optionalText(input.title, '职位', 80) || '成员'
    const nextResponsibilities =
      input.responsibilities === undefined
        ? current.responsibilities
        : requireText(input.responsibilities, '职责说明', 1200)

    let nextOrganizationId = current.organizationId
    if (input.organizationId !== undefined && input.organizationId !== current.organizationId) {
      if (current.isChief) {
        throw new Error('Chief 不能直接更换所属组织，请先通过「修改组织」调整 Chief。')
      }
      if (input.organizationId === null) {
        this.ensureBotHasNoEdges(current.id)
        nextOrganizationId = null
      } else {
        if (current.organizationId !== null) {
          throw new Error(
            `「${current.name}」已属于其他组织。本阶段不支持跨组织移动 bot，请先在原组织中移除。`
          )
        }
        this.requireOrganization(input.organizationId)
        nextOrganizationId = input.organizationId
      }
    }

    if (
      nextName === current.name &&
      nextTitle === current.title &&
      nextResponsibilities === current.responsibilities &&
      nextOrganizationId === current.organizationId
    ) {
      throw new Error('没有检测到需要修改的内容。')
    }

    this.ensureUniqueBotName(nextName, nextOrganizationId, current.id)
    db.prepare(
      `UPDATE bots
       SET name = ?, initials = ?, title = ?, responsibilities = ?,
           organization_id = ?, updated_at = ?
       WHERE id = ?`
    ).run(
      nextName,
      initialsForName(nextName),
      nextTitle,
      nextResponsibilities,
      nextOrganizationId,
      nowIso(),
      current.id
    )

    this.touchRevision()
    return this.requireBot(current.id)
  }

  deleteBot(input: DeleteBotInput): void {
    const db = this.requireDb()
    const bot = this.requireBot(input.botId)
    if (bot.isMain) throw new Error('不能删除 Main bot。')
    if (bot.isChief) {
      throw new Error(
        `「${bot.name}」是所属组织的 Chief，不能直接删除。请先修改该组织的 Chief，再删除这个 bot。`
      )
    }

    db.prepare('DELETE FROM bots WHERE id = ?').run(bot.id)
    this.touchRevision()
  }

  createOrganization(input: CreateOrganizationInput): OrganizationView {
    const db = this.requireDb()
    const name = requireText(input.name, '组织名称', 60)
    const description = optionalText(input.description, '组织说明', 800)
    this.ensureUniqueOrganizationName(name)

    const hasExistingChief = Boolean(input.existingChiefBotId)
    const hasNewChief = Boolean(input.newChief)
    if (hasExistingChief === hasNewChief) {
      throw new Error('创建组织时必须且只能指定一种 Chief：已有 bot 或新建 bot。')
    }

    const newMembers = (input.newMembers ?? []).map((draft) => ({
      name: requireText(draft.name, '成员名称', 40),
      title: optionalText(draft.title, '成员职位', 80) || '成员',
      responsibilities: requireText(draft.responsibilities, '成员职责说明', 1200)
    }))
    const existingMemberIds = Array.from(new Set(input.existingMemberBotIds ?? []))

    const organizationId = `org-${randomUUID()}`
    const now = nowIso()

    return this.transaction<OrganizationView>(() => {
      db.prepare(
        `INSERT INTO organizations (id, name, description, is_default, created_at, updated_at)
         VALUES (?, ?, ?, 0, ?, ?)`
      ).run(organizationId, name, description, now, now)

      let chiefId: string
      let chiefName: string

      if (input.existingChiefBotId) {
        const chief = this.requireBot(input.existingChiefBotId)
        if (chief.isMain) throw new Error('Main bot 不能作为组织 Chief。')
        if (chief.organizationId !== null) {
          throw new Error(
            `「${chief.name}」已属于其他组织。本阶段不支持跨组织移动 bot，请先把它从原组织移除。`
          )
        }
        this.ensureBotHasNoEdges(chief.id)
        db.prepare(
          'UPDATE bots SET organization_id = ?, is_chief = 1, updated_at = ? WHERE id = ?'
        ).run(organizationId, now, chief.id)
        chiefId = chief.id
        chiefName = chief.name
      } else {
        const draft = input.newChief!
        chiefName = requireText(draft.name, 'Chief 名称', 40)
        const chiefTitle = optionalText(draft.title, 'Chief 职位', 80) || '总指挥'
        const responsibilities = requireText(draft.responsibilities, 'Chief 职责说明', 1200)
        chiefId = `bot-${randomUUID()}`
        db.prepare(
          `INSERT INTO bots
            (id, name, initials, title, responsibilities, organization_id, is_chief, is_main, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, 1, 0, ?, ?)`
        ).run(
          chiefId,
          chiefName,
          initialsForName(chiefName),
          chiefTitle,
          responsibilities,
          organizationId,
          now,
          now
        )
      }

      const memberNames = new Set<string>([chiefName])
      for (const draft of newMembers) {
        if (memberNames.has(draft.name)) {
          throw new Error(`组织内 bot 名称重复：「${draft.name}」。`)
        }
        memberNames.add(draft.name)
        db.prepare(
          `INSERT INTO bots
            (id, name, initials, title, responsibilities, organization_id, is_chief, is_main, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, 0, 0, ?, ?)`
        ).run(
          `bot-${randomUUID()}`,
          draft.name,
          initialsForName(draft.name),
          draft.title,
          draft.responsibilities,
          organizationId,
          now,
          now
        )
      }

      for (const memberId of existingMemberIds) {
        if (memberId === chiefId) continue
        const member = this.requireBot(memberId)
        if (member.isMain) throw new Error('Main bot 不能作为组织成员。')
        if (member.organizationId !== null) {
          throw new Error(
            `「${member.name}」已属于其他组织。本阶段不支持跨组织移动 bot，请先把它从原组织移除。`
          )
        }
        if (memberNames.has(member.name)) {
          throw new Error(`组织内 bot 名称重复：「${member.name}」。`)
        }
        memberNames.add(member.name)
        this.ensureBotHasNoEdges(member.id)
        db.prepare(
          'UPDATE bots SET organization_id = ?, is_chief = 0, updated_at = ? WHERE id = ?'
        ).run(organizationId, now, member.id)
      }

      const orgBots = this.listBotsForOrganization(organizationId)
      const byName = new Map(orgBots.map((bot) => [bot.name, bot]))
      const byId = new Map(orgBots.map((bot) => [bot.id, bot]))

      for (const edge of input.dispatchEdges ?? []) {
        const from = this.resolveBotRef(edge.from, byId, byName)
        const to = this.resolveBotRef(edge.to, byId, byName)
        if (from.id === to.id) throw new Error('派发关系的起点和终点不能是同一个 bot。')
        db.prepare(
          `INSERT INTO dispatch_edges (id, organization_id, from_bot_id, to_bot_id, created_at)
           VALUES (?, ?, ?, ?, ?)`
        ).run(`edge-${randomUUID()}`, organizationId, from.id, to.id, now)
      }

      this.setCurrentOrganization(organizationId)
      this.touchRevision()
      return this.requireOrganization(organizationId)
    })
  }

  updateOrganization(input: UpdateOrganizationInput): OrganizationView {
    const db = this.requireDb()
    const organization = this.requireOrganization(input.organizationId)
    const orgBots = this.requireBotsForOrganization(organization.id)
    const byId = new Map(orgBots.map((bot) => [bot.id, bot]))
    const currentChief = orgBots.find((bot) => bot.isChief)
    if (!currentChief) throw new Error('组织缺少 Chief，数据不完整。')

    const nextName =
      input.name === undefined ? organization.name : requireText(input.name, '组织名称', 60)
    const nextDescription =
      input.description === undefined
        ? organization.description
        : optionalText(input.description, '组织说明', 800)
    if (nextName !== organization.name) this.ensureUniqueOrganizationName(nextName, organization.id)

    const addMemberIds = Array.from(new Set(input.addMemberBotIds ?? []))
    const removeMemberIds = Array.from(new Set(input.removeMemberBotIds ?? []))
    const addEdges = input.addDispatchEdges ?? []
    const removeEdges = input.removeDispatchEdges ?? []

    let nextChief = currentChief
    if (input.chiefBotId !== undefined && input.chiefBotId !== currentChief.id) {
      const candidate = byId.get(input.chiefBotId)
      if (!candidate) {
        throw new Error('新的 Chief 必须是当前组织的成员。')
      }
      nextChief = candidate
    }

    const addMembers = addMemberIds.map((id) => {
      const bot = this.requireBot(id)
      if (bot.isMain) throw new Error('Main bot 不能加入组织。')
      if (bot.organizationId !== null) {
        throw new Error(`「${bot.name}」已属于其他组织，本阶段不支持从其他组织移入。`)
      }
      if (bot.isChief) throw new Error(`「${bot.name}」已经是其他组织的 Chief。`)
      this.ensureBotHasNoEdges(bot.id)
      return bot
    })

    const removeMembers = removeMemberIds.map((id) => {
      const bot = byId.get(id)
      if (!bot) throw new Error('要移出组织的 bot 不属于这个组织。')
      if (bot.id === nextChief.id) throw new Error('不能把 Chief 移出组织，请先更换 Chief。')
      return bot
    })

    if (
      nextName === organization.name &&
      nextDescription === organization.description &&
      nextChief.id === currentChief.id &&
      addMembers.length === 0 &&
      removeMembers.length === 0 &&
      addEdges.length === 0 &&
      removeEdges.length === 0
    ) {
      throw new Error('没有检测到需要修改的内容。')
    }

    // 校验成员名称：组织内保持唯一，派发关系才能稳定地按名称引用。
    const removedForNames = new Set(removeMembers.map((bot) => bot.id))
    const finalNames = new Set<string>()
    for (const bot of orgBots) {
      if (removedForNames.has(bot.id)) continue
      if (finalNames.has(bot.name)) {
        throw new Error(`组织内 bot 名称重复：「${bot.name}」。`)
      }
      finalNames.add(bot.name)
    }
    for (const bot of addMembers) {
      if (finalNames.has(bot.name)) {
        throw new Error(`组织内 bot 名称重复：「${bot.name}」。`)
      }
      finalNames.add(bot.name)
    }

    // 校验派发关系：成员调整后的最终成员集合。
    const finalBots = new Map<string, BotRecord>()
    for (const bot of orgBots) {
      if (removeMembers.some((removed) => removed.id === bot.id)) continue
      finalBots.set(bot.id, bot)
    }
    for (const bot of addMembers) finalBots.set(bot.id, bot)
    if (!finalBots.has(nextChief.id)) {
      throw new Error('新的 Chief 必须在组织内。')
    }
    // 更换 Chief 后，旧 Chief 作为普通成员保留；若旧 Chief 同时在移除列表中，则不保留。
    const removedIds = new Set(removeMembers.map((member) => member.id))
    if (!removedIds.has(currentChief.id)) {
      finalBots.set(currentChief.id, { ...currentChief, isChief: false })
    }
    finalBots.set(nextChief.id, { ...nextChief, isChief: true })

    const finalByName = new Map(Array.from(finalBots.values()).map((bot) => [bot.name, bot]))

    const resolvedAddEdges = addEdges.map((edge) => {
      const from = this.resolveBotRef(edge.from, finalBots, finalByName)
      const to = this.resolveBotRef(edge.to, finalBots, finalByName)
      if (from.id === to.id) throw new Error('派发关系的起点和终点不能是同一个 bot。')
      const exists = organization.edges.some(
        (item) => item.fromBotId === from.id && item.toBotId === to.id
      )
      if (exists) throw new Error(`派发关系「${from.name} → ${to.name}」已经存在。`)
      return { from, to }
    })

    const resolvedRemoveEdges = removeEdges.map((edge) => {
      const from = this.resolveBotRef(edge.from, finalBots, finalByName)
      const to = this.resolveBotRef(edge.to, finalBots, finalByName)
      const existing = organization.edges.find(
        (item) => item.fromBotId === from.id && item.toBotId === to.id
      )
      if (!existing) throw new Error(`要删除的派发关系「${from.name} → ${to.name}」不存在。`)
      return existing
    })

    const now = nowIso()
    return this.transaction<OrganizationView>(() => {
      for (const edge of resolvedRemoveEdges) {
        db.prepare('DELETE FROM dispatch_edges WHERE id = ?').run(edge.id)
      }

      if (nextChief.id !== currentChief.id) {
        db.prepare(
          'UPDATE bots SET is_chief = 0, updated_at = ? WHERE id = ? AND organization_id = ?'
        ).run(now, currentChief.id, organization.id)
        db.prepare(
          'UPDATE bots SET is_chief = 1, updated_at = ? WHERE id = ? AND organization_id = ?'
        ).run(now, nextChief.id, organization.id)
      }

      for (const member of addMembers) {
        db.prepare(
          'UPDATE bots SET organization_id = ?, is_chief = 0, updated_at = ? WHERE id = ?'
        ).run(organization.id, now, member.id)
      }

      for (const member of removeMembers) {
        db.prepare('DELETE FROM dispatch_edges WHERE from_bot_id = ? OR to_bot_id = ?').run(
          member.id,
          member.id
        )
        db.prepare(
          'UPDATE bots SET organization_id = NULL, is_chief = 0, updated_at = ? WHERE id = ?'
        ).run(now, member.id)
      }

      for (const edge of resolvedAddEdges) {
        db.prepare(
          `INSERT INTO dispatch_edges (id, organization_id, from_bot_id, to_bot_id, created_at)
           VALUES (?, ?, ?, ?, ?)`
        ).run(`edge-${randomUUID()}`, organization.id, edge.from.id, edge.to.id, now)
      }

      db.prepare(
        'UPDATE organizations SET name = ?, description = ?, updated_at = ? WHERE id = ?'
      ).run(nextName, nextDescription, now, organization.id)

      this.touchRevision()
      return this.requireOrganization(organization.id)
    })
  }

  private requireDb(): DatabaseSync {
    if (!this.db) throw new Error('SQLite 尚未打开。')
    return this.db
  }

  private migrate(): void {
    const db = this.requireDb()
    db.exec(`
      CREATE TABLE IF NOT EXISTS app_state (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS organizations (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        is_default INTEGER NOT NULL DEFAULT 0 CHECK (is_default IN (0, 1)),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE UNIQUE INDEX IF NOT EXISTS ux_organizations_single_default
        ON organizations(is_default) WHERE is_default = 1;

      CREATE TABLE IF NOT EXISTS bots (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        initials TEXT NOT NULL,
        title TEXT NOT NULL DEFAULT '',
        responsibilities TEXT NOT NULL DEFAULT '',
        organization_id TEXT REFERENCES organizations(id) ON DELETE SET NULL,
        is_chief INTEGER NOT NULL DEFAULT 0 CHECK (is_chief IN (0, 1)),
        is_main INTEGER NOT NULL DEFAULT 0 CHECK (is_main IN (0, 1)),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        CHECK (is_main = 0 OR (organization_id IS NULL AND is_chief = 0))
      );

      CREATE UNIQUE INDEX IF NOT EXISTS ux_bots_single_main ON bots(is_main) WHERE is_main = 1;

      CREATE UNIQUE INDEX IF NOT EXISTS ux_bots_one_chief_per_org
        ON bots(organization_id) WHERE is_chief = 1;

      CREATE TABLE IF NOT EXISTS dispatch_edges (
        id TEXT PRIMARY KEY,
        organization_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
        from_bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
        to_bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
        created_at TEXT NOT NULL,
        UNIQUE (organization_id, from_bot_id, to_bot_id),
        CHECK (from_bot_id <> to_bot_id)
      );

      CREATE TRIGGER IF NOT EXISTS trg_dispatch_edges_same_org_insert
      BEFORE INSERT ON dispatch_edges
      WHEN (SELECT organization_id FROM bots WHERE id = NEW.from_bot_id) IS NOT NEW.organization_id
        OR (SELECT organization_id FROM bots WHERE id = NEW.to_bot_id) IS NOT NEW.organization_id
      BEGIN
        SELECT RAISE(ABORT, '派发关系两端的 bot 必须属于同一组织');
      END;

      CREATE TRIGGER IF NOT EXISTS trg_dispatch_edges_same_org_update
      BEFORE UPDATE ON dispatch_edges
      WHEN (SELECT organization_id FROM bots WHERE id = NEW.from_bot_id) IS NOT NEW.organization_id
        OR (SELECT organization_id FROM bots WHERE id = NEW.to_bot_id) IS NOT NEW.organization_id
      BEGIN
        SELECT RAISE(ABORT, '派发关系两端的 bot 必须属于同一组织');
      END;

      CREATE TRIGGER IF NOT EXISTS trg_bots_org_change_guard
      BEFORE UPDATE OF organization_id ON bots
      WHEN NEW.organization_id IS NOT OLD.organization_id
        AND EXISTS (
          SELECT 1 FROM dispatch_edges
          WHERE from_bot_id = NEW.id OR to_bot_id = NEW.id
        )
      BEGIN
        SELECT RAISE(ABORT, 'bot 仍有派发关系，不能更换组织');
      END;

      PRAGMA user_version = 1;
    `)
  }

  private seedIfNeeded(): void {
    const db = this.requireDb()
    const mainCount = db
      .prepare('SELECT COUNT(*) AS count FROM bots WHERE is_main = 1')
      .get() as { count: number }
    if (mainCount.count === 0) {
      const now = nowIso()
      db.prepare(
        `INSERT INTO bots
          (id, name, initials, title, responsibilities, organization_id, is_chief, is_main, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, NULL, 0, 1, ?, ?)`
      ).run(
        MAIN_BOT_ID,
        'Main bot',
        'MB',
        '系统管理',
        '管理 Raya 的组织、bot 与系统配置；不承担组织内的日常任务执行。',
        now,
        now
      )
    }

    const orgCount = db
      .prepare('SELECT COUNT(*) AS count FROM organizations')
      .get() as { count: number }
    if (orgCount.count > 0) return

    this.transaction(() => {
      const now = nowIso()
      db.prepare(
        `INSERT INTO organizations (id, name, description, is_default, created_at, updated_at)
         VALUES (?, ?, ?, 1, ?, ?)`
      ).run(
        DEFAULT_ORG_ID,
        DEFAULT_ORG_NAME,
        'Chief 统筹，专业角色各守一席。',
        now,
        now
      )

      const seededBots: Array<{
        id: string
        name: string
        initials: string
        title: string
        responsibilities: string
        isChief: boolean
      }> = [
        {
          id: 'bot-minimal-chief',
          name: 'Chief',
          initials: 'CH',
          title: '总指挥',
          responsibilities: '拆解目标、派发任务、收口汇报',
          isChief: true
        },
        {
          id: 'bot-minimal-architect',
          name: '架构师',
          initials: 'AR',
          title: '方案设计',
          responsibilities: '系统设计、技术选型、风险预判',
          isChief: false
        },
        {
          id: 'bot-minimal-developer',
          name: '开发',
          initials: 'DV',
          title: '工程实现',
          responsibilities: '编码实现、构建验证、交付变更',
          isChief: false
        },
        {
          id: 'bot-minimal-reviewer',
          name: '审查',
          initials: 'RV',
          title: '质量审查',
          responsibilities: '代码审查、测试验证、问题回溯',
          isChief: false
        }
      ]

      for (const bot of seededBots) {
        db.prepare(
          `INSERT INTO bots
            (id, name, initials, title, responsibilities, organization_id, is_chief, is_main, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`
        ).run(
          bot.id,
          bot.name,
          bot.initials,
          bot.title,
          bot.responsibilities,
          DEFAULT_ORG_ID,
          bot.isChief ? 1 : 0,
          now,
          now
        )
      }

      db.prepare(
        `INSERT INTO dispatch_edges (id, organization_id, from_bot_id, to_bot_id, created_at)
         VALUES (?, ?, ?, ?, ?)`
      ).run(
        'edge-minimal-arch-dev',
        DEFAULT_ORG_ID,
        'bot-minimal-architect',
        'bot-minimal-developer',
        now
      )
      db.prepare(
        `INSERT INTO dispatch_edges (id, organization_id, from_bot_id, to_bot_id, created_at)
         VALUES (?, ?, ?, ?, ?)`
      ).run(
        'edge-minimal-dev-review',
        DEFAULT_ORG_ID,
        'bot-minimal-developer',
        'bot-minimal-reviewer',
        now
      )

      db.prepare(
        `INSERT INTO app_state (key, value) VALUES (?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`
      ).run(DEFAULT_CURRENT_ORG_KEY, DEFAULT_ORG_ID)
    })
  }

  private assembleOrganization(row: OrganizationRow): OrganizationView {
    const record = rowToOrganization(row)
    const edgeRows = this.requireDb()
      .prepare('SELECT * FROM dispatch_edges WHERE organization_id = ? ORDER BY created_at ASC')
      .all(row.id) as unknown as EdgeRow[]
    return {
      ...record,
      bots: this.listBotsForOrganization(row.id),
      edges: edgeRows.map(rowToEdge)
    }
  }

  private listBotsForOrganization(organizationId: string): BotRecord[] {
    const rows = this.requireDb()
      .prepare(
        'SELECT * FROM bots WHERE organization_id = ? ORDER BY is_chief DESC, created_at ASC'
      )
      .all(organizationId) as unknown as BotRow[]
    return rows.map(rowToBot)
  }

  private requireBotsForOrganization(organizationId: string): BotRecord[] {
    const bots = this.listBotsForOrganization(organizationId)
    if (bots.length === 0) throw new Error('组织内没有 bot，数据不完整。')
    return bots
  }

  private requireBot(botId: string): BotRecord {
    const bot = this.getBot(botId)
    if (!bot) throw new Error('指定的 bot 不存在。')
    return bot
  }

  private requireOrganization(organizationId: string): OrganizationView {
    const organization = this.getOrganization(organizationId)
    if (!organization) throw new Error('指定的组织不存在。')
    return organization
  }

  private ensureUniqueBotName(
    name: string,
    organizationId: string | null,
    excludeBotId: string | null
  ): void {
    if (!organizationId) return
    const row = this.requireDb()
      .prepare(
        `SELECT id FROM bots
         WHERE organization_id = ? AND name = ? AND (? IS NULL OR id <> ?)
         LIMIT 1`
      )
      .get(organizationId, name, excludeBotId, excludeBotId) as { id: string } | undefined
    if (row) throw new Error(`组织内已存在同名 bot：「${name}」。`)
  }

  private ensureUniqueOrganizationName(name: string, excludeId?: string): void {
    const row = this.requireDb()
      .prepare(
        `SELECT id FROM organizations
         WHERE name = ? AND (? IS NULL OR id <> ?)
         LIMIT 1`
      )
      .get(name, excludeId ?? null, excludeId ?? null) as { id: string } | undefined
    if (row) throw new Error(`已存在同名组织：「${name}」。`)
  }

  private ensureBotHasNoEdges(botId: string): void {
    const row = this.requireDb()
      .prepare(
        'SELECT id FROM dispatch_edges WHERE from_bot_id = ? OR to_bot_id = ? LIMIT 1'
      )
      .get(botId, botId) as { id: string } | undefined
    if (row) throw new Error('该 bot 仍有关联的派发关系，请先移除相关派发关系。')
  }

  private resolveBotRef(
    ref: string,
    byId: Map<string, BotRecord>,
    byName: Map<string, BotRecord>
  ): BotRecord {
    const trimmed = (ref ?? '').trim()
    if (!trimmed) throw new Error('派发关系中的 bot 引用不能为空。')
    const direct = byId.get(trimmed) ?? byName.get(trimmed)
    if (!direct) {
      throw new Error(`派发关系中引用的 bot「${trimmed}」不在该组织内。`)
    }
    return direct
  }

  private transaction<T>(fn: () => T): T {
    const db = this.requireDb()
    db.exec('BEGIN IMMEDIATE')
    try {
      const result = fn()
      db.exec('COMMIT')
      return result
    } catch (error) {
      try {
        db.exec('ROLLBACK')
      } catch {
        // 忽略回滚失败，保留原始错误。
      }
      throw new Error(describeSqliteError(error))
    }
  }

  private touchRevision(): void {
    this.revision += 1
  }
}

export function createOrganizationRepository(databasePath: string): OrganizationRepository {
  return new SqliteOrganizationRepository(databasePath)
}
