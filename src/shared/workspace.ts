/**
 * Chief 只读查看任务工作区时，主进程与界面之间传递的结构。
 */
export type WorkspaceEntryKind = 'directory' | 'symlink' | 'file'

export interface WorkspaceEntry {
  name: string
  kind: WorkspaceEntryKind
}

export interface WorkspaceListResult {
  taskId: string
  taskTitle: string
  path: string
  count: number
  truncated: boolean
  missing: boolean
  entries: WorkspaceEntry[]
}

export interface WorkspaceFileResult {
  taskId: string
  taskTitle: string
  path: string
  content: string
  bytes: number
  lineCount: number
  offset: number
  returnedLines: number
}

export interface ListWorkspaceInput {
  organizationId: string
  taskId: string
  path?: string
}

export interface ReadWorkspaceFileInput {
  organizationId: string
  taskId: string
  path: string
  offset?: number
  limit?: number
}
