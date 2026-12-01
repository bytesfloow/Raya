/**
 * 常驻电脑操作工具。
 *
 * 只保留：读文件、写文件、编辑文件、文件搜索、读图片。
 * 不提供开放 shell；应用与模型能力由各自的常驻工具承担。
 * 所有路径都限制在当前会话工作区内，越权直接拒绝且不写盘。
 */
import { mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { resolveWorkspacePath, WorkspaceAccessError } from '../workspace/paths'

const MAX_READ_BYTES = 1024 * 1024
const MAX_WRITE_BYTES = 1024 * 1024
const MAX_IMAGE_BYTES = 10 * 1024 * 1024
const MAX_SEARCH_RESULTS = 200
const MAX_SEARCH_ENTRIES = 5000
const MAX_SEARCH_DEPTH = 10

const IMAGE_MIME: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp'
}

interface TextPart {
  type: 'text'
  text: string
}

interface ImagePart {
  type: 'image'
  data: string
  mimeType: string
}

interface ToolResult {
  content: Array<TextPart | ImagePart>
  details: Record<string, unknown>
  isError?: boolean
}

export interface ComputerToolOptions {
  workspaceDir: string
  access: 'readwrite' | 'readonly'
}

function textResult(
  text: string,
  details: Record<string, unknown> = {},
  isError = false
): ToolResult {
  return { content: [{ type: 'text', text }], details, isError }
}

function errorResult(prefix: string, error: unknown): ToolResult {
  const detail = error instanceof Error ? error.message : String(error)
  // details.error 必须是稳定 code：文件系统错误用 errno，工作区拒绝用 WORKSPACE_ACCESS_DENIED。
  const code = (error as { code?: unknown } | null)?.code
  if (!(error instanceof WorkspaceAccessError)) {
    console.error(`[raya:computer] ${prefix}: ${detail}`)
  }
  return textResult(
    `${prefix}：${detail}`,
    { ok: false, error: typeof code === 'string' ? code : 'failed' },
    true
  )
}

