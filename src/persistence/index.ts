/**
 * 持久化门面：连接、revision 与事务留在这里，SQL 按聚合根分散到各 store。
 * 事务不下沉是因为 SQLite 不支持嵌套 BEGIN：跨表写入必须由同一个事务包住。
 */
import { accessSync, closeSync, constants, openSync, readSync, statSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import type { ChatMessage } from '../shared/chat'
import type {
  ArchiveRecord, BotRecord, CopyMemberInput, CopyOrganizationInput, CreateBotInput,
  CreateOrganizationInput, DeleteBotInput, DeleteMemberInput, DeleteOrganizationInput,
  MoveMemberInput, OrganizationView, SessionEventView, SessionRecord, UpdateBotInput,
  UpdateOrganizationInput
} from '../shared/organization'
import { DEFAULT_CURRENT_ORG_KEY, DRIVER, describeSqliteError, requireDb, transaction } from './db'
import * as appState from './app-state-store'
import * as conversations from './conversation-store'
import * as orgs from './organization-store'
import * as skills from './skill-store'
import * as sessions from './session-store'
import * as tools from './tool-store'
import type {
  CreateArchiveRecordInput, CreateSessionEventInput, CreateSessionRecordInput,
  OrganizationRepository, PersistenceOpenResult, SessionRecordPatch, SkillGrantRecord,
  SnapshotBase, ToolGrantRecord, UpsertConversationInput
} from './repository'
import type { ConversationRecord } from './rows'
import { initializeDatabase } from './schema'

export { SCHEMA_VERSION } from './schema'
export { DRIVER } from './db'
export { nowIso } from './db'
export type {
  CreateArchiveRecordInput, CreateSessionEventInput, CreateSessionRecordInput,
  OrganizationRepository, PersistenceOpenResult, SessionRecordPatch, SkillGrantRecord,
  SnapshotBase, ToolGrantRecord, UpsertConversationInput
} from './repository'
export type { ConversationRecord }

class SqliteOrganizationRepository implements OrganizationRepository {
  readonly driver = DRIVER
  readonly databasePath: string

  private db: DatabaseSync | null = null
  private revision = 1
  private openResult: PersistenceOpenResult

  constructor(databasePath: string) {
    this.databasePath = databasePath
    this.openResult = { status: 'error', driver: DRIVER, databasePath, message: '数据库尚未打开。' }
  }

  async open(): Promise<PersistenceOpenResult> {
    try {
      // 先看文件本身，再让 SQLite 动它：损坏/只读的文件不能被本程序写过。
      assertSqliteFileUsable(this.databasePath)
      const db = new DatabaseSync(this.databasePath)
      this.db = db
      db.exec('PRAGMA foreign_keys = ON;')
      db.exec('PRAGMA journal_mode = WAL;')
      db.exec('PRAGMA busy_timeout = 5000;')
      initializeDatabase(db, this.databasePath)
      this.openResult = { status: 'ready', driver: DRIVER, databasePath: this.databasePath,
        message: `SQLite 已就绪：${this.databasePath}` }
      return this.openResult
    } catch (error) {
      this.openResult = { status: 'error', driver: DRIVER, databasePath: this.databasePath,
        message: `打开 SQLite 失败：${describeSqliteError(error)}` }
      throw new Error(this.openResult.message)
    }
  }

  async close(): Promise<void> {
    if (!this.db) return
    try { this.db.close() } finally { this.db = null }
  }

  health(): PersistenceOpenResult { return { ...this.openResult } }

  /* ------------------------------ 团队与 bot ------------------------------ */

  getBot(botId: string): BotRecord | null { return orgs.getBot(this.conn, botId) }
  getOrganization(organizationId: string): OrganizationView | null {
    return orgs.getOrganization(this.conn, organizationId)
  }
  listOrganizations(): OrganizationView[] { return orgs.listOrganizations(this.conn) }
  getAppStateValue(key: string): string | null { return appState.getAppStateValue(this.conn, key) }
  setAppStateValue(key: string, value: string): void {
    appState.setAppStateValue(this.conn, key, value)
  }
  deleteAppStateValue(key: string): void {
    appState.deleteAppStateValue(this.conn, key)
  }

  getCurrentOrganizationId(): string | null {
    const db = this.conn
    const stored = appState.getAppStateValue(db, DEFAULT_CURRENT_ORG_KEY)
    // 「当前团队」只指向业务团队；系统团队不是可切换的工作团队。
    if (stored !== null) {
      const storedOrg = orgs.getOrganization(db, stored)
      if (storedOrg && !storedOrg.isSystem) return stored
    }
    // 没有任何业务团队时保持 null：界面显示「还没有团队」，而不是回退到系统团队后报错。
    const fallbackId = orgs.firstBusinessOrganizationId(db)
    if (!fallbackId) return null
    this.setCurrentOrganization(fallbackId)
    return fallbackId
  }

  setCurrentOrganization(organizationId: string): void {
    const db = this.conn
    const organization = orgs.getOrganization(db, organizationId)
    if (!organization) throw new Error('要切换的团队不存在。')
    if (organization.isSystem) throw new Error('系统团队不是可切换的业务团队。')
    appState.setAppStateValue(db, DEFAULT_CURRENT_ORG_KEY, organizationId)
    this.touchRevision()
  }

  getSnapshotBase(): SnapshotBase {
    const { mainBot, unassignedBots } = orgs.readSnapshotBots(this.conn)
    return {
      mainBot, unassignedBots,
      organizations: orgs.listOrganizations(this.conn),
      currentOrganizationId: this.getCurrentOrganizationId(),
      revision: this.revision
    }
  }

  createBot(input: CreateBotInput): BotRecord {
    const db = this.conn
    const bot = orgs.createBotRecord(db, input, () => this.getCurrentOrganizationId())
    this.touchRevision()
    return bot
  }

  updateBot(input: UpdateBotInput): BotRecord {
    const bot = orgs.updateBotRecord(this.conn, input)
    this.touchRevision()
    return bot
  }

  listPromptChapterViews(botId: string): orgs.PromptChapterView[] {
    const bot = orgs.requireBot(this.conn, botId)
    const role = bot.isMain ? 'system' : bot.isChief ? 'chief' : 'worker'
    return orgs.listPromptChapterViews(bot, role)
  }

  updateResponsibilitiesChapter(
    botId: string,
    body: string,
    actor: orgs.PromptChapterActor
  ): BotRecord {
    const bot = orgs.updateResponsibilitiesChapter(this.conn, botId, body, actor)
    this.touchRevision()
    return bot
  }

  addCustomPromptChapter(
    botId: string,
    input: { title: string; body: string },
    actor: orgs.PromptChapterActor
  ): { bot: BotRecord; chapter: import('../shared/organization').CustomPromptChapter } {
    const result = orgs.addCustomPromptChapter(this.conn, botId, input, actor)
    this.touchRevision()
    return result
  }

  updateCustomPromptChapter(
    botId: string,
    input: { chapterIdOrTitle: string; title?: string; body?: string },
    actor: orgs.PromptChapterActor
  ): { bot: BotRecord; chapter: import('../shared/organization').CustomPromptChapter } {
    const result = orgs.updateCustomPromptChapter(this.conn, botId, input, actor)
    this.touchRevision()
    return result
  }

  deleteCustomPromptChapter(
    botId: string,
    chapterIdOrTitle: string,
    actor: orgs.PromptChapterActor
  ): BotRecord {
    const bot = orgs.deleteCustomPromptChapter(this.conn, botId, chapterIdOrTitle, actor)
    this.touchRevision()
    return bot
  }

  listPromptChapterRevisions(
    botId: string,
    limit?: number
  ): import('../shared/organization').PromptChapterRevision[] {
    return orgs.listPromptChapterRevisions(this.conn, botId, limit)
  }

  deleteBot(input: DeleteBotInput): void {
    orgs.deleteBotRecord(this.conn, input, (botId) =>
      sessions.countOpenSessionsForBot(this.conn, botId)
    )
    this.touchRevision()
  }

  createOrganization(input: CreateOrganizationInput): OrganizationView {
    const db = this.conn
    const created = transaction(db, () => {
      const view = orgs.createOrganizationRecord(db, input)
      this.setCurrentOrganization(view.id)
      this.touchRevision()
      return view
    })
    return created
  }

  updateOrganization(input: UpdateOrganizationInput): OrganizationView {
    const db = this.conn
    return transaction(db, () => {
      const view = orgs.updateOrganizationRecord(db, input)
      this.touchRevision()
      return view
    })
  }

  moveMember(input: MoveMemberInput): BotRecord {
    const db = this.conn
    const bot = orgs.moveMemberRecord(db, input, (botId) => sessions.countOpenSessionsForBot(db, botId))
    this.touchRevision()
    return bot
  }

  copyMember(input: CopyMemberInput): BotRecord {
    const db = this.conn
    const bot = orgs.copyMemberRecord(db, input)
    this.touchRevision()
    return bot
  }

  deleteMember(input: DeleteMemberInput): void {
    const db = this.conn
    orgs.deleteMemberRecord(db, input, (botId) => sessions.countOpenSessionsForBot(db, botId))
    this.touchRevision()
  }

  copyOrganization(input: CopyOrganizationInput): OrganizationView {
    const db = this.conn
    const created = transaction(db, () => {
      const view = orgs.copyOrganizationRecord(db, input)
      this.touchRevision()
      return view
    })
    return created
  }

  deleteOrganization(input: DeleteOrganizationInput): void {
    orgs.deleteOrganizationRecord(this.conn, input)
    this.touchRevision()
  }

  /* ------------------------- 成员会话 / 消息 / 归档 ------------------------- */

  listSessions(): SessionRecord[] { return sessions.listSessions(this.conn) }
  getSession(sessionId: string): SessionRecord | null {
    return sessions.getSession(this.conn, sessionId)
  }
  getSessionByConversation(conversationId: string): SessionRecord | null {
    return sessions.getSessionByConversation(this.conn, conversationId)
  }
  listSessionMessages(sessionId: string): ChatMessage[] {
    return sessions.listSessionMessages(this.conn, sessionId)
  }
  lastSessionPreviewMessage(sessionId: string): ChatMessage | null {
    return sessions.lastSessionPreviewMessage(this.conn, sessionId)
  }
  upsertSessionMessage(sessionId: string, message: ChatMessage): void {
    sessions.upsertSessionMessage(this.conn, sessionId, message)
  }
  listSessionEvents(limit?: number): SessionEventView[] {
    return sessions.listSessionEvents(this.conn, limit)
  }
  getArchive(archiveId: string): ArchiveRecord | null {
    return sessions.getArchive(this.conn, archiveId)
  }
  listArchives(): ArchiveRecord[] { return sessions.listArchives(this.conn) }

  createSession(input: CreateSessionRecordInput): SessionRecord {
    const session = sessions.createSessionRecord(this.conn, input)
    this.touchRevision()
    return session
  }

  updateSession(sessionId: string, patch: SessionRecordPatch): SessionRecord {
    const { session, changed } = sessions.updateSessionRecord(this.conn, sessionId, patch)
    if (changed) this.touchRevision()
    return session
  }

  deleteSession(sessionId: string): void {
    sessions.deleteSessionRecord(this.conn, sessionId)
    this.touchRevision()
  }

  addSessionEvent(input: CreateSessionEventInput): SessionEventView {
    const event = sessions.addSessionEvent(this.conn, input)
    this.touchRevision()
    return event
  }

  createArchive(input: CreateArchiveRecordInput): ArchiveRecord {
    const archive = sessions.createArchiveRecord(this.conn, input)
    this.touchRevision()
    return archive
  }

  /* -------------------------------- 会话 -------------------------------- */

  upsertConversation(input: UpsertConversationInput): ConversationRecord {
    return conversations.upsertConversation(this.conn, input)
  }
  getConversation(conversationId: string): ConversationRecord | null {
    return conversations.getConversation(this.conn, conversationId)
  }
  setConversationSessionFile(conversationId: string, sessionFile: string | null): void {
    conversations.setConversationSessionFile(this.conn, conversationId, sessionFile)
  }
  listConversationMessages(conversationId: string): ChatMessage[] {
    return conversations.listConversationMessages(this.conn, conversationId)
  }
  lastConversationPreviewMessage(conversationId: string): ChatMessage | null {
    return conversations.lastConversationPreviewMessage(this.conn, conversationId)
  }
  upsertConversationMessage(conversationId: string, message: ChatMessage): void {
    conversations.upsertConversationMessage(this.conn, conversationId, message)
  }
  clearConversationMessages(conversationId: string): void {
    conversations.clearConversationMessages(this.conn, conversationId)
  }

  /* ------------------------------ 技能授权 ------------------------------ */

  listSkillGrants(): SkillGrantRecord[] { return skills.listSkillGrants(this.conn) }

  setSkillGrants(skillId: string, botIds: Iterable<string>): { added: string[]; removed: string[] } {
    const db = this.conn
    const result = transaction(db, () => skills.setSkillGrants(db, skillId, botIds))
    if (result.added.length > 0 || result.removed.length > 0) this.touchRevision()
    return result
  }

  deleteSkillGrants(skillId: string): string[] {
    const db = this.conn
    const affected = transaction(db, () => skills.deleteSkillGrants(db, skillId))
    if (affected.length > 0) this.touchRevision()
    return affected
  }

  pruneSkillGrants(existingSkillIds: Iterable<string>): string[] {
    const db = this.conn
    return transaction(db, () => skills.pruneSkillGrants(db, existingSkillIds))
  }

  /* ------------------------------ 工具授权 ------------------------------ */

  listToolGrants(): ToolGrantRecord[] { return tools.listToolGrants(this.conn) }

  setToolGrant(toolId: string, botId: string, granted: boolean | null): void {
    const db = this.conn
    const changed = transaction(db, () => tools.setToolGrant(db, toolId, botId, granted))
    if (changed) this.touchRevision()
  }

  pruneToolGrants(existingToolIds: Iterable<string>): number {
    const db = this.conn
    return transaction(db, () => tools.pruneToolGrants(db, existingToolIds))
  }

  /** 每次取连接都重新检查：close() 之后 db 为 null，绝不缓存 prepare 语句。 */
  private get conn(): DatabaseSync {
    return requireDb(this.db)
  }

  private touchRevision(): void {
    this.revision += 1
  }
}

export function createOrganizationRepository(databasePath: string): OrganizationRepository {
  return new SqliteOrganizationRepository(databasePath)
}

const SQLITE_HEADER = 'SQLite format 3\u0000'

/**
 * 打开前校验磁盘上的数据库文件。
 *
 * - 非零长度但不是 SQLite 格式：直接报错，避免在损坏的文件上做任何写入；
 * - 只读文件：直接报错，避免 SQLite 先建 -wal / -shm 再失败，留下垃圾；
 * - 文件不存在：交给 SQLite 新建。
 */
function assertSqliteFileUsable(databasePath: string): void {
  if (databasePath === ':memory:') return

  let size: number
  try {
    size = statSync(databasePath).size
  } catch {
    return
  }
  if (size === 0) return
  if (size < 100) {
    throw new Error(`文件只有 ${size} 字节，不是有效的 SQLite 数据库`)
  }

  const fd = openSync(databasePath, 'r')
  try {
    const header = Buffer.alloc(16)
    const read = readSync(fd, header, 0, 16, 0)
    if (read !== 16 || header.toString('latin1') !== SQLITE_HEADER) {
      throw new Error('文件头不是 SQLite 格式，可能已损坏或被其他程序覆盖')
    }
  } finally {
    closeSync(fd)
  }

  try {
    accessSync(databasePath, constants.W_OK)
  } catch {
    throw new Error('数据库文件是只读的，无法写入：请恢复文件读写权限后重试')
  }
}