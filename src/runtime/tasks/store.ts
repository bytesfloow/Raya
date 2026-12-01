/**
 * 任务索引、任务消息与归档。
 *
 * 任务会话本身由 ConversationManager 驱动；本服务只负责：
 * - 在 SQLite 中写入任务、消息、事件与归档索引；
 * - 把任务 / 归档记录组装成界面可展示的视图；
 * - 归档时生成 Markdown 正文文件（库中只存索引）。
 */
import { randomUUID } from 'node:crypto'
import { mkdir, readFile, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { truncate } from '../../shared/text'
import type { ChatMessage } from '../../shared/chat'
import { chiefConversationId, taskConversationId } from '../../shared/chat'
import type {
  ArchiveDetail,
  ArchiveRecord,
  ArchiveView,
  TaskEventKind,
  TaskEventView,
  TaskRecord,
  TaskStatus,
  TaskView
} from '../../shared/organization'
import { nowIso, type CreateTaskRecordInput, type OrganizationRepository } from '../../persistence'

export interface TaskStoreOptions {
  repo: OrganizationRepository
  workspaceRoot: string
  /** 任务 / 归档索引变化后通知 runtime 推送新快照。 */
  onChanged: () => void
}

export type ArchiveActor =
  | { kind: 'user' }
  | { kind: 'bot'; botId: string }

export interface CreateTaskInput {
  organizationId: string
  parentTaskId: string | null
  dispatcherKind: 'user' | 'bot'
  dispatcherBotId: string | null
  dispatcherName: string
  executorBotId: string
  executorName: string
  title: string
  instructions: string
}

export interface ArchiveResult {
  task: TaskRecord
  archive: ArchiveRecord
  content: string
}

function statusLabel(status: TaskStatus): string {
  switch (status) {
    case 'dispatched':
      return '已派发'
    case 'working':
      return '执行中'
    case 'reported':
      return '已汇报'
    case 'archived':
      return '已归档'
    case 'failed':
      return '失败'
  }
}

function eventKindLabel(kind: TaskEventKind): string {
  switch (kind) {
    case 'dispatched':
      return '派发'
    case 'working':
      return '开始执行'
    case 'reported':
      return '汇报'
    case 'archived':
      return '归档'
    case 'user_archived':
      return '用户归档'
    case 'failed':
      return '失败'
  }
}

export class TaskStoreService {
  private readonly repo: OrganizationRepository
  private readonly workspaceRoot: string
  private readonly onChanged: () => void

  constructor(options: TaskStoreOptions) {
    this.repo = options.repo
    this.workspaceRoot = options.workspaceRoot
    this.onChanged = options.onChanged
  }

  getTask(taskId: string): TaskRecord | null {
    return this.repo.getTask(taskId)
  }

  getTaskByConversation(conversationId: string): TaskRecord | null {
    return this.repo.getTaskByConversation(conversationId)
  }

  listTaskViews(): TaskView[] {
    const organizations = new Map(
      this.repo.listOrganizations().map((organization) => [organization.id, organization])
    )
    return this.repo.listTasks().map((task) => {
      const organizationName = organizations.get(task.organizationId)?.name ?? '未知团队'
      const visibleTask =
        task.dispatcherKind === 'user'
          ? task
          : { ...task, instructions: '', sessionFile: null }
      // 执行者被删除后 tasks.executor_bot_id 会被外键置空：这类会话已经失效，
      // 不能再进入（界面据此把入口从侧栏拿掉），任务本身仍由归档索引保留。
      const executorExists =
        task.executorBotId !== null && Boolean(this.repo.getBot(task.executorBotId))
      const orphaned = task.dispatcherKind === 'user' && !executorExists
      return {
        ...visibleTask,
        organizationName,
        canOpen: task.dispatcherKind === 'user' && executorExists,
        canArchiveByUser:
          task.dispatcherKind === 'user' && task.status !== 'archived' && executorExists,
        archiveReminder: task.status === 'reported',
        orphaned
      }
    })
  }

  getTaskView(taskId: string): TaskView | null {
    return this.listTaskViews().find((task) => task.id === taskId) ?? null
  }

  listTaskEvents(): TaskEventView[] {
    return this.repo.listTaskEvents()
  }

  listArchiveViews(): ArchiveView[] {
    const organizations = new Map(
      this.repo.listOrganizations().map((organization) => [organization.id, organization])
    )
    const tasks = new Map(this.repo.listTasks().map((task) => [task.id, task]))
    return this.repo.listArchives().map((archive) => {
      const task = tasks.get(archive.taskId)
      return {
        ...archive,
        organizationName: organizations.get(archive.organizationId)?.name ?? '未知团队',
        executorName: task?.executorName ?? '未知执行者',
        dispatcherName: task?.dispatcherName ?? '未知派发者',
        taskStatus: task?.status ?? 'archived'
      }
    })
  }

  dispatcherConversationId(task: TaskRecord): string {
    if (task.dispatcherKind === 'user') return task.conversationId
    if (task.dispatcherBotId) {
      const organization = this.repo.getOrganization(task.organizationId)
      const chief = organization?.bots.find((bot) => bot.isChief)
      if (chief && chief.id === task.dispatcherBotId) {
        return chiefConversationId(task.organizationId)
      }
    }
    if (task.parentTaskId) {
      const parent = this.repo.getTask(task.parentTaskId)
      if (parent) return parent.conversationId
    }
    return task.conversationId
  }

  createTask(input: CreateTaskInput): TaskRecord {
    const id = `task-${randomUUID()}`
    const record: CreateTaskRecordInput = {
      id,
      organizationId: input.organizationId,
      parentTaskId: input.parentTaskId,
      dispatcherKind: input.dispatcherKind,
      dispatcherBotId: input.dispatcherBotId,
      dispatcherName: input.dispatcherName,
      executorBotId: input.executorBotId,
      executorName: input.executorName,
      title: input.title,
      instructions: input.instructions,
      conversationId: taskConversationId(id)
    }
    const task = this.repo.createTask(record)
    this.onChanged()
    return task
  }

  setSessionFile(taskId: string, sessionFile: string | null): TaskRecord {
    const task = this.repo.updateTask(taskId, { sessionFile })
    this.onChanged()
    return task
  }

  markStatus(taskId: string, status: TaskStatus): TaskRecord {
    const patch: Parameters<OrganizationRepository['updateTask']>[1] = { status }
    if (status === 'reported') patch.reportedAt = nowIso()
    const task = this.repo.updateTask(taskId, patch)
    this.onChanged()
    return task
  }

  addMessage(taskId: string, message: ChatMessage): void {
    this.repo.upsertTaskMessage(taskId, message)
  }

  listMessages(taskId: string): ChatMessage[] {
    return this.repo.listTaskMessages(taskId)
  }

  recordEvent(task: TaskRecord, kind: TaskEventKind, message: string): TaskEventView {
    const event = this.repo.addTaskEvent({
      taskId: task.id,
      organizationId: task.organizationId,
      kind,
      message,
      dispatcherConversationId: this.dispatcherConversationId(task),
      dispatcherName: task.dispatcherName,
      executorName: task.executorName
    })
    this.onChanged()
    return event
  }

  async archiveTask(
    taskId: string,
    actor: ArchiveActor,
    note?: string
  ): Promise<ArchiveResult> {
    const task = this.repo.getTask(taskId)
    if (!task) throw new Error('要归档的任务不存在。')
    if (task.status === 'archived' || task.archiveId) {
      throw new Error('该任务已经归档。')
    }
    if (actor.kind === 'user' && task.dispatcherKind !== 'user') {
      throw new Error('这个任务由 bot 派发，只有该派发者可以归档。')
    }
    if (actor.kind === 'bot' && task.dispatcherBotId !== actor.botId) {
      throw new Error('只有该任务的派发者可以归档。')
    }

    const messages = this.repo.listTaskMessages(task.id)
    const events = this.repo
      .listTaskEvents(500)
      .filter((event) => event.taskId === task.id)
    const organization = this.repo.getOrganization(task.organizationId)
    const archivedAt = nowIso()
    const lastReport = [...events].reverse().find((event) => event.kind === 'reported')
    const lastAssistant = messages
      .filter((message) => message.role === 'assistant' && message.text.trim())
      .at(-1)
    const summary = truncate(lastReport?.message ?? lastAssistant?.text ?? task.instructions, 220)
    const content = this.buildArchiveMarkdown({
      task,
      organizationName: organization?.name ?? '未知团队',
      messages,
      events,
      archivedAt,
      actor,
      note
    })

    const directory = join(this.workspaceRoot, 'orgs', task.organizationId, 'archives')
    await mkdir(directory, { recursive: true })
    const filePath = join(directory, `${task.id}.md`)
    await writeFile(filePath, content, 'utf8')

    try {
      const archive = this.repo.createArchive({
        taskId: task.id,
        organizationId: task.organizationId,
        title: task.title,
        summary,
        filePath,
        archivedByUserId: actor.kind === 'user',
        archivedByBotId: actor.kind === 'bot' ? actor.botId : null
      })
      const archivedTask = this.repo.getTask(task.id)
      if (!archivedTask) throw new Error('归档后任务记录丢失。')
      this.recordEvent(
        archivedTask,
        actor.kind === 'user' ? 'user_archived' : 'archived',
        `任务「${task.title}」已归档（${archive.id}）。${note ? `备注：${note}` : ''}`
      )
      this.onChanged()
      return { task: archivedTask, archive, content }
    } catch (error) {
      await unlink(filePath).catch(() => undefined)
      throw error
    }
  }

  /**
   * 删除用户开启的直达对话：任务、消息、事件、归档索引与归档正文一并清理。
   * 任务工作区目录保留，避免误删 bot 写入的文件；PI 会话文件由 manager 负责释放。
   */
  deleteTask(taskId: string): void {
    const task = this.repo.getTask(taskId)
    if (!task) throw new Error('要删除的对话不存在。')
    if (task.dispatcherKind !== 'user') {
      throw new Error('这个任务由 bot 派发，不能由用户删除。')
    }
    const archive = this.repo
      .listArchives()
      .find((item) => item.taskId === taskId)
    this.repo.deleteTask(taskId)
    if (archive) {
      void unlink(archive.filePath).catch(() => undefined)
    }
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

  findArchive(archiveIdOrTaskId: string): ArchiveRecord | null {
    return (
      this.repo.getArchive(archiveIdOrTaskId) ??
      this.repo.listArchives().find((archive) => archive.taskId === archiveIdOrTaskId) ??
      null
    )
  }

  private buildArchiveMarkdown(input: {
    task: TaskRecord
    organizationName: string
    messages: ChatMessage[]
    events: TaskEventView[]
    archivedAt: string
    actor: ArchiveActor
    note?: string
  }): string {
    const { task } = input
    const lines: string[] = [
      `# ${task.title}`,
      '',
      `- 团队：${input.organizationName}`,
      `- 派发者：${task.dispatcherName}`,
      `- 执行者：${task.executorName}`,
      `- 任务状态（归档前）：${statusLabel(task.status)}`,
      `- 创建时间：${task.createdAt}`,
      `- 归档时间：${input.archivedAt}`,
      `- 归档人：${input.actor.kind === 'user' ? '用户' : task.dispatcherName}`,
      `- 任务会话：${task.conversationId}`,
      '',
      '## 任务说明',
      '',
      task.instructions.trim() || '（无）',
      '',
      '## 任务会话记录',
      ''
    ]

    if (input.messages.length === 0) {
      lines.push('（暂无消息）', '')
    } else {
      for (const message of input.messages) {
        const role =
          message.role === 'user'
            ? task.dispatcherKind === 'user'
              ? '用户'
              : task.dispatcherName
            : message.role === 'assistant'
              ? task.executorName
              : '系统'
        lines.push(`### ${role} · ${message.createdAt}`, '', message.text.trim() || '（空）', '')
      }
    }

    lines.push('## 派发 / 汇报 / 归档事件', '')
    if (input.events.length === 0) {
      lines.push('（暂无事件）', '')
    } else {
      for (const event of input.events) {
        lines.push(
          `- [${eventKindLabel(event.kind)}] ${event.createdAt}：${event.message}`
        )
      }
      lines.push('')
    }

    if (input.note?.trim()) {
      lines.push('## 归档备注', '', input.note.trim(), '')
    }

    return `${lines.join('\n')}\n`
  }
}

export function createTaskStoreService(options: TaskStoreOptions): TaskStoreService {
  return new TaskStoreService(options)
}
