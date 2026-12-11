/**
 * 会话索引、会话消息与归档。
 *
 * 成员会话本身由 ConversationManager 驱动；本服务只负责：
 * - 在 SQLite 中写入会话、消息、事件与归档索引；
 * - 把会话 / 归档记录组装成界面可展示的视图；
 * - 关闭会话时生成 Markdown 正文文件（库中只存索引）。
 */
import { randomUUID } from 'node:crypto'
import { mkdir, readFile, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { truncate } from '../../shared/text'
import type { ChatMessage } from '../../shared/chat'
import { chiefConversationId, sessionConversationId } from '../../shared/chat'
import type {
  ArchiveDetail,
  ArchiveRecord,
  ArchiveView,
  SessionEventKind,
  SessionEventView,
  SessionRecord,
  SessionStatus,
  SessionView
} from '../../shared/organization'
import { nowIso, type CreateSessionRecordInput, type OrganizationRepository } from '../../persistence'

export interface SessionStoreOptions {
  repo: OrganizationRepository
  /** 应用数据目录；归档 Markdown 写在它下面的 archives/<团队 id>/。 */
  dataDir: string
  /** 会话 / 归档索引变化后通知 runtime 推送新快照。 */
  onChanged: () => void
}

export type CloseActor = { kind: 'user' } | { kind: 'bot'; botId: string }

export interface CreateSessionInput {
  organizationId: string
  chiefBotId: string
  chiefName: string
  memberBotId: string
  memberName: string
  title: string
  instructions: string
}

export interface CloseSessionResult {
  session: SessionRecord
  archive: ArchiveRecord
  content: string
}

function statusLabel(status: SessionStatus): string {
  switch (status) {
    case 'open':
      return '进行中'
    case 'closed':
      return '已关闭'
    case 'failed':
      return '失败'
  }
}

function eventKindLabel(kind: SessionEventKind): string {
  switch (kind) {
    case 'opened':
      return '开启'
    case 'message':
      return '发消息'
    case 'closed':
      return '关闭'
    case 'failed':
      return '失败'
  }
}

export class SessionStoreService {
  private readonly repo: OrganizationRepository
  private readonly dataDir: string
  private readonly onChanged: () => void

  constructor(options: SessionStoreOptions) {
    this.repo = options.repo
    this.dataDir = options.dataDir
    this.onChanged = options.onChanged
  }

  getSession(sessionId: string): SessionRecord | null {
    return this.repo.getSession(sessionId)
  }

  getSessionByConversation(conversationId: string): SessionRecord | null {
    return this.repo.getSessionByConversation(conversationId)
  }

  listSessionViews(): SessionView[] {
    const organizations = new Map(
      this.repo.listOrganizations().map((organization) => [organization.id, organization])
    )
    return this.repo.listSessions().map((session) => ({
      ...session,
      // 界面只读展示会话，不暴露 PI 会话文件。
      sessionFile: null,
      organizationName: organizations.get(session.organizationId)?.name ?? '未知团队'
    }))
  }

  getSessionView(sessionId: string): SessionView | null {
    return this.listSessionViews().find((session) => session.id === sessionId) ?? null
  }

  listSessionEvents(): SessionEventView[] {
    return this.repo.listSessionEvents()
  }

  listArchiveViews(): ArchiveView[] {
    const organizations = new Map(
      this.repo.listOrganizations().map((organization) => [organization.id, organization])
    )
    const sessions = new Map(this.repo.listSessions().map((session) => [session.id, session]))
    return this.repo.listArchives().map((archive) => {
      const session = sessions.get(archive.sessionId)
      return {
        ...archive,
        organizationName: organizations.get(archive.organizationId)?.name ?? '未知团队',
        chiefName: session?.chiefName ?? '未知幕僚长',
        memberName: session?.memberName ?? '未知成员'
      }
    })
  }

  /** 幕僚长会话 id：会话事件与通知都折进这个窗口。 */
  chiefConversationIdFor(session: SessionRecord): string {
    return chiefConversationId(session.organizationId)
  }

  createSession(input: CreateSessionInput): SessionRecord {
    const id = `session-${randomUUID()}`
    const record: CreateSessionRecordInput = {
      id,
      organizationId: input.organizationId,
      chiefBotId: input.chiefBotId,
      chiefName: input.chiefName,
      memberBotId: input.memberBotId,
      memberName: input.memberName,
      title: input.title,
      instructions: input.instructions,
      conversationId: sessionConversationId(id)
    }
    const session = this.repo.createSession(record)
    this.onChanged()
    return session
  }

  setSessionFile(sessionId: string, sessionFile: string | null): SessionRecord {
    const session = this.repo.updateSession(sessionId, { sessionFile })
    this.onChanged()
    return session
  }

  setRounds(sessionId: string, rounds: number): SessionRecord {
    const session = this.repo.updateSession(sessionId, { rounds })
    this.onChanged()
    return session
  }

  markStatus(sessionId: string, status: SessionStatus): SessionRecord {
    const session = this.repo.updateSession(sessionId, { status })
    this.onChanged()
    return session
  }

  addMessage(sessionId: string, message: ChatMessage): void {
    this.repo.upsertSessionMessage(sessionId, message)
  }

  listMessages(sessionId: string): ChatMessage[] {
    return this.repo.listSessionMessages(sessionId)
  }

  lastPreviewMessage(sessionId: string): ChatMessage | null {
    return this.repo.lastSessionPreviewMessage(sessionId)
  }

  recordEvent(session: SessionRecord, kind: SessionEventKind, message: string): SessionEventView {
    const event = this.repo.addSessionEvent({
      sessionId: session.id,
      organizationId: session.organizationId,
      kind,
      message,
      chiefConversationId: this.chiefConversationIdFor(session),
      chiefName: session.chiefName,
      memberName: session.memberName
    })
    this.onChanged()
    return event
  }

  /**
   * 关闭会话即归档：写归档索引与 Markdown 正文，并把会话置为已关闭。
   * 关闭后成员下次开会话是全新上下文。
   */
  async closeSession(
    sessionId: string,
    actor: CloseActor,
    note?: string
  ): Promise<CloseSessionResult> {
    const session = this.repo.getSession(sessionId)
    if (!session) throw new Error('要关闭的会话不存在。')
    if (session.archiveId) throw new Error('该会话已经关闭并归档。')
    if (actor.kind === 'bot' && session.chiefBotId !== actor.botId) {
      throw new Error('只有开启这条会话的幕僚长可以关闭它。')
    }

    const messages = this.repo.listSessionMessages(session.id)
    const events = this.repo
      .listSessionEvents(500)
      .filter((event) => event.sessionId === session.id)
    const organization = this.repo.getOrganization(session.organizationId)
    const closedAt = nowIso()
    const lastAssistant = messages
      .filter((message) => message.role === 'assistant' && message.text.trim())
      .at(-1)
    const summary = truncate(lastAssistant?.text ?? session.instructions, 220)
    const content = this.buildArchiveMarkdown({
      session,
      organizationName: organization?.name ?? '未知团队',
      messages,
      events,
      closedAt,
      actor,
      note
    })

    const directory = join(this.dataDir, 'archives', session.organizationId)
    await mkdir(directory, { recursive: true })
    const filePath = join(directory, `${session.id}.md`)
    await writeFile(filePath, content, 'utf8')

    try {
      const archive = this.repo.createArchive({
        sessionId: session.id,
        organizationId: session.organizationId,
        title: session.title,
        summary,
        filePath,
        archivedByUserId: actor.kind === 'user',
        archivedByBotId: actor.kind === 'bot' ? actor.botId : null
      })
      const closed = this.repo.getSession(session.id)
      if (!closed) throw new Error('关闭会话后记录丢失。')
      this.recordEvent(
        closed,
        'closed',
        `会话「${session.title}」已关闭并归档（${archive.id}）。${note ? `备注：${note}` : ''}`
      )
      this.onChanged()
      return { session: closed, archive, content }
    } catch (error) {
      await unlink(filePath).catch(() => undefined)
      throw error
    }
  }

  /** 关闭后释放 PI 会话文件，避免旧上下文残留。 */
  async releaseSessionFile(sessionId: string): Promise<void> {
    const session = this.repo.getSession(sessionId)
    if (!session?.sessionFile) return
    await unlink(session.sessionFile).catch(() => undefined)
    this.repo.updateSession(sessionId, { sessionFile: null })
    this.onChanged()
  }

  async readArchive(archiveId: string): Promise<ArchiveDetail> {
    const archive = this.repo.getArchive(archiveId)
    if (!archive) throw new Error('归档不存在。')
    const content = await readFile(archive.filePath, 'utf8').catch(() => {
      throw new Error(`归档正文文件缺失：${archive.filePath}`)
    })
    const view = this.listArchiveViews().find((item) => item.id === archiveId)
    if (!view) throw new Error('归档索引不完整。')
    return { ...view, content }
  }

  findArchive(archiveIdOrSessionId: string): ArchiveRecord | null {
    return (
      this.repo.getArchive(archiveIdOrSessionId) ??
      this.repo.listArchives().find((archive) => archive.sessionId === archiveIdOrSessionId) ??
      null
    )
  }

  private buildArchiveMarkdown(input: {
    session: SessionRecord
    organizationName: string
    messages: ChatMessage[]
    events: SessionEventView[]
    closedAt: string
    actor: CloseActor
    note?: string
  }): string {
    const { session } = input
    const lines: string[] = [
      `# ${session.title}`,
      '',
      `- 团队：${input.organizationName}`,
      `- 幕僚长：${session.chiefName}`,
      `- 成员：${session.memberName}`,
      `- 会话状态（关闭前）：${statusLabel(session.status)}`,
      `- 完成轮次：${session.rounds}`,
      `- 创建时间：${session.createdAt}`,
      `- 关闭时间：${input.closedAt}`,
      `- 关闭人：${input.actor.kind === 'user' ? '用户' : session.chiefName}`,
      `- 会话：${session.conversationId}`,
      '',
      '## 任务说明',
      '',
      session.instructions.trim() || '（无）',
      '',
      '## 会话记录',
      ''
    ]

    if (input.messages.length === 0) {
      lines.push('（暂无消息）', '')
    } else {
      for (const message of input.messages) {
        const role =
          message.role === 'user'
            ? session.chiefName
            : message.role === 'assistant'
              ? session.memberName
              : '系统'
        lines.push(`### ${role} · ${message.createdAt}`, '', message.text.trim() || '（空）', '')
      }
    }

    lines.push('## 会话事件', '')
    if (input.events.length === 0) {
      lines.push('（暂无事件）', '')
    } else {
      for (const event of input.events) {
        lines.push(`- [${eventKindLabel(event.kind)}] ${event.createdAt}：${event.message}`)
      }
      lines.push('')
    }

    if (input.note?.trim()) {
      lines.push('## 关闭备注', '', input.note.trim(), '')
    }

    return `${lines.join('\n')}\n`
  }
}

export function createSessionStoreService(options: SessionStoreOptions): SessionStoreService {
  return new SessionStoreService(options)
}
