/**
 * Chief / worker 的任务域工具：派发、汇报、查看、归档、读归档与任务工作区。
 *
 * 这些是角色日常操作，直接写入并返回结构化结果，不走 ProposalService 的确认卡片。
 * 权限与写入路径仍然只有 ConversationManager / TaskStoreService 一条。
 */
import type { ArchiveDetail, ArchiveView, TaskStatus } from '../../shared/organization'
import type { AgentIdentity, TaskGateway } from './support'
import type { TaskToolContext } from '../tasks/context'
import { ToolArgumentError, textResult, toolFailure, type ToolResult } from './result'

export const CHIEF_TASK_TOOL_NAMES = [
  'dispatch_task',
  'read_tasks',
  'archive_task',
  'read_archives',
  'read_task_workspace'
] as const

export const WORKER_TASK_TOOL_NAMES = ['report_task', 'read_tasks'] as const

export interface TaskToolOptions {
  identity: AgentIdentity
  gateway: TaskGateway
}

const SCOPES = ['dispatched', 'executing', 'all'] as const
const TASK_STATUSES = ['dispatched', 'working', 'reported', 'archived', 'failed'] as const
const ARCHIVE_ACTIONS = ['list', 'view'] as const
const WORKSPACE_ACTIONS = ['list', 'read'] as const

const ARCHIVE_CONTENT_MAX_LINES = 400
const ARCHIVE_CONTENT_MAX_CHARS = 20000

/* --------------------------------- 参数读取 --------------------------------- */

function contextFor(identity: AgentIdentity): TaskToolContext {
  if (!identity.organizationId) {
    throw new ToolArgumentError('当前会话没有团队身份，任务工具不可用。')
  }
  return {
    conversationId: identity.conversationId,
    organizationId: identity.organizationId,
    botId: identity.botId,
    isChief: identity.role === 'chief',
    currentTaskId: identity.taskId,
    dispatcherKind: identity.dispatcherKind
  }
}

function actionParam(
  params: Record<string, unknown>,
  key: string,
  allowed: readonly string[]
): string {
  const raw = params[key]
  if (typeof raw !== 'string' || !allowed.includes(raw)) {
    throw new ToolArgumentError(`${key} 必须是 ${allowed.join(' / ')} 之一。`)
  }
  return raw
}

function textParam(params: Record<string, unknown>, key: string): string | undefined {
  const raw = params[key]
  if (raw === undefined || raw === null) return undefined
  if (typeof raw !== 'string') throw new ToolArgumentError(`${key} 必须是字符串。`)
  const text = raw.trim()
  return text || undefined
}

function requiredText(params: Record<string, unknown>, key: string, label: string): string {
  const text = textParam(params, key)
  if (!text) throw new ToolArgumentError(`缺少必填参数 ${key}（${label}）。`)
  return text
}

function booleanParam(params: Record<string, unknown>, key: string): boolean {
  const raw = params[key]
  if (raw === undefined || raw === null) return false
  if (typeof raw !== 'boolean') throw new ToolArgumentError(`${key} 必须是 true / false。`)
  return raw
}

function positiveIntParam(params: Record<string, unknown>, key: string): number | undefined {
  const raw = params[key]
  if (raw === undefined || raw === null) return undefined
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw <= 0) {
    throw new ToolArgumentError(`${key} 必须是正整数。`)
  }
  return raw
}

function scopeParam(
  params: Record<string, unknown>,
  fallback: 'dispatched' | 'executing'
): 'dispatched' | 'executing' | 'all' {
  const raw = params.scope
  if (raw === undefined || raw === null) return fallback
  if (typeof raw !== 'string' || !SCOPES.includes(raw as (typeof SCOPES)[number])) {
    throw new ToolArgumentError(`scope 必须是 ${SCOPES.join(' / ')} 之一。`)
  }
  return raw as (typeof SCOPES)[number]
}

function statusParam(params: Record<string, unknown>): TaskStatus | undefined {
  const raw = params.status
  if (raw === undefined || raw === null) return undefined
  if (typeof raw !== 'string' || !TASK_STATUSES.includes(raw as TaskStatus)) {
    throw new ToolArgumentError(`status 必须是 ${TASK_STATUSES.join(' / ')} 之一。`)
  }
  return raw as TaskStatus
}