function relativeToWorkspace(workspaceDir: string, absolutePath: string): string {
  const relative = path.relative(workspaceDir, absolutePath)
  return (relative || '.').replace(/\\/g, '/')
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} 字节`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

function looksBinary(buffer: Buffer): boolean {
  const sample = buffer.subarray(0, Math.min(buffer.length, 8000))
  return sample.includes(0)
}

function globToRegExp(pattern: string): RegExp {
  const normalized = pattern.trim().replace(/\\/g, '/')
  const withPrefix = normalized.includes('/') ? normalized : `**/${normalized}`
  let regex = ''
  for (let index = 0; index < withPrefix.length; index += 1) {
    const char = withPrefix[index]
    if (char === '*') {
      if (withPrefix[index + 1] === '*') {
        if (withPrefix[index + 2] === '/') {
          regex += '(?:.*/)?'
          index += 2
        } else {
          regex += '.*'
          index += 1
        }
      } else {
        regex += '[^/]*'
      }
      continue
    }
    if (char === '?') {
      regex += '[^/]'
      continue
    }
    regex += char.replace(/[.+^${}()|[\]\\]/g, '\\$&')
  }
  return new RegExp(`^${regex}$`, 'i')
}

async function collectFiles(
  root: string,
  current: string,
  matcher: RegExp,
  results: Array<{ path: string; size: number }>,
  state: { visited: number; truncated: boolean },
  depth: number
): Promise<void> {
  if (depth > MAX_SEARCH_DEPTH || state.truncated) return
  let entries
  try {
    entries = await readdir(current, { withFileTypes: true })
  } catch {
    return
  }
  for (const entry of entries) {
    if (state.truncated) return
    state.visited += 1
    if (state.visited > MAX_SEARCH_ENTRIES) {
      state.truncated = true
      return
    }
    const absolute = path.join(current, entry.name)
    if (entry.isSymbolicLink()) continue
    if (entry.isDirectory()) {
      await collectFiles(root, absolute, matcher, results, state, depth + 1)
      continue
    }
    if (!entry.isFile()) continue
    const relative = relativeToWorkspace(root, absolute)
    if (!matcher.test(relative)) continue
    try {
      const info = await stat(absolute)
      results.push({ path: relative, size: info.size })
    } catch {
      // 读取过程中消失的文件直接跳过。
    }
    if (results.length >= MAX_SEARCH_RESULTS) {
      state.truncated = true
      return
    }
  }
}

export const COMPUTER_TOOL_NAMES = [
  'read_file',
  'write_file',
  'edit_file',
  'find_files',
  'read_image'
] as const

export function createComputerTools(options: ComputerToolOptions): unknown[] {
  const workspaceDir = path.resolve(options.workspaceDir)
  const readonly = options.access === 'readonly'
  const tools: unknown[] = []

  tools.push({
    name: 'read_file',
    label: '读取文件',
    description:
      '读取当前工作区内的文本文件。路径相对于工作区根目录；不能读取工作区以外的文件。' +
      '图片请使用 read_image。',
    promptSnippet: '读取当前工作区中的文本文件。',
    exposure: 'direct',
    annotations: { readOnlyHint: true, idempotentHint: true },
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '相对于工作区根目录的文件路径。' },
        offset: { type: 'integer', description: '可选。从第几行开始读取，从 1 起算。' },
        limit: { type: 'integer', description: '可选。最多读取多少行。' }
      },
      required: ['path'],
      additionalProperties: false
    },
    async execute(_toolCallId: string, params: Record<string, any>): Promise<ToolResult> {
      try {
        const resolved = await resolveWorkspacePath(workspaceDir, String(params.path ?? ''), {
          allowRoot: false
        })
        const info = await stat(resolved)
        if (info.isDirectory()) {
          return textResult('这是一个目录，请用 find_files 搜索目录中的文件。', {
            ok: false,
            error: 'is_directory',
            path: relativeToWorkspace(workspaceDir, resolved)
          }, true)
        }
        if (info.size > MAX_READ_BYTES) {
          return textResult(
            `文件过大（${formatSize(info.size)}），超过 ${formatSize(MAX_READ_BYTES)} 的读取上限。请用 offset/limit 分段读取。`,
            { ok: false, error: 'too_large', size: info.size },
            true
          )
        }
        const buffer = await readFile(resolved)
        if (looksBinary(buffer)) {
          return textResult('这是二进制文件，无法按文本读取；图片请使用 read_image。', {
            ok: false,
            error: 'binary',
            path: relativeToWorkspace(workspaceDir, resolved),
            size: info.size
          }, true)
        }
        const text = buffer.toString('utf8')
        const lines = text.split(/\r?\n/)
        const offsetRaw = params.offset
        const limitRaw = params.limit
        const offset =
          typeof offsetRaw === 'number' && Number.isFinite(offsetRaw)
            ? Math.max(1, Math.floor(offsetRaw))
            : 1
        const limit =
          typeof limitRaw === 'number' && Number.isFinite(limitRaw)
            ? Math.max(1, Math.floor(limitRaw))
            : undefined
        const start = offset - 1
        const selected = limit ? lines.slice(start, start + limit) : lines.slice(start)
        const body = selected.join('\n')
        const header =
          limit || offset > 1
            ? `文件：${relativeToWorkspace(workspaceDir, resolved)}（第 ${offset}–${offset + selected.length - 1} 行，共 ${lines.length} 行）\n\n`
            : `文件：${relativeToWorkspace(workspaceDir, resolved)}（${lines.length} 行，${formatSize(info.size)}）\n\n`
        return textResult(header + body, {
          ok: true,
          path: relativeToWorkspace(workspaceDir, resolved),
          bytes: info.size,
          lineCount: lines.length,
          offset,
          returnedLines: selected.length
        })
      } catch (error) {
        return errorResult('读取文件失败', error)
      }
    }
  })

  tools.push({
    name: 'write_file',
    label: '写入文件',
    description:
      '把文本写入当前工作区内的文件；父目录不存在时会在工作区内自动创建。' +
      '不能写入工作区以外的路径。',
    promptSnippet: '在当前工作区中写入文件。',
    exposure: 'direct',
    annotations: { destructiveHint: true },
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '相对于工作区根目录的文件路径。' },
        content: { type: 'string', description: '要写入的 UTF-8 文本。' }
      },
      required: ['path', 'content'],
      additionalProperties: false
    },
    async execute(_toolCallId: string, params: Record<string, any>): Promise<ToolResult> {
      if (readonly) {
        return textResult('当前会话对工作区是只读的，不能写入文件。数据未被修改。', {
          ok: false,
          error: 'readonly'
        }, true)
      }
      try {
        const resolved = await resolveWorkspacePath(workspaceDir, String(params.path ?? ''), {
          allowRoot: false
        })
        const content =
          typeof params.content === 'string' ? params.content : String(params.content ?? '')
        const bytes = Buffer.byteLength(content, 'utf8')
        if (bytes > MAX_WRITE_BYTES) {
          return textResult(
            `写入内容过大（${formatSize(bytes)}），超过 ${formatSize(MAX_WRITE_BYTES)} 上限。数据未被修改。`,
            { ok: false, error: 'too_large', size: bytes },
            true
          )
        }
        await mkdir(path.dirname(resolved), { recursive: true })
        await writeFile(resolved, content, 'utf8')
        return textResult(`已写入文件：${relativeToWorkspace(workspaceDir, resolved)}（${formatSize(bytes)}）。`, {
          ok: true,
          path: relativeToWorkspace(workspaceDir, resolved),
          bytes
        })
      } catch (error) {
        return errorResult('写入文件失败', error)
      }
    }
  })

  tools.push({
    name: 'edit_file',
    label: '编辑文件',
    description:
      '对当前工作区内的一个文本文件做精确文本替换。每个 oldText 必须在原文件中唯一出现。' +
      '可以一次传多个 edits；不能编辑工作区以外的文件。',
    promptSnippet: '用精确文本替换编辑当前工作区中的文件。',
    exposure: 'direct',
    annotations: { destructiveHint: true },
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '相对于工作区根目录的文件路径。' },
        edits: {
          type: 'array',
          minItems: 1,
          description: '按顺序应用的替换列表。',
          items: {
            type: 'object',
            properties: {
              oldText: { type: 'string', description: '必须唯一匹配的原文本。' },
              newText: { type: 'string', description: '替换后的文本。' }
            },
            required: ['oldText', 'newText'],
            additionalProperties: false
          }
        }
      },
      required: ['path', 'edits'],
      additionalProperties: false
    },
    async execute(_toolCallId: string, params: Record<string, any>): Promise<ToolResult> {
      if (readonly) {
        return textResult('当前会话对工作区是只读的，不能编辑文件。数据未被修改。', {
          ok: false,
          error: 'readonly'
        }, true)
      }
      try {
        const resolved = await resolveWorkspacePath(workspaceDir, String(params.path ?? ''), {
          allowRoot: false
        })
        const info = await stat(resolved)
        if (info.isDirectory()) {
          return textResult('目标是目录，不能编辑。', { ok: false, error: 'is_directory' }, true)
        }
        if (info.size > MAX_READ_BYTES) {
          return textResult('文件过大，已拒绝编辑。数据未被修改。', {
            ok: false,
            error: 'too_large'
          }, true)
        }
        const original = await readFile(resolved, 'utf8')
        const edits = Array.isArray(params.edits) ? params.edits : []
        if (edits.length === 0) {
          return textResult('edits 不能为空。', { ok: false, error: 'empty_edits' }, true)
        }
        let next = original
        let applied = 0
        for (const raw of edits as Array<Record<string, unknown>>) {
          const oldText = typeof raw.oldText === 'string' ? raw.oldText : ''
          const newText = typeof raw.newText === 'string' ? raw.newText : ''
          if (!oldText) {
            return textResult('oldText 不能为空。数据未被修改。', {
              ok: false,
              error: 'empty_old_text'
            }, true)
          }
          const first = next.indexOf(oldText)
          if (first === -1) {
            return textResult('没有找到 oldText，文件未被修改。', {
              ok: false,
              error: 'not_found',
              applied
            }, true)
          }
          if (next.indexOf(oldText, first + oldText.length) !== -1) {
            return textResult('oldText 在原文件中出现多次，请提供更长的唯一匹配。文件未被修改。', {
              ok: false,
              error: 'not_unique',
              applied
            }, true)
          }
          next = `${next.slice(0, first)}${newText}${next.slice(first + oldText.length)}`
          applied += 1
        }
        const bytes = Buffer.byteLength(next, 'utf8')
        if (bytes > MAX_WRITE_BYTES) {
          return textResult('编辑后内容过大，已拒绝写入。数据未被修改。', {
            ok: false,
            error: 'too_large'
          }, true)
        }
        await writeFile(resolved, next, 'utf8')
        return textResult(
          `已编辑文件：${relativeToWorkspace(workspaceDir, resolved)}（${applied} 处替换，${formatSize(bytes)}）。`,
          { ok: true, path: relativeToWorkspace(workspaceDir, resolved), applied, bytes }
        )
      } catch (error) {
        return errorResult('编辑文件失败', error)
      }
    }
  })

  tools.push({
    name: 'find_files',
    label: '搜索文件',
    description:
      '在当前工作区内按 glob 模式搜索文件，例如 *.md、src/**/*.ts。' +
      '不跟随符号链接，不会访问工作区以外的路径。',
    promptSnippet: '按 glob 搜索当前工作区中的文件。',
    exposure: 'direct',
    annotations: { readOnlyHint: true, idempotentHint: true },
    parameters: {
      type: 'object',
      properties: {
        pattern: {
          type: 'string',
          description: 'glob 模式；省略时默认为 **/*，列出工作区文件。'
        },
        path: { type: 'string', description: '可选。相对于工作区根目录的起始目录。' },
        maxResults: {
          type: 'integer',
          description: `可选。最多返回多少条，默认 ${MAX_SEARCH_RESULTS}。`
        }
      },
      additionalProperties: false
    },
    async execute(_toolCallId: string, params: Record<string, any>): Promise<ToolResult> {
      try {
        const start = await resolveWorkspacePath(
          workspaceDir,
          params.path === undefined || params.path === '' ? '.' : String(params.path),
          { allowRoot: true }
        )
        const info = await stat(start)
        if (!info.isDirectory()) {
          return textResult('搜索起点不是目录。', { ok: false, error: 'not_directory' }, true)
        }
        const pattern =
          typeof params.pattern === 'string' && params.pattern.trim()
            ? params.pattern.trim()
            : '**/*'
        const matcher = globToRegExp(pattern)
        const results: Array<{ path: string; size: number }> = []
        const state = { visited: 0, truncated: false }
        await collectFiles(workspaceDir, start, matcher, results, state, 0)
        const limitRaw = params.maxResults
        const limit =
          typeof limitRaw === 'number' && Number.isFinite(limitRaw)
            ? Math.min(MAX_SEARCH_RESULTS, Math.max(1, Math.floor(limitRaw)))
            : MAX_SEARCH_RESULTS
        const visible = results.slice(0, limit)
        const truncated = state.truncated || results.length > visible.length
        const lines =
          visible.length === 0
            ? '没有找到匹配的文件。'
            : visible.map((item) => `- ${item.path}（${formatSize(item.size)}）`).join('\n')
        return textResult(
          `搜索模式：${pattern}\n结果：${visible.length} 个${truncated ? '（已截断）' : ''}\n${lines}`,
          {
            ok: true,
            pattern,
            count: visible.length,
            truncated,
            files: visible
          }
        )
      } catch (error) {
        return errorResult('搜索文件失败', error)
      }
    }
  })

  tools.push({
    name: 'read_image',
    label: '读取图片',
    description:
      '读取当前工作区内的一张图片（png / jpeg / gif / webp），把图片内容返回给模型。' +
      '不能读取工作区以外的图片。',
    promptSnippet: '读取当前工作区中的图片。',
    exposure: 'direct',
    annotations: { readOnlyHint: true },
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '相对于工作区根目录的图片路径。' }
      },
      required: ['path'],
      additionalProperties: false
    },
    async execute(_toolCallId: string, params: Record<string, any>): Promise<ToolResult> {
      try {
        const resolved = await resolveWorkspacePath(workspaceDir, String(params.path ?? ''), {
          allowRoot: false
        })
        const info = await stat(resolved)
        if (info.isDirectory()) {
          return textResult('目标是目录，不是图片。', { ok: false, error: 'is_directory' }, true)
        }
        if (info.size > MAX_IMAGE_BYTES) {
          return textResult(
            `图片过大（${formatSize(info.size)}），超过 ${formatSize(MAX_IMAGE_BYTES)} 上限。`,
            { ok: false, error: 'too_large', size: info.size },
            true
          )
        }
        const mimeType = IMAGE_MIME[path.extname(resolved).toLowerCase()]
        if (!mimeType) {
          return textResult('不支持的图片格式；只支持 png / jpeg / gif / webp。', {
            ok: false,
            error: 'unsupported_type'
          }, true)
        }
        const buffer = await readFile(resolved)
        const relative = relativeToWorkspace(workspaceDir, resolved)
        return {
          content: [
            { type: 'text', text: `图片：${relative}（${formatSize(info.size)}，${mimeType}）` },
            { type: 'image', data: buffer.toString('base64'), mimeType }
          ],
          details: {
            ok: true,
            path: relative,
            bytes: info.size,
            mimeType
          }
        }
      } catch (error) {
        return errorResult('读取图片失败', error)
      }
    }
  })

  return tools
}