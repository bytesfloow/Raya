import type { ArchiveDetail, ArchiveView, TaskRecord, TaskStatus } from '../../shared/organization'
import type { OrganizationRepository } from '../../persistence'
import type { ModelSettingsService } from '../settings/model-settings'
import type { ProposalService } from '../organization/proposals'
import type { TaskToolContext } from '../tasks/context'
import type { WorkspaceFileResult, WorkspaceListResult } from '../../shared/workspace'
import type { CustomAppService } from './custom'

export type RayaBotRole = 'main' | 'app_dev' | 'chief' | 'worker'

/**
 * 由运行时根据当前会话注入的身份。
 * 模型只能传 argv，不能通过任何参数修改这里的内容。
 */
export interface RayaCliIdentity {
  botId: string
  botName: string
  role: RayaBotRole
  organizationId: string | null
  conversationId: string
  taskId: string | null
  dispatcherKind: 'user' | 'bot' | null
}

export interface RayaTaskListItem extends TaskRecord {
  latestReport?: string
}

/**
 * CLI 只包一层现有服务；真正写库仍由 ProposalService / ConversationManager /
 * TaskStoreService 完成，不另建写入路径。
 */
export interface RayaTaskGateway {
  dispatchFromCli(context: TaskToolContext, input: {
    to: string
    title: string
    instructions: string
    appendToTaskId?: string
  }): Promise<TaskRecord>
  reportFromCli(context: TaskToolContext, input: { summary: string }): Promise<TaskRecord>
  listFromCli(
    context: TaskToolContext,
    options: { scope: 'dispatched' | 'executing' | 'all'; status?: TaskStatus }
  ): RayaTaskListItem[]
  archiveFromCli(
    context: TaskToolContext,
    input: { taskId: string; note?: string }
  ): Promise<{ task: TaskRecord; archive: ArchiveView | { id: string; filePath: string } }>
  viewArchiveFromCli(
    context: TaskToolContext,
    input: { archiveId?: string; taskId?: string }
  ): Promise<ArchiveDetail>
  listArchivesFromCli(context: TaskToolContext): ArchiveView[]
  listChiefWorkspaceFromCli(
    context: TaskToolContext,
    taskId: string,
    path?: string
  ): Promise<WorkspaceListResult>
  readChiefWorkspaceFromCli(
    context: TaskToolContext,
    taskId: string,
    path: string,
    options?: { offset?: number; limit?: number }
  ): Promise<WorkspaceFileResult>
}

export interface RayaCliServices {
  repo: OrganizationRepository
  proposals: ProposalService
  modelSettings?: ModelSettingsService
  tasks?: RayaTaskGateway
  /** 受控应用目录与子进程运行器；自定义应用命令只能通过它执行。 */
  customApps?: CustomAppService
}

export interface RayaCliInvocation {
  argv: string[]
  identity: RayaCliIdentity
  services: RayaCliServices
  signal?: AbortSignal
}

export interface RayaCliSuccess {
  ok: true
  command: string
  exitCode: 0
  data: unknown
}

export interface RayaCliFailure {
  ok: false
  command: string
  exitCode: number
  error: {
    code: string
    message: string
  }
}

export type RayaCliPayload = RayaCliSuccess | RayaCliFailure

export interface RayaCliResult {
  exitCode: number
  /** 结构化 JSON 字符串；成功与失败都输出 JSON。 */
  stdout: string
  stderr: string
}