/* --------------------------------- 结果整理 --------------------------------- */

function archiveIndex(archive: ArchiveView) {
  return {
    archiveId: archive.id,
    taskId: archive.taskId,
    title: archive.title,
    summary: archive.summary,
    taskStatus: archive.taskStatus,
    createdAt: archive.createdAt,
    filePath: archive.filePath
  }
}

/** 归档正文可能很长；按行与字符双重上限截断，并标注原始规模。 */
function archiveBody(detail: ArchiveDetail) {
  const lines = detail.content.split(/\r?\n/)
  const kept = lines.slice(0, ARCHIVE_CONTENT_MAX_LINES).join('\n')
  const truncated =
    lines.length > ARCHIVE_CONTENT_MAX_LINES || kept.length > ARCHIVE_CONTENT_MAX_CHARS
  const content = truncated ? kept.slice(0, ARCHIVE_CONTENT_MAX_CHARS) : detail.content
  return {
    ...archiveIndex(detail),
    lineCount: lines.length,
    truncated,
    content
  }
}

/* ---------------------------------- 工具实现 ---------------------------------- */

function dispatchTaskTool(
  identity: AgentIdentity,
  gateway: TaskGateway
): unknown {
  function appendTarget(context: TaskToolContext, to: string): string {
    const candidates = gateway
      .listTasks(context, { scope: 'dispatched' })
      .filter(
        (task) =>
          task.status !== 'archived' && (task.executorBotId === to || task.executorName === to)
      )
      .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))
    const latest = candidates[0]
    if (!latest) {
      throw new ToolArgumentError(
        `没有可以向「${to}」追加的未归档任务；去掉 append 直接新开一条任务。`
      )
    }
    return latest.id
  }

  return {
    name: 'dispatch_task',
    label: '派发任务',
    description:
      '向本团队内除你以外的成员派发任务，直接开任务会话并返回 taskId、执行者与 conversationId。只有团队 Chief 可用。' +
      '默认新开一条你与该执行者的一对一会话；确实要延续同一执行者手上同一项工作时，才用 append=true 追加到他最近的未归档任务。' +
      'instructions 不能为空，写清目标、交付物与验收标准。派发后执行者立即开始，它的汇报会以系统消息折进你的窗口。' +
      '团队与成员管理不在这个工具里（那是 Main bot 的 manage_team / manage_bot）。',
    promptSnippet: '给团队内某位成员派发任务，返回 taskId 与任务会话。',
    exposure: 'direct',
    parameters: {
      type: 'object',
      properties: {
        to: {
          type: 'string',
          description: '目标成员的 id 或团队内唯一名称。不能是自己，也不能是其他团队的人。'
        },
        title: { type: 'string', description: '任务标题，短句即可。' },
        instructions: { type: 'string', description: '任务说明：目标、交付物、验收标准。不能为空。' },
        append: {
          type: 'boolean',
          description: '为 true 时追加到该执行者最近的未归档任务，而不是新开会话；默认 false。'
        }
      },
      required: ['to', 'title', 'instructions'],
      additionalProperties: false
    },
    async execute(
      _toolCallId: string,
      params: Record<string, unknown>
    ): Promise<ToolResult> {
      let to: string | null = null
      try {
        to = textParam(params, 'to') ?? null
        if (identity.role !== 'chief') {
          throw new ToolArgumentError('只有团队 Chief 可以派发任务。')
        }
        const context = contextFor(identity)
        const appendToTaskId = booleanParam(params, 'append')
          ? appendTarget(context, requiredText(params, 'to', '目标成员'))
          : undefined
        const task = await gateway.dispatchTask(context, {
          to: requiredText(params, 'to', '目标成员'),
          title: requiredText(params, 'title', '任务标题'),
          instructions: requiredText(params, 'instructions', '任务说明'),
          appendToTaskId
        })
        return textResult(
          JSON.stringify(
            {
              taskId: task.id,
              title: task.title,
              executor: task.executorName,
              status: task.status,
              conversationId: task.conversationId,
              appended: Boolean(appendToTaskId)
            },
            null,
            2
          ),
          { taskId: task.id, conversationId: task.conversationId, status: task.status }
        )
      } catch (error) {
        return toolFailure('派发任务', to, error)
      }
    }
  }
}

