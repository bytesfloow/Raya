/**
 * Raya 持久化层：使用 Electron 自带 Node 的 `node:sqlite`（DatabaseSync）。
 *
 * 一个 SQLite 文件保存全部本地状态：团队与 bot、任务及其消息与事件、归档、
 * 会话与确认卡片、应用注册表。文件里的 `user_version` 必须等于 `SCHEMA_VERSION`，
 * 否则仓库拒绝打开该文件。确认卡片从库恢复时只重建 UI 状态，绝不自动应用提议。
 *
 * 「每个团队有且仅有一个 Chief」由 `bots(organization_id) WHERE is_chief = 1` 的唯一索引保证；
 * 「Main bot 不属于任何团队」由 CHECK 约束保证；「一个 bot 只能属于一个团队」由
 * organization_id 单列天然保证。
 */
import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import type { ChatKind, ChatMessage } from '../shared/chat'
import {
  APP_COMMAND_PATTERN,
  APP_DEV_BOT_ID,
  OFFICIAL_RAYA_APP_ID,
  OFFICIAL_RAYA_COMMAND,
  type AppRecord,
  type AppRegistrationRecord,
  type CreateAppInput
} from '../shared/apps'
import type {
  ArchiveRecord,
  BotRecord,
  CopyMemberInput,
  CopyOrganizationInput,
  CreateBotInput,
  CreateOrganizationInput,
  DeleteBotInput,
  DeleteMemberInput,
  DeleteOrganizationInput,
  MoveMemberInput,
  OrganizationView,
  TaskEventKind,
  TaskEventView,
  TaskRecord,
  TaskStatus,
  UpdateBotInput,
  UpdateOrganizationInput
} from '../shared/organization'
import {
  DEFAULT_CURRENT_ORG_KEY,
  DRIVER,
  describeSqliteError,
  initialsForName,
  nowIso,
  optionalText,
  requireDb,
  requireText,
  transaction
} from './db'
import {
  rowToApp,
  rowToAppRegistration,
  rowToArchive,
  rowToBot,
  rowToConversation,
  rowToOrganization,
  rowToProposal,
  rowToTask,
  rowToTaskEvent
} from './rows'
import type {
  AppRegistrationRow,
  AppRow,
  ArchiveRow,
  BotRow,
  ConversationRecord,
  ConversationRow,
  OrganizationRow,
  ProposalRecord,
  ProposalRow,
  TaskEventRow,
  TaskMessageRow,
  TaskRow
} from './rows'
import { initializeDatabase } from './schema'

export { SCHEMA_VERSION } from './schema'
export { nowIso } from './db'
export type { ConversationRecord, ProposalRecord }

export interface CreateTaskRecordInput {
  /** 可选：任务 id 由上层生成，便于与任务会话 id 对齐。 */
  id?: string
  organizationId: string
  parentTaskId: string | null
  dispatcherKind: 'user' | 'bot'
  dispatcherBotId: string | null
  dispatcherName: string
  executorBotId: string
  executorName: string
  title: string
  instructions: string
  conversationId: string
}

export interface TaskRecordPatch {
  status?: TaskStatus
  sessionFile?: string | null
  archiveId?: string | null
  reportedAt?: string | null
  archivedAt?: string | null
  title?: string
  instructions?: string
}

export interface CreateTaskEventInput {
  taskId: string
  organizationId: string
  kind: TaskEventKind
  message: string
  dispatcherConversationId: string
  dispatcherName: string
  executorName: string
}

export interface CreateArchiveRecordInput {
  taskId: string
  organizationId: string
  title: string
  summary: string
  filePath: string
  archivedByUserId: boolean
  archivedByBotId: string | null
}

export interface UpsertConversationInput {
  id: string
  kind: ChatKind
  organizationId: string | null
}

export interface PersistenceOpenResult {
  status: 'ready' | 'error'
  driver: string
  databasePath: string
  message: string
}

export interface SnapshotBase {
  mainBot: BotRecord
  appDevBot: BotRecord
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
  /** 复用 app_state 保存不含密钥的模型设置 JSON。 */
  getAppStateValue(key: string): string | null
  setAppStateValue(key: string, value: string): void
  createBot(input: CreateBotInput): BotRecord
  updateBot(input: UpdateBotInput): BotRecord
  deleteBot(input: DeleteBotInput): void
  createOrganization(input: CreateOrganizationInput): OrganizationView
  updateOrganization(input: UpdateOrganizationInput): OrganizationView
  /** 普通成员跨团队移动；历史任务与归档按原团队保留。 */
  moveMember(input: MoveMemberInput): BotRecord
  /** 复制出一名全新成员（新 bot），不带走任何任务与会话。 */
  copyMember(input: CopyMemberInput): BotRecord
  deleteMember(input: DeleteMemberInput): void
  /** 复制整个团队的编制；对话、任务与工作区不带走。 */
  copyOrganization(input: CopyOrganizationInput): OrganizationView
  deleteOrganization(input: DeleteOrganizationInput): void

  /* --------------------------- 任务 / 消息 / 归档 --------------------------- */

  listTasks(): TaskRecord[]
  getTask(taskId: string): TaskRecord | null
  getTaskByConversation(conversationId: string): TaskRecord | null
  createTask(input: CreateTaskRecordInput): TaskRecord
  updateTask(taskId: string, patch: TaskRecordPatch): TaskRecord
  /** 删除用户直达对话的任务索引；关联消息 / 事件 / 归档由外键级联清理。 */
  deleteTask(taskId: string): void
  listTaskMessages(taskId: string): ChatMessage[]
  upsertTaskMessage(taskId: string, message: ChatMessage): void
  addTaskEvent(input: CreateTaskEventInput): TaskEventView
  listTaskEvents(limit?: number): TaskEventView[]
  createArchive(input: CreateArchiveRecordInput): ArchiveRecord
  getArchive(archiveId: string): ArchiveRecord | null
  listArchives(): ArchiveRecord[]

