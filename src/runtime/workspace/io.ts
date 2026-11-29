/**
 * 任务工作区内的只读列目录 / 读文件实现。
 * worker 工具与 Chief 只读入口共用，不在这里做角色权限判断。
 */
import { readdir, readFile, stat } from 'node:fs/promises'
import path from 'node:path'
import { resolveWorkspacePath, WorkspaceAccessError } from './paths'

export const MAX_READ_BYTES = 1024 * 1024
export const MAX_LIST_ENTRIES = 500

export type WorkspaceEntryKind = 'directory' | 'symlink' | 'file'

export interface WorkspaceListEntry {
  name: string
  kind: WorkspaceEntryKind
}

export interface WorkspaceDirListing {
  path: string
  count: number
  truncated: boolean
  entries: WorkspaceListEntry[]
  missing?: boolean
}

export interface WorkspaceFileRead {
  path: string
  content: string
  bytes: number
  lineCount: number
  offset: number
  returnedLines: number
}

export class WorkspaceIoError extends Error {
  readonly code: 'is_directory' | 'not_directory' | 'too_large' | 'binary'

  constructor(
    code: WorkspaceIoError['code'],
    message: string,
    readonly pathName?: string,
    readonly size?: number
  ) {
    super(message)
    this.name = 'WorkspaceIoError'
    this.code = code
  }
}

export function relativeToWorkspace(workspaceDir: string, absolutePath: string): string {
  const relative = path.relative(workspaceDir, absolutePath)
  return relative || '.'
}

export function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} 字节`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

function looksBinary(buffer: Buffer): boolean {
  const sample = buffer.subarray(0, Math.min(buffer.length, 8000))
  return sample.includes(0)
}

async function workspaceRootExists(workspaceDir: string): Promise<boolean> {
  try {
    const info = await stat(workspaceDir)
    return info.isDirectory()
  } catch {
    return false
  }
}

export async function listWorkspaceDirectory(
  workspaceDir: string,
  inputPath?: string
): Promise<WorkspaceDirListing> {
  const root = path.resolve(workspaceDir)
  if (!(await workspaceRootExists(root))) {
    return { path: '.', count: 0, truncated: false, entries: [], missing: true }
  }

  const input = inputPath === undefined || inputPath === '' ? '.' : inputPath
  const resolved = await resolveWorkspacePath(root, input, { allowRoot: true })
  const info = await stat(resolved)
  if (!info.isDirectory()) {
    throw new WorkspaceIoError(
      'not_directory',
      `这不是目录：${relativeToWorkspace(root, resolved)}`,
      relativeToWorkspace(root, resolved)
    )
  }

  const entries = await readdir(resolved, { withFileTypes: true })
  const sliced = entries.slice(0, MAX_LIST_ENTRIES)
  return {
    path: relativeToWorkspace(root, resolved),
    count: entries.length,
    truncated: entries.length > MAX_LIST_ENTRIES,
    entries: sliced.map((entry) => ({
      name: entry.name,
      kind: entry.isDirectory() ? 'directory' : entry.isSymbolicLink() ? 'symlink' : 'file'
    }))
  }
}

export async function readWorkspaceTextFile(
  workspaceDir: string,
  inputPath: string,
  options: { offset?: number; limit?: number } = {}
): Promise<WorkspaceFileRead> {
  const root = path.resolve(workspaceDir)
  const resolved = await resolveWorkspacePath(root, inputPath, { allowRoot: false })
  const relative = relativeToWorkspace(root, resolved)
  const info = await stat(resolved)
  if (info.isDirectory()) {
    throw new WorkspaceIoError('is_directory', '这是一个目录，请先列出目录内容再选择文件。', relative)
  }
  if (info.size > MAX_READ_BYTES) {
    throw new WorkspaceIoError(
      'too_large',
      `文件过大（${formatSize(info.size)}），超过 ${formatSize(MAX_READ_BYTES)} 的读取上限。`,
      relative,
      info.size
    )
  }
  const buffer = await readFile(resolved)
  if (looksBinary(buffer)) {
    throw new WorkspaceIoError('binary', '这是二进制文件，无法按文本读取。', relative, info.size)
  }

  const text = buffer.toString('utf8')
  const lines = text.split(/\r?\n/)
  const offset =
    typeof options.offset === 'number' && Number.isFinite(options.offset)
      ? Math.max(1, Math.floor(options.offset))
      : 1
  const limit =
    typeof options.limit === 'number' && Number.isFinite(options.limit)
      ? Math.max(1, Math.floor(options.limit))
      : undefined
  const start = offset - 1
  const selected = limit ? lines.slice(start, start + limit) : lines.slice(start)
  return {
    path: relative,
    content: selected.join('\n'),
    bytes: info.size,
    lineCount: lines.length,
    offset,
    returnedLines: selected.length
  }
}

export function isWorkspaceAccessError(
  error: unknown
): error is WorkspaceAccessError | WorkspaceIoError {
  return error instanceof WorkspaceAccessError || error instanceof WorkspaceIoError
}