function reportTaskTool(
  identity: AgentIdentity,
  gateway: TaskGateway
): unknown {
  return {
    name: 'report_task',
    label: '汇报任务',
    description:
      '把当前任务的汇报提交给直接派发你的上级，任务状态变为 reported，派发者会立即收到通知。' +
      '只在当前任务会话里、且任务由 bot 派发时可用；由用户直接派发的任务不要调用，直接在最终回复里向用户汇报。' +
      'summary 是派发者会读到的正文：写清做完了什么、交付物在哪里、未完成项与需要派发者决策的点。' +
      '归档由派发者决定，这个工具不做归档。',
    promptSnippet: '向直接派发者提交本次任务的汇报正文。',
    exposure: 'direct',
    parameters: {
      type: 'object',
      properties: {
        summary: {
          type: 'string',
          description: '给直接派发者的汇报正文：结果、交付物位置、未完成项与风险。不能为空。'
        }
      },
      required: ['summary'],
      additionalProperties: false
    },
    async execute(
      _toolCallId: string,
      params: Record<string, unknown>
    ): Promise<ToolResult> {
      try {
        if (identity.role !== 'worker') {
          throw new ToolArgumentError('只有任务执行者可以汇报。')
        }
        if (identity.dispatcherKind !== 'bot') {
          throw new ToolArgumentError(
            '本任务由用户直接派发；请在最终回复里向用户汇报，不要调用汇报工具。'
          )
        }
        const task = await gateway.reportTask(contextFor(identity), {
          summary: requiredText(params, 'summary', '汇报正文')
        })
        return textResult(
          JSON.stringify(
            {
              taskId: task.id,
              title: task.title,
              status: task.status,
              dispatcher: task.dispatcherName
            },
            null,
            2
          ),
          { taskId: task.id, status: task.status }
        )
      } catch (error) {
        return toolFailure('汇报任务', null, error)
      }
    }
  }
}

function readTasksTool(
  identity: AgentIdentity,
  gateway: TaskGateway
): unknown {
  return {
    name: 'read_tasks',
    label: '查看任务与汇报',
    description:
      '只读。返回与当前 bot 相关的任务清单，每条带最新一次汇报摘要。' +
      'scope 留空即可：Chief 默认看自己派发的任务，worker 默认看自己执行的任务；需要时可以显式指定 dispatched / executing / all，并按 status 过滤。' +
      '跟进进展、确认汇报是否到达、判断哪些任务可以归档时用它。',
    promptSnippet: '查看自己相关任务与最近汇报。',
    exposure: 'direct',
    annotations: { readOnlyHint: true, idempotentHint: true },
    parameters: {
      type: 'object',
      properties: {
        scope: {
          type: 'string',
          enum: [...SCOPES],
          description: 'dispatched 我派发的、executing 我执行的、all 两者；省略时按角色给默认值。'
        },
        status: {
          type: 'string',
          enum: [...TASK_STATUSES],
          description: '只返回该状态的任务；省略表示不按状态过滤。'
        }
      },
      additionalProperties: false
    },
    async execute(
      _toolCallId: string,
      params: Record<string, unknown>
    ): Promise<ToolResult> {
      try {
        const scope = scopeParam(
          params,
          identity.role === 'chief' ? 'dispatched' : 'executing'
        )
        const tasks = gateway.listTasks(contextFor(identity), {
          scope,
          status: statusParam(params)
        })
        return textResult(
          JSON.stringify(
            {
              count: tasks.length,
              scope,
              tasks: tasks.map((task) => ({
                taskId: task.id,
                title: task.title,
                status: task.status,
                dispatcher: task.dispatcherName,
                executor: task.executorName,
                latestReport: task.latestReport ?? null,
                updatedAt: task.updatedAt,
                conversationId: task.conversationId
              }))
            },
            null,
            2
          ),
          { count: tasks.length, scope }
        )
      } catch (error) {
        return toolFailure('查看任务', null, error)
      }
    }
  }
}

