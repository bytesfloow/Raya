/**
 * Raya 持久化层：使用 Electron 自带 Node 的 `node:sqlite`（DatabaseSync）。
 *
 * 数据模型（见 shared/organization.ts）：
 * - organizations：团队（表名沿用，以免破坏已有数据库）；
 * - bots：bot，主键 + organization_id + is_chief + is_main；
 * - dispatch_edges：历史派发边表仍保留，自 user_version=3 起清空且不再写入。
 * - conversations / conversation_messages：Main bot 与 Chief 的会话索引和对话消息（user_version=4）。
 *   任务会话消息仍写在 task_messages，以免破坏已有任务持久化。
 * - proposals：Main bot 确认卡片（待确认与历史卡）随会话持久化（user_version=5）。
 *   从库恢复时只重建 UI 状态，绝不自动应用提议。
 *
 * 「每个团队有且仅有一个 Chief」由 `bots(organization_id) WHERE is_chief = 1`
 * 的唯一索引保证；「Main bot 不属于任何团队」由 CHECK 约束保证；
 * 「一个 bot 只能属于一个团队」由 organization_id 单列天然保证。
 */
import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import type { ChatKind, ChatMessage } from '../shared/chat'
import {
  APP_COMMAND_PATTERN,
  APP_DEV_BOT_ID,
  APP_DEV_BOT_INITIALS,
  APP_DEV_BOT_NAME,
  APP_DEV_BOT_RESPONSIBILITIES,
  APP_DEV_BOT_TITLE,
  OFFICIAL_RAYA_APP_ID,
  OFFICIAL_RAYA_COMMAND,
  OFFICIAL_RAYA_DESCRIPTION,
  OFFICIAL_RAYA_ENTRY,
  OFFICIAL_RAYA_NAME,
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
  DispatchEdgeRecord,
  MoveMemberInput,
  OrganizationRecord,
  OrganizationView,
  ProposalChange,
  ProposalKind,
  ProposalStatus,
  TaskEventKind,
  TaskEventView,
  TaskRecord,
  TaskStatus,
  UpdateBotInput,
  UpdateOrganizationInput
} from '../shared/organization'

const DRIVER = 'node:sqlite' as const
const DEFAULT_CURRENT_ORG_KEY = 'current_organization_id'

const DEFAULT_ORG_ID = 'org-minimal'
const DEFAULT_ORG_NAME = '最小团队'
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

interface TaskRow {
  id: string
  organization_id: string
  parent_task_id: string | null
  dispatcher_kind: 'user' | 'bot'
  dispatcher_bot_id: string | null
  dispatcher_name: string
  executor_bot_id: string | null
  executor_name: string
  title: string
  instructions: string
  status: TaskStatus
  conversation_id: string
  session_file: string | null
  archive_id: string | null
  created_at: string
  updated_at: string
  reported_at: string | null
  archived_at: string | null
}

interface TaskMessageRow {
  id: string
  task_id: string
  role: ChatMessage['role']
  text: string
  status: ChatMessage['status']
  created_at: string
}

interface TaskEventRow {
  id: string
  task_id: string
  organization_id: string
  kind: TaskEventKind
  message: string
  dispatcher_conversation_id: string
  dispatcher_name: string
  executor_name: string
  created_at: string
}

interface ArchiveRow {
  id: string
  task_id: string
  organization_id: string
  title: string
  summary: string
  file_path: string
  archived_by_user: number
  archived_by_bot_id: string | null
  created_at: string
}

interface ConversationRow {
  id: string
  kind: ChatKind
  organization_id: string | null
  session_file: string | null
  created_at: string
  updated_at: string
}

interface AppRow {
  id: string
  command: string
  name: string
  description: string
  kind: AppRecord['kind']
  status: AppRecord['status']
  entry: string
  version: string
  created_at: string
  updated_at: string
}

interface AppRegistrationRow {
  app_id: string
  bot_id: string
  status: AppRegistrationRecord['status']
  granted_at: string
  granted_by: string
  revoked_at: string | null
  revoked_by: string | null
}

interface ProposalRow {
  id: string
  conversation_id: string
  kind: ProposalKind
  title: string
  summary: string
  changes_json: string
  warnings_json: string
  payload_json: string
  status: ProposalStatus
  created_at: string
  resolved_at: string | null
  result_text: string | null
}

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