  upsertConversation(input: UpsertConversationInput): ConversationRecord
  getConversation(conversationId: string): ConversationRecord | null
  setConversationSessionFile(conversationId: string, sessionFile: string | null): void
  listConversationMessages(conversationId: string): ChatMessage[]
  upsertConversationMessage(conversationId: string, message: ChatMessage): void
  clearConversationMessages(conversationId: string): void

  upsertProposal(record: ProposalRecord): void
  listProposals(conversationId?: string): ProposalRecord[]
  getProposal(id: string): ProposalRecord | null
  clearProposals(conversationId: string): void

  /* ------------------------------- 应用注册 ------------------------------- */

  listApps(): AppRecord[]
  getApp(appId: string): AppRecord | null
  getAppByCommand(command: string): AppRecord | null
  /** 官方应用不可删除；自定义应用可下线。 */
  upsertApp(input: CreateAppInput): AppRecord
  deleteApp(appId: string): void
  listAppRegistrations(appId?: string): AppRegistrationRecord[]
  listEnabledAppsForBot(botId: string): AppRecord[]
  /** 按 bot 开通应用；同一 bot 再次开通会恢复为 active。 */
  grantApp(appId: string, botId: string, grantedBy?: string): AppRegistrationRecord
  /** 取消注册；该 bot 的执行器随即不能再调用。 */
  revokeApp(appId: string, botId: string, revokedBy?: string): AppRegistrationRecord
}

