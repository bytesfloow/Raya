/**
 * 将用户提供的路径限制在某个工作区目录内。
 * 越权（绝对路径、.. 穿越、符号链接逃逸等）一律拒绝，且在拒绝前不进行写操作。
 */
import { lstat, realpath } from 'node:fs/promises'
import path from 'node:path'

export class WorkspaceAccessError extends Error {
  readonly code = 'WORKSPACE_ACCESS_DENIED' as const

  constructor(message: string) {
    super(message)
    this.name = 'WorkspaceAccessError'
  }
}

export function taskWorkspaceDir(
  workspaceRoot: string,
  organizationId: string,
  taskId: string
): string {
  return path.join(workspaceRoot, 'orgs', organizationId, 'tasks', taskId)
}

function normalizeCompare(p: string): string {
  const resolved = path.resolve(p)
  const trimmed =
    resolved.length > 1 && (resolved.endsWith('\\') || resolved.endsWith('/'))
      ? resolved.replace(/[\\/]+$/, '')
      : resolved
  return process.platform === 'win32' ? trimmed.toLowerCase() : trimmed
}

export function isPathInsideWorkspace(workspaceRoot: string, targetPath: string): boolean {
  const root = normalizeCompare(workspaceRoot)
  const target = normalizeCompare(targetPath)
  if (target === root) return true
  return target.startsWith(root + path.sep)
}