export interface ConversationRecord {
  id: string
  kind: ChatKind
  organizationId: string | null
  sessionFile: string | null
  createdAt: string
  updatedAt: string
}

export interface UpsertConversationInput {
  id: string
  kind: ChatKind
  organizationId: string | null
}

export interface ProposalRecord {
  id: string
  conversationId: string
  kind: ProposalKind
  title: string
  summary: string
  changes: ProposalChange[]
  warnings: string[]
  payloadJson: string
  status: ProposalStatus
  createdAt: string
  resolvedAt: string | null
  resultText: string | null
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

function rowToTask(row: TaskRow): TaskRecord {
  return {
    id: row.id,
    organizationId: row.organization_id,
    parentTaskId: row.parent_task_id,
    dispatcherKind: row.dispatcher_kind,
    dispatcherBotId: row.dispatcher_bot_id,
    dispatcherName: row.dispatcher_name,
    executorBotId: row.executor_bot_id,
    executorName: row.executor_name,
    title: row.title,
    instructions: row.instructions,
    status: row.status,
    conversationId: row.conversation_id,
    sessionFile: row.session_file,
    archiveId: row.archive_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    reportedAt: row.reported_at,
    archivedAt: row.archived_at
  }
}

function rowToTaskEvent(row: TaskEventRow): TaskEventView {
  return {
    id: row.id,
    taskId: row.task_id,
    organizationId: row.organization_id,
    kind: row.kind,
    message: row.message,
    dispatcherConversationId: row.dispatcher_conversation_id,
    dispatcherName: row.dispatcher_name,
    executorName: row.executor_name,
    createdAt: row.created_at
  }
}

function rowToArchive(row: ArchiveRow): ArchiveRecord {
  return {
    id: row.id,
    taskId: row.task_id,
    organizationId: row.organization_id,
    title: row.title,
    summary: row.summary,
    filePath: row.file_path,
    archivedByUserId: row.archived_by_user === 1,
    archivedByBotId: row.archived_by_bot_id,
    createdAt: row.created_at
  }
}

function parseJsonArray<T>(raw: string, _label: string): T[] {
  try {
    const value = JSON.parse(raw) as unknown
    return Array.isArray(value) ? (value as T[]) : []
  } catch {
    return []
  }
}

function rowToProposal(row: ProposalRow): ProposalRecord {
  return {
    id: row.id,
    conversationId: row.conversation_id,
    kind: row.kind,
    title: row.title,
    summary: row.summary,
    changes: parseJsonArray<ProposalChange>(row.changes_json, '确认卡片变更列表'),
    warnings: parseJsonArray<string>(row.warnings_json, '确认卡片提示'),
    payloadJson: row.payload_json,
    status: row.status,
    createdAt: row.created_at,
    resolvedAt: row.resolved_at,
    resultText: row.result_text
  }
}

function rowToApp(row: AppRow): AppRecord {
  return {
    id: row.id,
    command: row.command,
    name: row.name,
    description: row.description,
    kind: row.kind,
    status: row.status,
    entry: row.entry,
    version: row.version,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  }
}

function rowToAppRegistration(row: AppRegistrationRow): AppRegistrationRecord {
  return {
    appId: row.app_id,
    botId: row.bot_id,
    status: row.status,
    grantedAt: row.granted_at,
    grantedBy: row.granted_by,
    revokedAt: row.revoked_at,
    revokedBy: row.revoked_by
  }
}

function rowToConversation(row: ConversationRow): ConversationRecord {
  return {
    id: row.id,
    kind: row.kind,
    organizationId: row.organization_id,
    sessionFile: row.session_file,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  }
}

function describeSqliteError(error: unknown): string {
  if (!(error instanceof Error)) return String(error)
  const message = error.message
  if (message.includes('UNIQUE constraint failed: bots.organization_id')) {
    return '一个团队只能有一个 Chief，本次变更与现有数据冲突。'
  }
  if (message.includes('派发关系两端')) {
    return '派发关系两端的 bot 必须属于同一团队。'
  }
  if (message.includes('bot 仍有派发关系')) {
    return '该 bot 仍有历史派发关系，请先清除后再调整所属团队。'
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
    if (!org) throw new Error('要切换的团队不存在。')

    this.setAppStateValue(DEFAULT_CURRENT_ORG_KEY, organizationId)
    this.touchRevision()
  }

  getAppStateValue(key: string): string | null {
    const row = this.requireDb()
      .prepare('SELECT value FROM app_state WHERE key = ?')
      .get(key) as { value: string } | undefined
    return row ? row.value : null
  }

  setAppStateValue(key: string, value: string): void {
    this.requireDb()
      .prepare(
        `INSERT INTO app_state (key, value) VALUES (?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`
      )
      .run(key, value)
  }

  getSnapshotBase(): SnapshotBase {
    const db = this.requireDb()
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
    const db = this.requireDb()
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
    const db = this.requireDb()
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
        this.ensureBotHasNoEdges(current.id)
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
    const db = this.requireDb()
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
    const db = this.requireDb()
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

    const created = this.transaction<OrganizationView>(() => {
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
        this.ensureBotHasNoEdges(member.id)
        db.prepare(
          'UPDATE bots SET organization_id = ?, is_chief = 0, updated_at = ? WHERE id = ?'
        ).run(organizationId, now, member.id)
      }

      if ((input.dispatchEdges ?? []).length > 0) {
        throw new Error('已不再支持配置成员之间的派发边。团队内只有 Chief 可以向其他成员派发。')
      }

      this.setCurrentOrganization(organizationId)
      this.touchRevision()
      return this.requireOrganization(organizationId)
    })
    for (const bot of created.bots) this.ensureOfficialAppRegistration(bot.id)
    return created
  }