class SqliteOrganizationRepository implements OrganizationRepository {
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
      initializeDatabase(this.db, this.databasePath)
      this.syncDefaultAppRegistrations()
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
    const row = requireDb(this.db)
      .prepare('SELECT * FROM bots WHERE id = ?')
      .get(botId) as BotRow | undefined
    return row ? rowToBot(row) : null
  }

  getOrganization(organizationId: string): OrganizationView | null {
    const row = requireDb(this.db)
      .prepare('SELECT * FROM organizations WHERE id = ?')
      .get(organizationId) as OrganizationRow | undefined
    if (!row) return null
    return this.assembleOrganization(row)
  }

  listOrganizations(): OrganizationView[] {
    const rows = requireDb(this.db)
      .prepare('SELECT * FROM organizations ORDER BY is_default DESC, created_at ASC')
      .all() as unknown as OrganizationRow[]
    return rows.map((row) => this.assembleOrganization(row))
  }

  getCurrentOrganizationId(): string | null {
    const db = requireDb(this.db)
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
    const db = requireDb(this.db)
    const org = db
      .prepare('SELECT id FROM organizations WHERE id = ?')
      .get(organizationId) as { id: string } | undefined
    if (!org) throw new Error('要切换的团队不存在。')

    this.setAppStateValue(DEFAULT_CURRENT_ORG_KEY, organizationId)
    this.touchRevision()
  }

  getAppStateValue(key: string): string | null {
    const row = requireDb(this.db)
      .prepare('SELECT value FROM app_state WHERE key = ?')
      .get(key) as { value: string } | undefined
    return row ? row.value : null
  }

  setAppStateValue(key: string, value: string): void {
    requireDb(this.db)
      .prepare(
        `INSERT INTO app_state (key, value) VALUES (?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`
      )
      .run(key, value)
  }

  getSnapshotBase(): SnapshotBase {
    const db = requireDb(this.db)
    const mainRow = db
      .prepare('SELECT * FROM bots WHERE is_main = 1 LIMIT 1')
      .get() as BotRow | undefined
    if (!mainRow) throw new Error('Main bot 记录缺失，数据库可能不完整。')
    const appDevRow = db
      .prepare('SELECT * FROM bots WHERE id = ? LIMIT 1')
      .get(APP_DEV_BOT_ID) as BotRow | undefined
    if (!appDevRow) throw new Error('「应用开发」系统 bot 记录缺失，数据库可能不完整。')

    const organizations = this.listOrganizations()
    const unassignedRows = db
      .prepare(
        'SELECT * FROM bots WHERE organization_id IS NULL AND is_main = 0 AND id <> ? ORDER BY created_at ASC'
      )
      .all(APP_DEV_BOT_ID) as unknown as BotRow[]

    return {
      mainBot: rowToBot(mainRow),
      appDevBot: rowToBot(appDevRow),
      organizations,
      unassignedBots: unassignedRows.map(rowToBot),
      currentOrganizationId: this.getCurrentOrganizationId(),
      revision: this.revision
    }
  }

  createBot(input: CreateBotInput): BotRecord {
    const db = requireDb(this.db)
    const name = requireText(input.name, 'bot 名称', 40)
    const title = optionalText(input.title, '职位', 80) || '成员'
    const responsibilities = requireText(input.responsibilities, '职责说明', 1200)

    let organizationId: string | null
    if (input.organizationId === undefined) {
      organizationId = this.getCurrentOrganizationId()
      if (!organizationId) throw new Error('当前没有可用团队，请先创建或选择一个团队。')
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
    this.ensureOfficialAppRegistration(id)

    this.touchRevision()
    return this.requireBot(id)
  }

  updateBot(input: UpdateBotInput): BotRecord {
    const db = requireDb(this.db)
    const current = this.requireBot(input.botId)
    if (current.isMain) {
      throw new Error('Main bot 是系统内置角色，不能通过团队管理工具修改。')
    }
    if (current.id === APP_DEV_BOT_ID) {
      throw new Error('「应用开发」是系统内置 bot，不能通过团队管理工具修改。')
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
        throw new Error('Chief 不能直接更换所属团队，请先通过「修改团队」调整 Chief。')
      }
      if (input.organizationId === null) {
        nextOrganizationId = null
      } else {
        if (current.organizationId !== null) {
          throw new Error(
            `「${current.name}」已属于其他团队。本阶段不支持跨团队移动 bot，请先在原团队中移除。`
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
    const db = requireDb(this.db)
    const bot = this.requireBot(input.botId)
    if (bot.isMain) throw new Error('不能删除 Main bot。')
    if (bot.id === APP_DEV_BOT_ID) throw new Error('不能删除「应用开发」系统 bot。')
    if (bot.isChief) {
      throw new Error(
        `「${bot.name}」是所属团队的 Chief，不能直接删除。请先修改该团队的 Chief，再删除这个 bot。`
      )
    }

    db.prepare('DELETE FROM bots WHERE id = ?').run(bot.id)
    this.touchRevision()
  }

  createOrganization(input: CreateOrganizationInput): OrganizationView {
    const db = requireDb(this.db)
    const name = requireText(input.name, '团队名称', 60)
    const description = optionalText(input.description, '团队说明', 800)
    this.ensureUniqueOrganizationName(name)

    const hasExistingChief = Boolean(input.existingChiefBotId)
    const hasNewChief = Boolean(input.newChief)
    if (hasExistingChief === hasNewChief) {
      throw new Error('创建团队时必须且只能指定一种 Chief：已有 bot 或新建 bot。')
    }

    const newMembers = (input.newMembers ?? []).map((draft) => ({
      name: requireText(draft.name, '成员名称', 40),
      title: optionalText(draft.title, '成员职位', 80) || '成员',
      responsibilities: requireText(draft.responsibilities, '成员职责说明', 1200)
    }))
    const existingMemberIds = Array.from(new Set(input.existingMemberBotIds ?? []))

    const organizationId = `org-${randomUUID()}`
    const now = nowIso()

    const created = transaction<OrganizationView>(this.db, () => {
      db.prepare(
        `INSERT INTO organizations (id, name, description, is_default, created_at, updated_at)
         VALUES (?, ?, ?, 0, ?, ?)`
      ).run(organizationId, name, description, now, now)

      let chiefId: string
      let chiefName: string

      if (input.existingChiefBotId) {
        const chief = this.requireBot(input.existingChiefBotId)
        if (chief.isMain) throw new Error('Main bot 不能作为团队 Chief。')
        if (chief.id === APP_DEV_BOT_ID) throw new Error('「应用开发」系统 bot 不能作为团队 Chief。')
        if (chief.organizationId !== null) {
          throw new Error(
            `「${chief.name}」已属于其他团队。本阶段不支持跨团队移动 bot，请先把它从原团队移除。`
          )
        }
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
          throw new Error(`团队内 bot 名称重复：「${draft.name}」。`)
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
        if (member.isMain) throw new Error('Main bot 不能作为团队成员。')
        if (member.id === APP_DEV_BOT_ID) throw new Error('「应用开发」系统 bot 不能作为团队成员。')
        if (member.organizationId !== null) {
          throw new Error(
            `「${member.name}」已属于其他团队。本阶段不支持跨团队移动 bot，请先把它从原团队移除。`
          )
        }
        if (memberNames.has(member.name)) {
          throw new Error(`团队内 bot 名称重复：「${member.name}」。`)
        }
        memberNames.add(member.name)
        db.prepare(
          'UPDATE bots SET organization_id = ?, is_chief = 0, updated_at = ? WHERE id = ?'
        ).run(organizationId, now, member.id)
      }

      this.setCurrentOrganization(organizationId)
      this.touchRevision()
      return this.requireOrganization(organizationId)
    })
    for (const bot of created.bots) this.ensureOfficialAppRegistration(bot.id)
    return created
  }

  updateOrganization(input: UpdateOrganizationInput): OrganizationView {
    const db = requireDb(this.db)
    const organization = this.requireOrganization(input.organizationId)
    const orgBots = this.requireBotsForOrganization(organization.id)
    const byId = new Map(orgBots.map((bot) => [bot.id, bot]))
    const currentChief = orgBots.find((bot) => bot.isChief)
    if (!currentChief) throw new Error('团队缺少 Chief，数据不完整。')

    const nextName =
      input.name === undefined ? organization.name : requireText(input.name, '团队名称', 60)
    const nextDescription =
      input.description === undefined
        ? organization.description
        : optionalText(input.description, '团队说明', 800)
    if (nextName !== organization.name) this.ensureUniqueOrganizationName(nextName, organization.id)

    const addMemberIds = Array.from(new Set(input.addMemberBotIds ?? []))
    const removeMemberIds = Array.from(new Set(input.removeMemberBotIds ?? []))

    let nextChief = currentChief
    if (input.chiefBotId !== undefined && input.chiefBotId !== currentChief.id) {
      const candidate = byId.get(input.chiefBotId)
      if (!candidate) {
        throw new Error('新的 Chief 必须是当前团队的成员。')
      }
      nextChief = candidate
    }

    const addMembers = addMemberIds.map((id) => {
      const bot = this.requireBot(id)
      if (bot.isMain) throw new Error('Main bot 不能加入团队。')
      if (bot.id === APP_DEV_BOT_ID) throw new Error('「应用开发」系统 bot 不能加入团队。')
      if (bot.organizationId !== null) {
        throw new Error(`「${bot.name}」已属于其他团队，本阶段不支持从其他团队移入。`)
      }
      if (bot.isChief) throw new Error(`「${bot.name}」已经是其他团队的 Chief。`)
      return bot
    })

    const removeMembers = removeMemberIds.map((id) => {
      const bot = byId.get(id)
      if (!bot) throw new Error('要移出团队的 bot 不属于这个团队。')
      if (bot.id === nextChief.id) throw new Error('不能把 Chief 移出团队，请先更换 Chief。')
      return bot
    })

    if (
      nextName === organization.name &&
      nextDescription === organization.description &&
      nextChief.id === currentChief.id &&
      addMembers.length === 0 &&
      removeMembers.length === 0
    ) {
      throw new Error('没有检测到需要修改的内容。')
    }

    // 校验成员名称：团队内保持唯一。
    const removedForNames = new Set(removeMembers.map((bot) => bot.id))
    const finalNames = new Set<string>()
    for (const bot of orgBots) {
      if (removedForNames.has(bot.id)) continue
      if (finalNames.has(bot.name)) {
        throw new Error(`团队内 bot 名称重复：「${bot.name}」。`)
      }
      finalNames.add(bot.name)
    }
    for (const bot of addMembers) {
      if (finalNames.has(bot.name)) {
        throw new Error(`团队内 bot 名称重复：「${bot.name}」。`)
      }
      finalNames.add(bot.name)
    }

    const now = nowIso()
    return transaction<OrganizationView>(this.db, () => {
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
        db.prepare(
          'UPDATE bots SET organization_id = NULL, is_chief = 0, updated_at = ? WHERE id = ?'
        ).run(now, member.id)
      }

      db.prepare(
        'UPDATE organizations SET name = ?, description = ?, updated_at = ? WHERE id = ?'
      ).run(nextName, nextDescription, now, organization.id)

      this.touchRevision()
      return this.requireOrganization(organization.id)
    })
  }

  moveMember(input: MoveMemberInput): BotRecord {
    const db = requireDb(this.db)
    const bot = this.requireBot(input.botId)
    if (bot.isMain) throw new Error('Main bot 不能移动。')
    if (bot.isChief) throw new Error(`「${bot.name}」是 Chief，不能单独移动；请复制或删除整个团队。`)
    const from = bot.organizationId
    if (!from) throw new Error(`「${bot.name}」还没有所属团队，不能移动。`)
    if (from === input.toOrganizationId) throw new Error('目标团队不能是当前团队。')
    const target = this.requireOrganization(input.toOrganizationId)
    this.ensureNoUnarchivedTasks(bot.id, '移动')
    this.ensureUniqueBotName(bot.name, target.id, bot.id)
    db.prepare(
      'UPDATE bots SET organization_id = ?, updated_at = ? WHERE id = ?'
    ).run(target.id, nowIso(), bot.id)
    this.touchRevision()
    return this.requireBot(bot.id)
  }

  copyMember(input: CopyMemberInput): BotRecord {
    const db = requireDb(this.db)
    const source = this.requireBot(input.botId)
    if (source.isMain) throw new Error('Main bot 不能复制。')
    if (source.id === APP_DEV_BOT_ID) throw new Error('「应用开发」是系统 bot，不能复制。')
    if (source.isChief) throw new Error(`「${source.name}」是 Chief，不能复制成第二个 Chief；请复制整个团队。`)
    if (!source.organizationId) throw new Error(`「${source.name}」还没有所属团队，不能复制。`)
    const target = this.requireOrganization(input.toOrganizationId)
    const name = requireText(input.name, '新成员名称', 40)
    this.ensureUniqueBotName(name, target.id, null)
    const id = `bot-${randomUUID()}`
    const now = nowIso()
    db.prepare(
      `INSERT INTO bots
        (id, name, initials, title, responsibilities, organization_id, is_chief, is_main, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 0, 0, ?, ?)`
    ).run(
      id,
      name,
      initialsForName(name),
      source.title,
      source.responsibilities,
      target.id,
      now,
      now
    )
    this.ensureOfficialAppRegistration(id)
    this.touchRevision()
    return this.requireBot(id)
  }

  deleteMember(input: DeleteMemberInput): void {
    const db = requireDb(this.db)
    const bot = this.requireBot(input.botId)
    if (bot.isMain) throw new Error('Main bot 不能删除。')
    if (bot.id === APP_DEV_BOT_ID) throw new Error('不能删除「应用开发」系统 bot。')
    if (bot.isChief) throw new Error(`「${bot.name}」是 Chief，不能单独删除；请删除整个团队。`)
    this.ensureNoUnarchivedTasks(bot.id, '删除')
    db.prepare('DELETE FROM bots WHERE id = ?').run(bot.id)
    this.touchRevision()
  }

  copyOrganization(input: CopyOrganizationInput): OrganizationView {
    const db = requireDb(this.db)
    const source = this.requireOrganization(input.organizationId)
    const name = requireText(input.name, '团队名称', 60)
    this.ensureUniqueOrganizationName(name)
    const chief = source.bots.find((bot) => bot.isChief)
    if (!chief) throw new Error('源团队缺少 Chief，数据不完整。')
    const members = source.bots.filter((bot) => !bot.isChief)
    const organizationId = `org-${randomUUID()}`
    const now = nowIso()
    const created = transaction<OrganizationView>(this.db, () => {
      db.prepare(
        `INSERT INTO organizations (id, name, description, is_default, created_at, updated_at)
         VALUES (?, ?, ?, 0, ?, ?)`
      ).run(organizationId, name, source.description, now, now)
      const clones = [chief, ...members]
      for (const bot of clones) {
        db.prepare(
          `INSERT INTO bots
            (id, name, initials, title, responsibilities, organization_id, is_chief, is_main, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`
        ).run(
          `bot-${randomUUID()}`,
          bot.name,
          bot.initials,
          bot.title,
          bot.responsibilities,
          organizationId,
          bot.isChief ? 1 : 0,
          now,
          now
        )
      }
      this.touchRevision()
      return this.requireOrganization(organizationId)
    })
    for (const bot of created.bots) this.ensureOfficialAppRegistration(bot.id)
    return created
  }

  deleteOrganization(input: DeleteOrganizationInput): void {
    const db = requireDb(this.db)
    const organization = this.requireOrganization(input.organizationId)
    db.prepare('DELETE FROM bots WHERE organization_id = ?').run(organization.id)
    // organizations 上的外键级联清掉任务、任务消息、事件、归档与会话。
    db.prepare('DELETE FROM organizations WHERE id = ?').run(organization.id)
    this.touchRevision()
  }

  /* --------------------------- 任务 / 消息 / 归档 --------------------------- */

  listTasks(): TaskRecord[] {
    const rows = requireDb(this.db)
      .prepare('SELECT * FROM tasks ORDER BY created_at DESC')
      .all() as unknown as TaskRow[]
    return rows.map(rowToTask)
  }

  getTask(taskId: string): TaskRecord | null {
    const row = requireDb(this.db)
      .prepare('SELECT * FROM tasks WHERE id = ?')
      .get(taskId) as TaskRow | undefined
    return row ? rowToTask(row) : null
  }

  getTaskByConversation(conversationId: string): TaskRecord | null {
    const row = requireDb(this.db)
      .prepare('SELECT * FROM tasks WHERE conversation_id = ?')
      .get(conversationId) as TaskRow | undefined
    return row ? rowToTask(row) : null
  }

  createTask(input: CreateTaskRecordInput): TaskRecord {
    const db = requireDb(this.db)
    const organization = this.requireOrganization(input.organizationId)
    const executor = this.requireBot(input.executorBotId)
    if (executor.organizationId !== organization.id) {
      throw new Error('任务执行者必须属于任务所在团队。')
    }
    if (input.dispatcherKind === 'bot') {
      if (!input.dispatcherBotId) throw new Error('bot 派发的任务缺少派发者。')
      const dispatcher = this.requireBot(input.dispatcherBotId)
      if (dispatcher.organizationId !== organization.id) {
        throw new Error('任务派发者必须属于任务所在团队。')
      }
    }

    const id = input.id?.trim() || `task-${randomUUID()}`
    const now = nowIso()
    db.prepare(
      `INSERT INTO tasks
        (id, organization_id, parent_task_id, dispatcher_kind, dispatcher_bot_id,
         dispatcher_name, executor_bot_id, executor_name, title, instructions, status,
         conversation_id, session_file, archive_id, created_at, updated_at, reported_at, archived_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'dispatched', ?, NULL, NULL, ?, ?, NULL, NULL)`
    ).run(
      id,
      organization.id,
      input.parentTaskId,
      input.dispatcherKind,
      input.dispatcherBotId,
      requireText(input.dispatcherName, '派发者名称', 80),
      executor.id,
      executor.name,
      requireText(input.title, '任务标题', 120),
      optionalText(input.instructions, '任务说明', 8000),
      input.conversationId,
      now,
      now
    )
    this.touchRevision()
    return this.requireTask(id)
  }

  updateTask(taskId: string, patch: TaskRecordPatch): TaskRecord {
    const db = requireDb(this.db)
    const current = this.requireTask(taskId)
    const fields: string[] = []
    const values: Array<string | null> = []
    const push = (field: string, value: string | null): void => {
      fields.push(`${field} = ?`)
      values.push(value)
    }
    if (patch.status !== undefined) push('status', patch.status)
    if (patch.sessionFile !== undefined) push('session_file', patch.sessionFile)
    if (patch.archiveId !== undefined) push('archive_id', patch.archiveId)
    if (patch.reportedAt !== undefined) push('reported_at', patch.reportedAt)
    if (patch.archivedAt !== undefined) push('archived_at', patch.archivedAt)
    if (patch.title !== undefined) {
      push('title', requireText(patch.title, '任务标题', 120))
    }
    if (patch.instructions !== undefined) {
      push('instructions', optionalText(patch.instructions, '任务说明', 8000))
    }
    if (fields.length === 0) return current
    fields.push('updated_at = ?')
    values.push(nowIso())
    db.prepare(`UPDATE tasks SET ${fields.join(', ')} WHERE id = ?`).run(...values, taskId)
    this.touchRevision()
    return this.requireTask(taskId)
  }

  deleteTask(taskId: string): void {
    const db = requireDb(this.db)
    const task = this.requireTask(taskId)
    // task_messages / task_events / archives 由外键级联删除；对话索引需要手动清理。
    db.prepare('DELETE FROM conversations WHERE id = ?').run(task.conversationId)
    db.prepare('DELETE FROM tasks WHERE id = ?').run(taskId)
    this.touchRevision()
  }

  listTaskMessages(taskId: string): ChatMessage[] {
    const rows = requireDb(this.db)
      .prepare('SELECT * FROM task_messages WHERE task_id = ? ORDER BY created_at ASC, rowid ASC')
      .all(taskId) as unknown as TaskMessageRow[]
    return rows.map((row) => ({
      id: row.id,
      role: row.role,
      text: row.text,
      status: row.status,
      createdAt: row.created_at
    }))
  }

  upsertTaskMessage(taskId: string, message: ChatMessage): void {
    requireDb(this.db)
      .prepare(
        `INSERT INTO task_messages (id, task_id, role, text, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           text = excluded.text,
           status = excluded.status`
      )
      .run(
        message.id,
        taskId,
        message.role,
        message.text,
        message.status,
        message.createdAt
      )
  }

  addTaskEvent(input: CreateTaskEventInput): TaskEventView {
    const id = `task-event-${randomUUID()}`
    const createdAt = nowIso()
    requireDb(this.db)
      .prepare(
        `INSERT INTO task_events
          (id, task_id, organization_id, kind, message, dispatcher_conversation_id,
           dispatcher_name, executor_name, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        id,
        input.taskId,
        input.organizationId,
        input.kind,
        requireText(input.message, '任务事件说明', 4000),
        input.dispatcherConversationId,
        input.dispatcherName,
        input.executorName,
        createdAt
      )
    this.touchRevision()
    return {
      id,
      taskId: input.taskId,
      organizationId: input.organizationId,
      kind: input.kind,
      message: input.message,
      dispatcherConversationId: input.dispatcherConversationId,
      dispatcherName: input.dispatcherName,
      executorName: input.executorName,
      createdAt
    }
  }

  listTaskEvents(limit = 80): TaskEventView[] {
    const rows = requireDb(this.db)
      .prepare('SELECT * FROM task_events ORDER BY created_at DESC LIMIT ?')
      .all(Math.max(1, Math.min(limit, 500))) as unknown as TaskEventRow[]
    return rows.map(rowToTaskEvent).reverse()
  }

  createArchive(input: CreateArchiveRecordInput): ArchiveRecord {
    const db = requireDb(this.db)
    const task = this.requireTask(input.taskId)
    if (task.archiveId) throw new Error('该任务已经归档。')
    const id = `archive-${randomUUID()}`
    const now = nowIso()
    db.prepare(
      `INSERT INTO archives
        (id, task_id, organization_id, title, summary, file_path,
         archived_by_user, archived_by_bot_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      id,
      task.id,
      task.organizationId,
      requireText(input.title, '归档标题', 160),
      optionalText(input.summary, '归档摘要', 2000),
      requireText(input.filePath, '归档文件路径', 1000),
      input.archivedByUserId ? 1 : 0,
      input.archivedByBotId,
      now
    )
    db.prepare('UPDATE tasks SET archive_id = ?, status = ?, archived_at = ?, updated_at = ? WHERE id = ?').run(
      id,
      'archived',
      now,
      now,
      task.id
    )
    this.touchRevision()
    return this.requireArchive(id)
  }

  getArchive(archiveId: string): ArchiveRecord | null {
    const row = requireDb(this.db)
      .prepare('SELECT * FROM archives WHERE id = ?')
      .get(archiveId) as ArchiveRow | undefined
    return row ? rowToArchive(row) : null
  }

  listArchives(): ArchiveRecord[] {
    const rows = requireDb(this.db)
      .prepare('SELECT * FROM archives ORDER BY created_at DESC')
      .all() as unknown as ArchiveRow[]
    return rows.map(rowToArchive)
  }

  upsertConversation(input: UpsertConversationInput): ConversationRecord {
    const db = requireDb(this.db)
    const now = nowIso()
    const existing = this.getConversation(input.id)
    if (existing) {
      if (existing.kind !== input.kind) {
        throw new Error('会话类型与已有记录不一致，无法更新。')
      }
      db.prepare('UPDATE conversations SET updated_at = ? WHERE id = ?').run(now, input.id)
      const updated = this.getConversation(input.id)
      if (!updated) throw new Error('更新会话记录失败。')
      return updated
    }
    db.prepare(
      `INSERT INTO conversations (id, kind, organization_id, session_file, created_at, updated_at)
       VALUES (?, ?, ?, NULL, ?, ?)`
    ).run(input.id, input.kind, input.organizationId, now, now)
    const created = this.getConversation(input.id)
    if (!created) throw new Error('创建会话记录失败。')
    return created
  }

  getConversation(conversationId: string): ConversationRecord | null {
    const row = requireDb(this.db)
      .prepare('SELECT * FROM conversations WHERE id = ?')
      .get(conversationId) as ConversationRow | undefined
    return row ? rowToConversation(row) : null
  }

  setConversationSessionFile(conversationId: string, sessionFile: string | null): void {
    const db = requireDb(this.db)
    const existing = this.getConversation(conversationId)
    if (!existing) throw new Error('会话不存在，无法写入会话文件路径。')
    db.prepare('UPDATE conversations SET session_file = ?, updated_at = ? WHERE id = ?').run(
      sessionFile,
      nowIso(),
      conversationId
    )
  }

  listConversationMessages(conversationId: string): ChatMessage[] {
    const rows = requireDb(this.db)
      .prepare(
        `SELECT * FROM conversation_messages
         WHERE conversation_id = ?
         ORDER BY created_at ASC, rowid ASC`
      )
      .all(conversationId) as unknown as TaskMessageRow[]
    return rows.map((row) => ({
      id: row.id,
      role: row.role,
      text: row.text,
      status: row.status,
      createdAt: row.created_at
    }))
  }

  upsertConversationMessage(conversationId: string, message: ChatMessage): void {
    if (message.status === 'streaming') return
    if (!this.getConversation(conversationId)) {
      throw new Error('会话不存在，无法写入消息。')
    }
    requireDb(this.db)
      .prepare(
        `INSERT INTO conversation_messages (id, conversation_id, role, text, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           text = excluded.text,
           status = excluded.status`
      )
      .run(
        message.id,
        conversationId,
        message.role,
        message.text,
        message.status,
        message.createdAt
      )
  }

  clearConversationMessages(conversationId: string): void {
    const db = requireDb(this.db)
    db.prepare('DELETE FROM conversation_messages WHERE conversation_id = ?').run(conversationId)
    db.prepare('DELETE FROM proposals WHERE conversation_id = ?').run(conversationId)
    const existing = this.getConversation(conversationId)
    if (existing) {
      db.prepare('UPDATE conversations SET updated_at = ? WHERE id = ?').run(nowIso(), conversationId)
    }
  }

  upsertProposal(record: ProposalRecord): void {
    requireDb(this.db)
      .prepare(
        `INSERT INTO proposals (
           id, conversation_id, kind, title, summary,
           changes_json, warnings_json, payload_json,
           status, created_at, resolved_at, result_text
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           conversation_id = excluded.conversation_id,
           kind = excluded.kind,
           title = excluded.title,
           summary = excluded.summary,
           changes_json = excluded.changes_json,
           warnings_json = excluded.warnings_json,
           payload_json = excluded.payload_json,
           status = excluded.status,
           created_at = excluded.created_at,
           resolved_at = excluded.resolved_at,
           result_text = excluded.result_text`
      )
      .run(
        record.id,
        record.conversationId,
        record.kind,
        record.title,
        record.summary,
        JSON.stringify(record.changes),
        JSON.stringify(record.warnings),
        record.payloadJson,
        record.status,
        record.createdAt,
        record.resolvedAt,
        record.resultText
      )
  }

  listProposals(conversationId?: string): ProposalRecord[] {
    const db = requireDb(this.db)
    const rows = (
      conversationId
        ? db
            .prepare(
              `SELECT * FROM proposals
               WHERE conversation_id = ?
               ORDER BY created_at ASC, rowid ASC`
            )
            .all(conversationId)
        : db
            .prepare('SELECT * FROM proposals ORDER BY created_at ASC, rowid ASC')
            .all()
    ) as unknown as ProposalRow[]
    return rows.map(rowToProposal)
  }

  getProposal(id: string): ProposalRecord | null {
    const row = requireDb(this.db)
      .prepare('SELECT * FROM proposals WHERE id = ?')
      .get(id) as ProposalRow | undefined
    return row ? rowToProposal(row) : null
  }

  clearProposals(conversationId: string): void {
    requireDb(this.db)
      .prepare('DELETE FROM proposals WHERE conversation_id = ?')
      .run(conversationId)
  }

  /* ------------------------------- 应用注册 ------------------------------- */

  listApps(): AppRecord[] {
    const rows = requireDb(this.db)
      .prepare('SELECT * FROM apps ORDER BY kind DESC, command ASC')
      .all() as unknown as AppRow[]
    return rows.map(rowToApp)
  }

  getApp(appId: string): AppRecord | null {
    const row = requireDb(this.db)
      .prepare('SELECT * FROM apps WHERE id = ?')
      .get(appId) as AppRow | undefined
    return row ? rowToApp(row) : null
  }

  getAppByCommand(command: string): AppRecord | null {
    const row = requireDb(this.db)
      .prepare('SELECT * FROM apps WHERE command = ?')
      .get(command) as AppRow | undefined
    return row ? rowToApp(row) : null
  }

  upsertApp(input: CreateAppInput): AppRecord {
    const db = requireDb(this.db)
    const command = (input.command ?? '').trim()
    if (!APP_COMMAND_PATTERN.test(command)) {
      throw new Error('应用命令名必须是 2–32 位小写字母、数字或短横线，且以字母开头。')
    }
    const kind = input.kind ?? 'custom'
    if (kind === 'official' && command !== OFFICIAL_RAYA_COMMAND) {
      throw new Error('官方内置命令名只能使用 raya。')
    }
    if (kind === 'custom' && command === OFFICIAL_RAYA_COMMAND) {
      throw new Error('raya 是官方内置命令名，自定义应用不能占用。')
    }
    const entry = (input.entry ?? '').trim()
    if (!entry || entry.length > 160 || /[\\/]|\.\./.test(entry)) {
      throw new Error('应用入口必须是已登记的入口标识，不能是任意文件路径。')
    }
    const name = requireText(input.name, '应用名称', 60)
    const description = requireText(input.description, '应用用途', 200)
    const version = (input.version ?? '1').trim() || '1'
    const now = nowIso()
    const id = input.id?.trim() || `app-${randomUUID()}`
    const existing = this.getApp(id)
    if (existing && existing.kind !== kind) {
      throw new Error('不能修改应用的内置 / 自定义类型。')
    }
    if (existing?.kind === 'official' && command !== existing.command) {
      throw new Error('官方内置应用的命令名不可修改。')
    }
    const commandOwner = this.getAppByCommand(command)
    if (commandOwner && commandOwner.id !== id) {
      throw new Error(`命令名「${command}」已被其他应用占用。`)
    }
    db.prepare(
      `INSERT INTO apps (id, command, name, description, kind, status, entry, version, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 'active', ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         command = excluded.command,
         name = excluded.name,
         description = excluded.description,
         entry = excluded.entry,
         version = excluded.version,
         updated_at = excluded.updated_at`
    ).run(id, command, name, description, kind, entry, version, now, now)
    const stored = this.getApp(id)
    if (!stored) throw new Error('保存应用失败。')
    return stored
  }

  deleteApp(appId: string): void {
    const app = this.getApp(appId)
    if (!app) throw new Error('要删除的应用不存在。')
    if (app.kind === 'official') throw new Error('官方内置应用不可删除。')
    transaction(this.db, () => {
      // 显式清空全部开通关系（含已撤销的历史行），再移除登记；
      // 外键级联只是兜底，不依赖它保证设置页删除语义。
      requireDb(this.db).prepare('DELETE FROM app_registrations WHERE app_id = ?').run(appId)
      requireDb(this.db).prepare('DELETE FROM apps WHERE id = ?').run(appId)
    })
    this.touchRevision()
  }

  listAppRegistrations(appId?: string): AppRegistrationRecord[] {
    const db = requireDb(this.db)
    const rows = (
      appId
        ? db.prepare('SELECT * FROM app_registrations WHERE app_id = ? ORDER BY bot_id ASC').all(appId)
        : db.prepare('SELECT * FROM app_registrations ORDER BY app_id ASC, bot_id ASC').all()
    ) as unknown as AppRegistrationRow[]
    return rows.map(rowToAppRegistration)
  }

  listEnabledAppsForBot(botId: string): AppRecord[] {
    const rows = requireDb(this.db)
      .prepare(
        `SELECT apps.* FROM apps
         JOIN app_registrations ON app_registrations.app_id = apps.id
         WHERE app_registrations.bot_id = ?
           AND app_registrations.status = 'active'
           AND apps.status = 'active'
         ORDER BY apps.kind DESC, apps.command ASC`
      )
      .all(botId) as unknown as AppRow[]
    return rows.map(rowToApp)
  }

  grantApp(appId: string, botId: string, grantedBy = 'system'): AppRegistrationRecord {
    const app = this.getApp(appId)
    if (!app) throw new Error('要开通的应用不存在。')
    if (app.status !== 'active') throw new Error('该应用已停用，不能开通。')
    if (!this.getBot(botId)) throw new Error('要开通应用的 bot 不存在。')
    const now = nowIso()
    requireDb(this.db)
      .prepare(
        `INSERT INTO app_registrations
           (app_id, bot_id, status, granted_at, granted_by, revoked_at, revoked_by)
         VALUES (?, ?, 'active', ?, ?, NULL, NULL)
         ON CONFLICT(app_id, bot_id) DO UPDATE SET
           status = 'active',
           granted_at = excluded.granted_at,
           granted_by = excluded.granted_by,
           revoked_at = NULL,
           revoked_by = NULL`
      )
      .run(app.id, botId, now, grantedBy)
    const registration = this.getAppRegistration(app.id, botId)
    if (!registration) throw new Error('保存应用注册关系失败。')
    return registration
  }

  revokeApp(appId: string, botId: string, revokedBy = 'system'): AppRegistrationRecord {
    if (!this.getApp(appId)) throw new Error('要取消注册的应用不存在。')
    if (!this.getBot(botId)) throw new Error('要取消注册的 bot 不存在。')
    const now = nowIso()
    requireDb(this.db)
      .prepare(
        `INSERT INTO app_registrations
           (app_id, bot_id, status, granted_at, granted_by, revoked_at, revoked_by)
         VALUES (?, ?, 'revoked', ?, ?, ?, ?)
         ON CONFLICT(app_id, bot_id) DO UPDATE SET
           status = 'revoked',
           revoked_at = excluded.revoked_at,
           revoked_by = excluded.revoked_by`
      )
      .run(appId, botId, now, revokedBy, now, revokedBy)
    const registration = this.getAppRegistration(appId, botId)
    if (!registration) throw new Error('保存应用注册关系失败。')
    return registration
  }

  private getAppRegistration(appId: string, botId: string): AppRegistrationRecord | null {
    const row = requireDb(this.db)
      .prepare('SELECT * FROM app_registrations WHERE app_id = ? AND bot_id = ?')
      .get(appId, botId) as AppRegistrationRow | undefined
    return row ? rowToAppRegistration(row) : null
  }

  private ensureOfficialAppRegistration(botId: string): void {
    requireDb(this.db)
      .prepare(
        `INSERT INTO app_registrations
           (app_id, bot_id, status, granted_at, granted_by, revoked_at, revoked_by)
         SELECT ?, ?, 'active', ?, 'system', NULL, NULL
         WHERE EXISTS (SELECT 1 FROM apps WHERE id = ?)
         ON CONFLICT(app_id, bot_id) DO NOTHING`
      )
      .run(OFFICIAL_RAYA_APP_ID, botId, nowIso(), OFFICIAL_RAYA_APP_ID)
  }

  private syncDefaultAppRegistrations(): void {
    const bots = requireDb(this.db).prepare('SELECT id FROM bots').all() as unknown as Array<{ id: string }>
    for (const bot of bots) this.ensureOfficialAppRegistration(bot.id)
  }

  private assembleOrganization(row: OrganizationRow): OrganizationView {
    return {
      ...rowToOrganization(row),
      bots: this.listBotsForOrganization(row.id)
    }
  }

  private listBotsForOrganization(organizationId: string): BotRecord[] {
    const rows = requireDb(this.db)
      .prepare(
        'SELECT * FROM bots WHERE organization_id = ? ORDER BY is_chief DESC, created_at ASC'
      )
      .all(organizationId) as unknown as BotRow[]
    return rows.map(rowToBot)
  }

  private requireBotsForOrganization(organizationId: string): BotRecord[] {
    const bots = this.listBotsForOrganization(organizationId)
    if (bots.length === 0) throw new Error('团队内没有 bot，数据不完整。')
    return bots
  }

  private requireBot(botId: string): BotRecord {
    const bot = this.getBot(botId)
    if (!bot) throw new Error('指定的 bot 不存在。')
    return bot
  }

  private requireTask(taskId: string): TaskRecord {
    const task = this.getTask(taskId)
    if (!task) throw new Error('指定的任务不存在。')
    return task
  }

  private requireArchive(archiveId: string): ArchiveRecord {
    const archive = this.getArchive(archiveId)
    if (!archive) throw new Error('指定的归档不存在。')
    return archive
  }

  private requireOrganization(organizationId: string): OrganizationView {
    const organization = this.getOrganization(organizationId)
    if (!organization) throw new Error('指定的团队不存在。')
    return organization
  }

  private ensureUniqueBotName(
    name: string,
    organizationId: string | null,
    excludeBotId: string | null
  ): void {
    if (!organizationId) return
    const row = requireDb(this.db)
      .prepare(
        `SELECT id FROM bots
         WHERE organization_id = ? AND name = ? AND (? IS NULL OR id <> ?)
         LIMIT 1`
      )
      .get(organizationId, name, excludeBotId, excludeBotId) as { id: string } | undefined
    if (row) throw new Error(`团队内已存在同名 bot：「${name}」。`)
  }

  private ensureUniqueOrganizationName(name: string, excludeId?: string): void {
    const row = requireDb(this.db)
      .prepare(
        `SELECT id FROM organizations
         WHERE name = ? AND (? IS NULL OR id <> ?)
         LIMIT 1`
      )
      .get(name, excludeId ?? null, excludeId ?? null) as { id: string } | undefined
    if (row) throw new Error(`已存在同名团队：「${name}」。`)
  }

  /** 未归档任务（进行中、已汇报未归档、失败未归档）阻止移动与删除成员。 */
  private ensureNoUnarchivedTasks(botId: string, action: string): void {
    const count = requireDb(this.db)
      .prepare(
        "SELECT COUNT(*) AS count FROM tasks WHERE executor_bot_id = ? AND status <> 'archived'"
      )
      .get(botId) as { count: number }
    if (count.count > 0) {
      throw new Error(
        `现在不能${action}这位成员：还有 ${count.count} 项未归档任务，请先处理或归档这些任务。`
      )
    }
  }

  private touchRevision(): void {
    this.revision += 1
  }
}

export function createOrganizationRepository(databasePath: string): OrganizationRepository {
  return new SqliteOrganizationRepository(databasePath)
}