export function stripQuotes(token: string): string {
  const value = token.trim()
  if (
    (value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
    (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
  ) {
    return value.slice(1, -1)
  }
  return value
}

export function expandEnvVars(token: string): string {
  let value = token.replace(/^~(?=$|[\\/])/, process.env.USERPROFILE ?? process.env.HOME ?? '~')
  value = value.replace(/%([^%]+)%/g, (match, name: string) => {
    const found = process.env[name]
    return found ?? match
  })
  value = value.replace(/\$env:([A-Za-z_][A-Za-z0-9_]*)/gi, (match, name: string) => {
    const found = process.env[name]
    return found ?? match
  })
  return value
}

export function isPathLikeToken(token: string): boolean {
  const value = token.trim()
  if (!value) return false
  if (value === '.' || value === '..') return true
  if (value.startsWith('~')) return true
  if (value.includes('..')) return true
  if (/[\\/]/.test(value)) return true
  if (/^[a-zA-Z]:/.test(value)) return true
  return false
}

export function extractCommandPathCandidates(command: string): string[] {
  const candidates: string[] = []
  const add = (raw: string | undefined, fallback?: string) => {
    if (raw && raw.trim()) {
      candidates.push(stripQuotes(raw))
      return
    }
    if (fallback) candidates.push(fallback)
  }

  const redir = /(?:\d*)(?:>>?|<<?)(?![&=])\s*([^\s&|;]+|"[^"]+"|'[^']+')/g
  let match: RegExpExecArray | null
  while ((match = redir.exec(command))) add(match[1])

  const cd =
    /(?:^|[\s;&|(])(?:cd|chdir|set-location|push-location|sl)\b(?:\s+\/[dD])?\s*(?:-(?:Path|LiteralPath)\s+)?([^\s&|;]+|"[^"]+"|'[^']+')?/gi
  while ((match = cd.exec(command))) add(match[1], '~')

  const tokenRe = /"([^"]+)"|'([^']+)'|`([^`]+)`|([^\s&|;<>()]+)/g
  while ((match = tokenRe.exec(command))) {
    const token = match[1] ?? match[2] ?? match[3] ?? match[4] ?? ''
    const expanded = expandEnvVars(stripQuotes(token))
    if (isPathLikeToken(token) || isPathLikeToken(expanded)) add(token)
  }

  return [...new Set(candidates)]
}

const LINK_COMMAND = /(?:^|[\s;&|(])(?:mklink|\bln\b|subst|fsutil|New-Item)\b/i
const LINK_FLAGS = /(?:-ItemType|-Type)\s+(?:SymbolicLink|Junction|HardLink)/i

export function findForbiddenCommandReason(command: string): string | null {
  if (/\bpop-location\b/i.test(command)) {
    return '拒绝执行 pop-location：它可能把工作目录切出当前任务工作区。数据未被修改。'
  }
  if (LINK_COMMAND.test(command) && (LINK_FLAGS.test(command) || /mklink|\bln\b|\bsubst\b|\bfsutil\b/i.test(command))) {
    return '拒绝执行可能把工作区路径链接到工作区之外的命令（如 mklink、符号链接、junction、subst）。数据未被修改。'
  }
  return null
}

async function nearestExistingAncestor(target: string): Promise<{ path: string; rest: string } | null> {
  let current = target
  const parts: string[] = []
  for (;;) {
    try {
      await lstat(current)
      return { path: current, rest: parts.length > 0 ? path.join(...parts) : '' }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code !== 'ENOENT') throw error
    }
    const parent = path.dirname(current)
    if (parent === current) return null
    parts.unshift(path.basename(current))
    current = parent
  }
}

export async function resolveWorkspacePath(
  workspaceRoot: string,
  inputPath: string | undefined | null,
  options: { allowRoot?: boolean } = {}
): Promise<string> {
  const allowRoot = options.allowRoot ?? true
  if (typeof inputPath !== 'string' || inputPath.trim().length === 0) {
    throw new WorkspaceAccessError('请提供工作区内的路径。数据未被修改。')
  }
  if (inputPath.includes('\0')) {
    throw new WorkspaceAccessError('路径无效。数据未被修改。')
  }

  const root = path.resolve(workspaceRoot)
  const raw = expandEnvVars(stripQuotes(inputPath.trim()))
  const lexical = path.resolve(root, raw)

  if (!isPathInsideWorkspace(root, lexical)) {
    throw new WorkspaceAccessError(
      `拒绝访问工作区以外的路径：${inputPath}。文件与命令只能操作当前任务工作区，数据未被修改。`
    )
  }

  let realRoot: string
  try {
    realRoot = await realpath(root)
  } catch {
    throw new WorkspaceAccessError('当前任务工作区不存在或无法访问。数据未被修改。')
  }

  const existing = await nearestExistingAncestor(lexical)
  if (!existing) {
    throw new WorkspaceAccessError(
      `拒绝访问工作区以外的路径：${inputPath}。文件与命令只能操作当前任务工作区，数据未被修改。`
    )
  }

  let realAncestor: string
  try {
    realAncestor = await realpath(existing.path)
  } catch {
    throw new WorkspaceAccessError(
      `拒绝访问工作区以外的路径：${inputPath}。文件与命令只能操作当前任务工作区，数据未被修改。`
    )
  }

  if (!isPathInsideWorkspace(realRoot, realAncestor)) {
    throw new WorkspaceAccessError(
      `拒绝访问工作区以外的路径：${inputPath}。检测到工作区外的链接或目标，数据未被修改。`
    )
  }

  const resolved = existing.rest ? path.resolve(realAncestor, existing.rest) : realAncestor
  if (!isPathInsideWorkspace(realRoot, resolved)) {
    throw new WorkspaceAccessError(
      `拒绝访问工作区以外的路径：${inputPath}。文件与命令只能操作当前任务工作区，数据未被修改。`
    )
  }

  if (!allowRoot && normalizeCompare(resolved) === normalizeCompare(realRoot)) {
    throw new WorkspaceAccessError('不能把工作区根目录当作普通文件操作。数据未被修改。')
  }

  return resolved
}

export async function assertCommandStaysInWorkspace(
  workspaceRoot: string,
  command: string
): Promise<void> {
  const trimmed = command.trim()
  if (!trimmed) {
    throw new WorkspaceAccessError('请提供要在工作区内执行的命令。数据未被修改。')
  }
  const forbidden = findForbiddenCommandReason(trimmed)
  if (forbidden) throw new WorkspaceAccessError(forbidden)

  const root = path.resolve(workspaceRoot)
  const candidates = extractCommandPathCandidates(trimmed)
  for (const candidate of candidates) {
    const expanded = expandEnvVars(candidate)
    if (!isPathLikeToken(candidate) && !isPathLikeToken(expanded)) continue
    const lexical = path.resolve(root, expanded)
    if (!isPathInsideWorkspace(root, lexical)) {
      throw new WorkspaceAccessError(
        `拒绝访问工作区以外的路径：${candidate}。命令只能操作当前任务工作区，数据未被修改。`
      )
    }
    try {
      await resolveWorkspacePath(workspaceRoot, expanded)
    } catch (error) {
      if (error instanceof WorkspaceAccessError) {
        const missingWorkspace = error.message.includes('工作区不存在')
        if (missingWorkspace) throw error
        // 词法上已在工作区内、目标尚未创建时，resolve 可能因中间目录不存在而失败；
        // 前面的 lexical 检查已经拦住了越权路径。
        if (!isPathInsideWorkspace(root, lexical)) throw error
        continue
      }
      throw error
    }
  }
}