function archiveTaskTool(
  identity: AgentIdentity,
  gateway: TaskGateway
): unknown {
  return {
    name: 'archive_task',
    label: '归档任务',
    description:
      '归档由你派发的任务：任务转为只读，归档正文写入 Markdown，SQLite 只留索引。' +
      '只有该任务的派发者（Chief）可以归档；一个任务归档后不能再追加或汇报。' +
      '返回 archiveId 与 filePath，之后用 read_archives 的 view 读回正文。' +
      '收到汇报只是提醒，是否归档、何时归档由你判断。',
    promptSnippet: '归档自己派发的任务，返回 archiveId 与正文文件路径。',
    exposure: 'direct',
    annotations: { destructiveHint: true },
    parameters: {
      type: 'object',
      properties: {
        task: { type: 'string', description: '要归档的任务 id；先用 read_tasks 确认状态。' },
        note: { type: 'string', description: '可选归档备注，写进归档正文。' }
      },
      required: ['task'],
      additionalProperties: false
    },
    async execute(
      _toolCallId: string,
      params: Record<string, unknown>
    ): Promise<ToolResult> {
      let taskId: string | null = null
      try {
        taskId = textParam(params, 'task') ?? null
        if (identity.role !== 'chief') {
          throw new ToolArgumentError('只有团队 Chief 可以归档任务。')
        }
        const result = await gateway.archiveTask(contextFor(identity), {
          taskId: requiredText(params, 'task', '任务 id'),
          note: textParam(params, 'note')
        })
        return textResult(
          JSON.stringify(
            {
              taskId: result.task.id,
              title: result.task.title,
              archiveId: result.archive.id,
              filePath: result.archive.filePath
            },
            null,
            2
          ),
          { taskId: result.task.id, archiveId: result.archive.id }
        )
      } catch (error) {
        return toolFailure('归档任务', taskId, error)
      }
    }
  }
}

function readArchivesTool(
  identity: AgentIdentity,
  gateway: TaskGateway
): unknown {
  return {
    name: 'read_archives',
    label: '查看任务归档',
    description:
      '只读。action=list 列出由你派发的任务归档索引；action=view 读取某份归档正文，archive 与 task 至少给一个。' +
      '正文过长时只返回前面的部分并标注总行数，完整正文在返回的 filePath 里。' +
      '只有该任务的派发者（Chief）能看自己派发任务的归档。',
    promptSnippet: '列出或查看由自己派发任务的归档正文。',
    exposure: 'direct',
    annotations: { readOnlyHint: true, idempotentHint: true },
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: [...ARCHIVE_ACTIONS],
          description: 'list 列归档索引、view 读归档正文。'
        },
        archive: { type: 'string', description: 'view 用：归档 id，与 task 至少给一个。' },
        task: { type: 'string', description: 'view 用：任务 id，与 archive 至少给一个。' }
      },
      required: ['action'],
      additionalProperties: false
    },
    async execute(
      _toolCallId: string,
      params: Record<string, unknown>
    ): Promise<ToolResult> {
      let action: string | null = null
      let archiveRef: string | null = null
      try {
        action = actionParam(params, 'action', ARCHIVE_ACTIONS)
        archiveRef = textParam(params, 'archive') ?? textParam(params, 'task') ?? null
        if (identity.role !== 'chief') {
          throw new ToolArgumentError('只有团队 Chief 可以查看任务归档。')
        }
        const context = contextFor(identity)
        if (action === 'list') {
          const archives = gateway.listArchives(context)
          return textResult(
            JSON.stringify(
              { count: archives.length, archives: archives.map((archive) => archiveIndex(archive)) },
              null,
              2
            ),
            { count: archives.length }
          )
        }
        const detail = await gateway.viewArchive(context, {
          archiveId: textParam(params, 'archive'),
          taskId: textParam(params, 'task')
        })
        const body = archiveBody(detail)
        return textResult(JSON.stringify(body, null, 2), {
          archiveId: detail.id,
          truncated: body.truncated
        })
      } catch (error) {
        return toolFailure('查看任务归档', archiveRef, error)
      }
    }
  }
}