  updateOrganization(input: UpdateOrganizationInput): OrganizationView {
    const db = this.requireDb()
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

    if ((input.addDispatchEdges ?? []).length > 0 || (input.removeDispatchEdges ?? []).length > 0) {
      throw new Error('已不再支持配置成员之间的派发边。团队内只有 Chief 可以向其他成员派发。')
    }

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
      this.ensureBotHasNoEdges(bot.id)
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
    return this.transaction<OrganizationView>(() => {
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

      db.prepare(
        'UPDATE organizations SET name = ?, description = ?, updated_at = ? WHERE id = ?'
      ).run(nextName, nextDescription, now, organization.id)

      this.touchRevision()
      return this.requireOrganization(organization.id)
    })
  }

  moveMember(input: MoveMemberInput): BotRecord {
    const db = this.requireDb()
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
    const db = this.requireDb()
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
    const db = this.requireDb()
    const bot = this.requireBot(input.botId)
    if (bot.isMain) throw new Error('Main bot 不能删除。')
    if (bot.id === APP_DEV_BOT_ID) throw new Error('不能删除「应用开发」系统 bot。')
    if (bot.isChief) throw new Error(`「${bot.name}」是 Chief，不能单独删除；请删除整个团队。`)
    this.ensureNoUnarchivedTasks(bot.id, '删除')
    db.prepare('DELETE FROM bots WHERE id = ?').run(bot.id)
    this.touchRevision()
  }