function readTaskWorkspaceTool(
  identity: AgentIdentity,
  gateway: TaskGateway
): unknown {
  return {
    name: 'read_task_workspace',
    label: '查看任务工作区',
    description:
      '只读。跨任务查看某个任务（执行者）的工作区，必须给 task：action=list 列目录（path 省略表示工作区根目录），' +
      'action=read 读文本文件（path 必填，可用 offset / limit 分页）。用来验收执行者的交付物。' +
      '注意它和 read_file 不是一回事：read_file 读的是你自己这个会话的工作区；read_task_workspace 读的是指定任务的工作区。' +
      '能看到的是你派发的或已向你汇报的任务；看不到的任务会返回中文拒绝原因。',
    promptSnippet: '读指定任务工作区里的交付物；与读本会话工作区的 read_file 不同。',
    exposure: 'direct',
    annotations: { readOnlyHint: true, idempotentHint: true },
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: [...WORKSPACE_ACTIONS],
          description: 'list 列目录、read 读文件。'
        },
        task: { type: 'string', description: '必填：要查看的任务 id（不是会话 id）。' },
        path: {
          type: 'string',
          description: '相对任务工作区根目录的路径；list 省略表示根目录，read 必填。'
        },
        offset: { type: 'integer', description: 'read 用：从第几行开始，从 1 起算的正整数。' },
        limit: { type: 'integer', description: 'read 用：最多读取多少行，正整数。' }
      },
      required: ['action', 'task'],
      additionalProperties: false
    },
    async execute(
      _toolCallId: string,
      params: Record<string, unknown>
    ): Promise<ToolResult> {
      let action: string | null = null
      let taskId: string | null = null
      try {
        action = actionParam(params, 'action', WORKSPACE_ACTIONS)
        taskId = textParam(params, 'task') ?? null
        if (identity.role !== 'chief') {
          throw new ToolArgumentError('只有团队 Chief 可以查看任务工作区。')
        }
        const context = contextFor(identity)
        const target = requiredText(params, 'task', '任务 id')
        if (action === 'list') {
          const listing = await gateway.listTaskWorkspace(
            context,
            target,
            textParam(params, 'path')
          )
          return textResult(
            JSON.stringify(
              {
                taskId: listing.taskId,
                taskTitle: listing.taskTitle,
                path: listing.path,
                count: listing.count,
                truncated: listing.truncated,
                missing: listing.missing,
                entries: listing.entries
              },
              null,
              2
            ),
            { taskId: listing.taskId, count: listing.count }
          )
        }
        const file = await gateway.readTaskWorkspace(
          context,
          target,
          requiredText(params, 'path', '相对任务工作区根目录的文件路径'),
          {
            offset: positiveIntParam(params, 'offset'),
            limit: positiveIntParam(params, 'limit')
          }
        )
        return textResult(
          JSON.stringify(
            {
              taskId: file.taskId,
              taskTitle: file.taskTitle,
              path: file.path,
              bytes: file.bytes,
              lineCount: file.lineCount,
              offset: file.offset,
              returnedLines: file.returnedLines,
              content: file.content
            },
            null,
            2
          ),
          { taskId: file.taskId, path: file.path, returnedLines: file.returnedLines }
        )
      } catch (error) {
        return toolFailure(`查看任务工作区（${action ?? 'action 未识别'}）`, taskId, error)
      }
    }
  }
}

export function createTaskTools(options: TaskToolOptions): unknown[] {
  const { identity, gateway } = options
  switch (identity.role) {
    case 'chief':
      return [
        dispatchTaskTool(identity, gateway),
        readTasksTool(identity, gateway),
        archiveTaskTool(identity, gateway),
        readArchivesTool(identity, gateway),
        readTaskWorkspaceTool(identity, gateway)
      ]
    case 'worker':
      return [reportTaskTool(identity, gateway), readTasksTool(identity, gateway)]
    default:
      return []
  }
}

export function taskToolNamesForRole(role: AgentIdentity['role']): readonly string[] {
  if (role === 'chief') return CHIEF_TASK_TOOL_NAMES
  if (role === 'worker') return WORKER_TASK_TOOL_NAMES
  return []
}