  copyOrganization(input: CopyOrganizationInput): OrganizationView {
    const db = this.requireDb()
    const source = this.requireOrganization(input.organizationId)
    const name = requireText(input.name, '团队名称', 60)
    this.ensureUniqueOrganizationName(name)
    const chief = source.bots.find((bot) => bot.isChief)
    if (!chief) throw new Error('源团队缺少 Chief，数据不完整。')
    const members = source.bots.filter((bot) => !bot.isChief)
    const organizationId = `org-${randomUUID()}`
    const now = nowIso()
    const created = this.transaction<OrganizationView>(() => {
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
    const db = this.requireDb()
    const organization = this.requireOrganization(input.organizationId)
    db.prepare('DELETE FROM bots WHERE organization_id = ?').run(organization.id)
    // organizations 上的外键级联清掉任务、任务消息、事件、归档、会话与派发边。
    db.prepare('DELETE FROM organizations WHERE id = ?').run(organization.id)
    this.touchRevision()
  }

  /* --------------------------- 任务 / 消息 / 归档 --------------------------- */

  listTasks(): TaskRecord[] {
    const rows = this.requireDb()
      .prepare('SELECT * FROM tasks ORDER BY created_at DESC')
      .all() as unknown as TaskRow[]
    return rows.map(rowToTask)
  }

  getTask(taskId: string): TaskRecord | null {
    const row = this.requireDb()
      .prepare('SELECT * FROM tasks WHERE id = ?')
      .get(taskId) as TaskRow | undefined
    return row ? rowToTask(row) : null
  }

  getTaskByConversation(conversationId: string): TaskRecord | null {
    const row = this.requireDb()
      .prepare('SELECT * FROM tasks WHERE conversation_id = ?')
      .get(conversationId) as TaskRow | undefined
    return row ? rowToTask(row) : null
  }

  createTask(input: CreateTaskRecordInput): TaskRecord {
    const db = this.requireDb()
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
    const db = this.requireDb()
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
    const db = this.requireDb()
    const task = this.requireTask(taskId)
    // task_messages / task_events / archives 由外键级联删除；对话索引需要手动清理。
    db.prepare('DELETE FROM conversations WHERE id = ?').run(task.conversationId)
    db.prepare('DELETE FROM tasks WHERE id = ?').run(taskId)
    this.touchRevision()
  }

  listTaskMessages(taskId: string): ChatMessage[] {
    const rows = this.requireDb()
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
    this.requireDb()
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
    this.requireDb()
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
    const rows = this.requireDb()
      .prepare('SELECT * FROM task_events ORDER BY created_at DESC LIMIT ?')
      .all(Math.max(1, Math.min(limit, 500))) as unknown as TaskEventRow[]
    return rows.map(rowToTaskEvent).reverse()
  }

  createArchive(input: CreateArchiveRecordInput): ArchiveRecord {
    const db = this.requireDb()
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
    const row = this.requireDb()
      .prepare('SELECT * FROM archives WHERE id = ?')
      .get(archiveId) as ArchiveRow | undefined
    return row ? rowToArchive(row) : null
  }

  listArchives(): ArchiveRecord[] {
    const rows = this.requireDb()
      .prepare('SELECT * FROM archives ORDER BY created_at DESC')
      .all() as unknown as ArchiveRow[]
    return rows.map(rowToArchive)
  }

  upsertConversation(input: UpsertConversationInput): ConversationRecord {
    const db = this.requireDb()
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
    const row = this.requireDb()
      .prepare('SELECT * FROM conversations WHERE id = ?')
      .get(conversationId) as ConversationRow | undefined
    return row ? rowToConversation(row) : null
  }

  setConversationSessionFile(conversationId: string, sessionFile: string | null): void {
    const db = this.requireDb()
    const existing = this.getConversation(conversationId)
    if (!existing) throw new Error('会话不存在，无法写入会话文件路径。')
    db.prepare('UPDATE conversations SET session_file = ?, updated_at = ? WHERE id = ?').run(
      sessionFile,
      nowIso(),
      conversationId
    )
  }

  listConversationMessages(conversationId: string): ChatMessage[] {
    const rows = this.requireDb()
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
    this.requireDb()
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
    const db = this.requireDb()
    db.prepare('DELETE FROM conversation_messages WHERE conversation_id = ?').run(conversationId)
    db.prepare('DELETE FROM proposals WHERE conversation_id = ?').run(conversationId)
    const existing = this.getConversation(conversationId)
    if (existing) {
      db.prepare('UPDATE conversations SET updated_at = ? WHERE id = ?').run(nowIso(), conversationId)
    }
  }

  upsertProposal(record: ProposalRecord): void {
    this.requireDb()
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
    const db = this.requireDb()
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
    const row = this.requireDb()
      .prepare('SELECT * FROM proposals WHERE id = ?')
      .get(id) as ProposalRow | undefined
    return row ? rowToProposal(row) : null
  }

  clearProposals(conversationId: string): void {
    this.requireDb()
      .prepare('DELETE FROM proposals WHERE conversation_id = ?')
      .run(conversationId)
  }

  /* ------------------------------- 应用注册 ------------------------------- */

  listApps(): AppRecord[] {
    const rows = this.requireDb()
      .prepare('SELECT * FROM apps ORDER BY kind DESC, command ASC')
      .all() as unknown as AppRow[]
    return rows.map(rowToApp)
  }

  getApp(appId: string): AppRecord | null {
    const row = this.requireDb()
      .prepare('SELECT * FROM apps WHERE id = ?')
      .get(appId) as AppRow | undefined
    return row ? rowToApp(row) : null
  }

  getAppByCommand(command: string): AppRecord | null {
    const row = this.requireDb()
      .prepare('SELECT * FROM apps WHERE command = ?')
      .get(command) as AppRow | undefined
    return row ? rowToApp(row) : null
  }

  upsertApp(input: CreateAppInput): AppRecord {
    const db = this.requireDb()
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
    this.transaction(() => {
      // 显式清空全部开通关系（含已撤销的历史行），再移除登记；
      // 外键级联只是兜底，不依赖它保证设置页删除语义。
      this.requireDb().prepare('DELETE FROM app_registrations WHERE app_id = ?').run(appId)
      this.requireDb().prepare('DELETE FROM apps WHERE id = ?').run(appId)
    })
    this.touchRevision()
  }

  listAppRegistrations(appId?: string): AppRegistrationRecord[] {
    const db = this.requireDb()
    const rows = (
      appId
        ? db.prepare('SELECT * FROM app_registrations WHERE app_id = ? ORDER BY bot_id ASC').all(appId)
        : db.prepare('SELECT * FROM app_registrations ORDER BY app_id ASC, bot_id ASC').all()
    ) as unknown as AppRegistrationRow[]
    return rows.map(rowToAppRegistration)
  }

  listEnabledAppsForBot(botId: string): AppRecord[] {
    const rows = this.requireDb()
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
    this.requireDb()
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
    this.requireDb()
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
    const row = this.requireDb()
      .prepare('SELECT * FROM app_registrations WHERE app_id = ? AND bot_id = ?')
      .get(appId, botId) as AppRegistrationRow | undefined
    return row ? rowToAppRegistration(row) : null
  }

  private ensureOfficialAppRegistration(botId: string): void {
    this.requireDb()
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
    const bots = this.requireDb().prepare('SELECT id FROM bots').all() as unknown as Array<{ id: string }>
    for (const bot of bots) this.ensureOfficialAppRegistration(bot.id)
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

      CREATE TABLE IF NOT EXISTS tasks (
        id TEXT PRIMARY KEY,
        organization_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
        parent_task_id TEXT REFERENCES tasks(id) ON DELETE SET NULL,
        dispatcher_kind TEXT NOT NULL CHECK (dispatcher_kind IN ('user', 'bot')),
        dispatcher_bot_id TEXT REFERENCES bots(id) ON DELETE SET NULL,
        dispatcher_name TEXT NOT NULL,
        executor_bot_id TEXT REFERENCES bots(id) ON DELETE SET NULL,
        executor_name TEXT NOT NULL,
        title TEXT NOT NULL,
        instructions TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'dispatched'
          CHECK (status IN ('dispatched', 'working', 'reported', 'archived', 'failed')),
        conversation_id TEXT NOT NULL UNIQUE,
        session_file TEXT,
        archive_id TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        reported_at TEXT,
        archived_at TEXT,
        CHECK (dispatcher_kind = 'user' OR dispatcher_bot_id IS NOT NULL)
      );

      CREATE INDEX IF NOT EXISTS ix_tasks_org_created ON tasks(organization_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS ix_tasks_dispatcher ON tasks(dispatcher_bot_id, created_at DESC);

      CREATE TABLE IF NOT EXISTS task_messages (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        role TEXT NOT NULL,
        text TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS ix_task_messages_task ON task_messages(task_id, created_at ASC);

      CREATE TABLE IF NOT EXISTS task_events (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        organization_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
        kind TEXT NOT NULL,
        message TEXT NOT NULL,
        dispatcher_conversation_id TEXT NOT NULL,
        dispatcher_name TEXT NOT NULL,
        executor_name TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS ix_task_events_created ON task_events(created_at DESC);
      CREATE INDEX IF NOT EXISTS ix_task_events_dispatcher
        ON task_events(dispatcher_conversation_id, created_at DESC);

      CREATE TABLE IF NOT EXISTS archives (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL UNIQUE REFERENCES tasks(id) ON DELETE CASCADE,
        organization_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
        title TEXT NOT NULL,
        summary TEXT NOT NULL DEFAULT '',
        file_path TEXT NOT NULL,
        archived_by_user INTEGER NOT NULL DEFAULT 0 CHECK (archived_by_user IN (0, 1)),
        archived_by_bot_id TEXT REFERENCES bots(id) ON DELETE SET NULL,
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS ix_archives_created ON archives(created_at DESC);

      CREATE TABLE IF NOT EXISTS conversations (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL CHECK (kind IN ('main', 'app_dev', 'chief', 'task')),
        organization_id TEXT REFERENCES organizations(id) ON DELETE CASCADE,
        session_file TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        CHECK (
          (kind IN ('main', 'app_dev') AND organization_id IS NULL)
          OR (kind IN ('chief', 'task') AND organization_id IS NOT NULL)
        )
      );

      CREATE INDEX IF NOT EXISTS ix_conversations_org ON conversations(organization_id, updated_at DESC);

      CREATE TABLE IF NOT EXISTS conversation_messages (
        id TEXT PRIMARY KEY,
        conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
        role TEXT NOT NULL,
        text TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS ix_conversation_messages_conv
        ON conversation_messages(conversation_id, created_at ASC);

      CREATE TABLE IF NOT EXISTS proposals (
        id TEXT PRIMARY KEY,
        conversation_id TEXT NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN (
          'create_bot', 'update_bot', 'delete_bot',
          'create_organization', 'update_organization',
          'move_member', 'copy_member', 'delete_member',
          'copy_organization', 'delete_organization', 'model_settings',
          'grant_app', 'revoke_app', 'create_app', 'update_app'
        )),
        title TEXT NOT NULL,
        summary TEXT NOT NULL,
        changes_json TEXT NOT NULL,
        warnings_json TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN (
          'pending', 'applied', 'rejected', 'failed', 'cancelled'
        )),
        created_at TEXT NOT NULL,
        resolved_at TEXT,
        result_text TEXT
      );

      CREATE INDEX IF NOT EXISTS ix_proposals_conv
        ON proposals(conversation_id, created_at ASC);

      CREATE TABLE IF NOT EXISTS apps (
        id TEXT PRIMARY KEY,
        command TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        kind TEXT NOT NULL CHECK (kind IN ('official', 'custom')),
        status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled')),
        entry TEXT NOT NULL,
        version TEXT NOT NULL DEFAULT '1',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS app_registrations (
        app_id TEXT NOT NULL REFERENCES apps(id) ON DELETE CASCADE,
        bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
        status TEXT NOT NULL CHECK (status IN ('active', 'revoked')),
        granted_at TEXT NOT NULL,
        granted_by TEXT NOT NULL,
        revoked_at TEXT,
        revoked_by TEXT,
        PRIMARY KEY (app_id, bot_id)
      );

      CREATE INDEX IF NOT EXISTS ix_app_registrations_bot
        ON app_registrations(bot_id, status);
    `)

    this.migrateDispatchModel()
    this.migrateConversationPersistence()
    this.migrateProposalPersistence()
    this.migrateModelSettingsKind()
    this.migrateAppRegistry()
    this.migrateAppDevConversation()
    this.migrateAppBindingProposals()
    this.seedOfficialApp()
  }

  /** 为系统「应用开发」会话增加 app_dev 类型；保留既有会话与消息。 */
  private migrateAppDevConversation(): void {
    const db = this.requireDb()
    const version = Number(
      (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version ?? 0
    )
    if (version >= 9) return
    db.exec('PRAGMA foreign_keys = OFF;')
    try {
      db.exec(`
        BEGIN IMMEDIATE;
        DROP TABLE IF EXISTS conversations_next;
        CREATE TABLE conversations_next (
          id TEXT PRIMARY KEY,
          kind TEXT NOT NULL CHECK (kind IN ('main', 'app_dev', 'chief', 'task')),
          organization_id TEXT REFERENCES organizations(id) ON DELETE CASCADE,
          session_file TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          CHECK (
            (kind IN ('main', 'app_dev') AND organization_id IS NULL)
            OR (kind IN ('chief', 'task') AND organization_id IS NOT NULL)
          )
        );
        INSERT OR REPLACE INTO conversations_next SELECT * FROM conversations;
        DROP TABLE conversations;
        ALTER TABLE conversations_next RENAME TO conversations;
        CREATE INDEX IF NOT EXISTS ix_conversations_org
          ON conversations(organization_id, updated_at DESC);
        PRAGMA user_version = 9;
        COMMIT;
      `)
    } catch (error) {
      try {
        db.exec('ROLLBACK;')
      } catch {
        // 保留原始错误。
      }
      throw error
    } finally {
      db.exec('PRAGMA foreign_keys = ON;')
    }
  }

  /** 确认卡片增加 create_app / update_app；重建表并保留全部历史卡片。 */
  private migrateAppBindingProposals(): void {
    const db = this.requireDb()
    const version = Number(
      (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version ?? 0
    )
    if (version >= 10) return
    this.rebuildProposalsTable(10)
  }

  /** 确认卡片枚举增加 model_settings；重建表并把既有卡片原样复制过来。 */
  private migrateModelSettingsKind(): void {
    const version = Number(
      (this.requireDb().prepare('PRAGMA user_version').get() as { user_version: number }).user_version ?? 0
    )
    if (version >= 7) return
    this.rebuildProposalsTable()
  }

  /** 清空历史派发边，并把默认「最小组织」更名为「最小团队」。 */
  private migrateDispatchModel(): void {
    const db = this.requireDb()
    const versionRow = db.prepare('PRAGMA user_version').get() as { user_version: number }
    const version = Number(versionRow.user_version ?? 0)
    if (version >= 3) return

    db.exec('DELETE FROM dispatch_edges;')
    const now = nowIso()
    db.prepare(
      'UPDATE organizations SET name = ?, updated_at = ? WHERE id = ? AND name = ?'
    ).run(DEFAULT_ORG_NAME, now, DEFAULT_ORG_ID, '最小组织')
    db.prepare(
      'UPDATE bots SET responsibilities = ?, updated_at = ? WHERE id = ? AND responsibilities = ?'
    ).run(
      '管理 Raya 的团队、bot 与系统配置；不承担团队内的日常任务执行。',
      now,
      MAIN_BOT_ID,
      '管理 Raya 的组织、bot 与系统配置；不承担组织内的日常任务执行。'
    )
    db.exec('PRAGMA user_version = 3;')
  }

  /** 为 Main bot / Chief 增加会话与消息表，不改动已有 task_messages。 */
  private migrateConversationPersistence(): void {
    const db = this.requireDb()
    const versionRow = db.prepare('PRAGMA user_version').get() as { user_version: number }
    const version = Number(versionRow.user_version ?? 0)
    if (version >= 4) return
    db.exec('PRAGMA user_version = 4;')
  }

  /**
   * 确认卡片持久化，并为成员 / 团队管理扩展 kind 枚举。
   * SQLite 不能 ALTER CHECK，重建 proposals 表并原样复制既有卡片。
   */
  private migrateProposalPersistence(): void {
    const db = this.requireDb()
    const versionRow = db.prepare('PRAGMA user_version').get() as { user_version: number }
    const version = Number(versionRow.user_version ?? 0)
    if (version >= 5) return
    db.exec('PRAGMA user_version = 5;')
    this.rebuildProposalsTable()
  }

  private rebuildProposalsTable(targetVersion = 7): void {
    const db = this.requireDb()
    db.exec(`
      DROP TABLE IF EXISTS proposals_next;
      CREATE TABLE proposals_next (
        id TEXT PRIMARY KEY,
        conversation_id TEXT NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN (
          'create_bot', 'update_bot', 'delete_bot',
          'create_organization', 'update_organization',
          'move_member', 'copy_member', 'delete_member',
          'copy_organization', 'delete_organization', 'model_settings',
          'grant_app', 'revoke_app', 'create_app', 'update_app'
        )),
        title TEXT NOT NULL,
        summary TEXT NOT NULL,
        changes_json TEXT NOT NULL,
        warnings_json TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN (
          'pending', 'applied', 'rejected', 'failed', 'cancelled'
        )),
        created_at TEXT NOT NULL,
        resolved_at TEXT,
        result_text TEXT
      );
      INSERT OR REPLACE INTO proposals_next SELECT * FROM proposals;
      DROP TABLE proposals;
      ALTER TABLE proposals_next RENAME TO proposals;
      CREATE INDEX IF NOT EXISTS ix_proposals_conv
        ON proposals(conversation_id, created_at ASC);
      PRAGMA user_version = ${targetVersion};
    `)
  }

  /**
   * 应用注册表迁移（user_version=8）：为既有库补上 grant_app / revoke_app
   * 确认类型，并保证官方 raya 应用存在。注册关系在 seed 后按 bot 补齐。
   */
  private migrateAppRegistry(): void {
    const db = this.requireDb()
    const version = Number(
      (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version ?? 0
    )
    if (version >= 8) return
    this.rebuildProposalsTable(8)
    db.exec(`
      CREATE TABLE IF NOT EXISTS apps (
        id TEXT PRIMARY KEY,
        command TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        kind TEXT NOT NULL CHECK (kind IN ('official', 'custom')),
        status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled')),
        entry TEXT NOT NULL,
        version TEXT NOT NULL DEFAULT '1',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS app_registrations (
        app_id TEXT NOT NULL REFERENCES apps(id) ON DELETE CASCADE,
        bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
        status TEXT NOT NULL CHECK (status IN ('active', 'revoked')),
        granted_at TEXT NOT NULL,
        granted_by TEXT NOT NULL,
        revoked_at TEXT,
        revoked_by TEXT,
        PRIMARY KEY (app_id, bot_id)
      );
      CREATE INDEX IF NOT EXISTS ix_app_registrations_bot
        ON app_registrations(bot_id, status);
    `)
  }

  /** 官方 raya 是内置系统应用：存在即更新元数据，不允许删除。 */
  private seedOfficialApp(): void {
    const now = nowIso()
    this.requireDb()
      .prepare(
        `INSERT INTO apps
           (id, command, name, description, kind, status, entry, version, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'official', 'active', ?, '1', ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           command = excluded.command,
           name = excluded.name,
           description = excluded.description,
           entry = excluded.entry,
           updated_at = excluded.updated_at`
      )
      .run(
        OFFICIAL_RAYA_APP_ID,
        OFFICIAL_RAYA_COMMAND,
        OFFICIAL_RAYA_NAME,
        OFFICIAL_RAYA_DESCRIPTION,
        OFFICIAL_RAYA_ENTRY,
        now,
        now
      )
  }

  private seedIfNeeded(): void {
    const db = this.requireDb()
    const now = nowIso()
    const mainCount = db
      .prepare('SELECT COUNT(*) AS count FROM bots WHERE is_main = 1')
      .get() as { count: number }
    if (mainCount.count === 0) {
      db.prepare(
        `INSERT INTO bots
          (id, name, initials, title, responsibilities, organization_id, is_chief, is_main, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, NULL, 0, 1, ?, ?)`
      ).run(
        MAIN_BOT_ID,
        'Main bot',
        'MB',
        '系统管理',
        '管理 Raya 的团队、bot 与系统配置；不承担团队内的日常任务执行。',
        now,
        now
      )
    }

    // 「应用开发」是稳定系统 bot，不属于任何团队；存在即保持，不复制团队时也不复制它。
    db.prepare(
      `INSERT INTO bots
        (id, name, initials, title, responsibilities, organization_id, is_chief, is_main, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, NULL, 0, 0, ?, ?)
       ON CONFLICT(id) DO NOTHING`
    ).run(
      APP_DEV_BOT_ID,
      APP_DEV_BOT_NAME,
      APP_DEV_BOT_INITIALS,
      APP_DEV_BOT_TITLE,
      APP_DEV_BOT_RESPONSIBILITIES,
      now,
      now
    )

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
    const row = this.requireDb()
      .prepare(
        `SELECT id FROM bots
         WHERE organization_id = ? AND name = ? AND (? IS NULL OR id <> ?)
         LIMIT 1`
      )
      .get(organizationId, name, excludeBotId, excludeBotId) as { id: string } | undefined
    if (row) throw new Error(`团队内已存在同名 bot：「${name}」。`)
  }

  private ensureUniqueOrganizationName(name: string, excludeId?: string): void {
    const row = this.requireDb()
      .prepare(
        `SELECT id FROM organizations
         WHERE name = ? AND (? IS NULL OR id <> ?)
         LIMIT 1`
      )
      .get(name, excludeId ?? null, excludeId ?? null) as { id: string } | undefined
    if (row) throw new Error(`已存在同名团队：「${name}」。`)
  }

  private ensureBotHasNoEdges(botId: string): void {
    const row = this.requireDb()
      .prepare(
        'SELECT id FROM dispatch_edges WHERE from_bot_id = ? OR to_bot_id = ? LIMIT 1'
      )
      .get(botId, botId) as { id: string } | undefined
    if (row) throw new Error('该 bot 仍有关联的历史派发关系，请先清除后再调整。')
  }

  /** 未归档任务（进行中、已汇报未归档、失败未归档）阻止移动与删除成员。 */
  private ensureNoUnarchivedTasks(botId: string, action: string): void {
    const count = this.requireDb()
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
