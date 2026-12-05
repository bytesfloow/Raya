/**
 * 常驻电脑操作工具。
 *
 * 只保留：读文件、写文件、编辑文件、文件搜索、读图片。
 * 执行命令与工具包调用由 shell 工具承担。
 *
 * 路径不再限制在会话工作区：相对路径按工作区解析，绝对路径按原样访问。
 * 只有受保护路径（数据库、密钥 / 保险库文件、内置工具包目录）一律拒绝。
 */
import { mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { expandEnvVars, isPathInsideWorkspace, stripQuotes } from '../workspace/paths'
import {
  ToolArgumentError,
  failureResult,
  textResult,
  type ToolResult
} from '../agent-tools/result'
import { POSITIVE_INT, numberParam, requiredText, textParam } from '../agent-tools/params'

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

interface ToolError extends Error {
  code?: string
}

export interface ComputerToolOptions {
  workspaceDir: string
  access: 'readwrite' | 'readonly'
  /** 一律拒绝访问的路径（数据库、密钥 / 保险库文件、内置工具包目录）。 */
  protectedPaths?: string[]
  /** 可读但不可写的路径（内置 / 用户技能目录）。 */
  readOnlyPaths?: string[]
}

/** 文件系统错误的 code 直接当稳定错误码用。 */
function errorResult(prefix: string, error: unknown): ToolResult {
  const detail = error instanceof Error ? error.message : String(error)
  if (!(error instanceof ToolArgumentError)) {
    console.error(`[raya:computer] ${prefix}: ${detail}`)
  }
  const code =
    error instanceof ToolArgumentError
      ? 'invalid_argument'
      : (error as ToolError | null)?.code
  return failureResult(`${prefix}：${detail}`, typeof code === 'string' ? code : 'failed')
}

/**
 * 解析要操作的路径：相对路径按工作区解析，绝对路径原样使用。
 * 受保护路径按「词法路径」和「已存在祖先的真实路径」双重拦截，避免符号链接绕过。
 */
async function resolvePath(
  workspaceDir: string,
  protectedPaths: string[],
  inputPath: string | undefined,
  options: { allowRoot?: boolean } = {}
): Promise<string> {
  if (typeof inputPath !== 'string' || inputPath.trim().length === 0) {
    throw new ToolArgumentError('请提供路径。')
  }
  if (inputPath.includes('\0')) throw new ToolArgumentError('路径无效。')

  const raw = expandEnvVars(stripQuotes(inputPath.trim()))
  const resolved = path.resolve(workspaceDir, raw)
  const real = await realpathOfNearestAncestor(resolved)

  for (const guard of protectedPaths) {
    if (isPathInsideWorkspace(guard, resolved) || isPathInsideWorkspace(guard, real)) {
      throw new ToolArgumentError(`拒绝访问受保护的路径：${inputPath}。数据未被修改。`)
    }
  }

  if (options.allowRoot === false && resolved === path.resolve(workspaceDir)) {
    throw new ToolArgumentError('不能把工作区根目录当作普通文件操作。数据未修改。')
  }
  return resolved
}

/** 对已存在的最深祖先取 realpath，供受保护路径比对；目标不存在也能比。 */
async function realpathOfNearestAncestor(target: string): Promise<string> {
  let current = target
  for (;;) {
    try {
      const { realpath } = await import('node:fs/promises')
      return await realpath(current)
    } catch {
      const parent = path.dirname(current)
      if (parent === current) return target
      current = parent
    }
  }
}

/** 技能目录等只读路径：读取放行，写入 / 编辑拒绝；词法与真实路径都比对。 */
async function assertWritablePath(
  readOnlyPaths: string[],
  resolved: string,
  inputPath: string
): Promise<void> {
  if (readOnlyPaths.length === 0) return
  const real = await realpathOfNearestAncestor(resolved)
  for (const guard of readOnlyPaths) {
    if (isPathInsideWorkspace(guard, resolved) || isPathInsideWorkspace(guard, real)) {
      throw new ToolArgumentError(
        `拒绝写入只读路径：${inputPath}。技能目录由用户在设置页维护，数据未被修改。`
      )
    }
  }
}

/** 展示用路径：工作区内给相对路径，工作区外给绝对路径。 */
function displayPath(workspaceDir: string, absolutePath: string): string {
  if (!isPathInsideWorkspace(workspaceDir, absolutePath)) return absolutePath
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
  workspaceDir: string,
  searchRoot: string,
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
      await collectFiles(workspaceDir, searchRoot, absolute, matcher, results, state, depth + 1)
      continue
    }
    if (!entry.isFile()) continue
    const forMatch = path.relative(searchRoot, absolute).replace(/\\/g, '/')
    if (!matcher.test(forMatch)) continue
    try {
      const info = await stat(absolute)
      results.push({ path: displayPath(workspaceDir, absolute), size: info.size })
    } catch {
      // 读取过程中消失的文件直接跳过。
    }
  }
  if (results.length >= MAX_SEARCH_RESULTS) state.truncated = true
}

export function createComputerTools(options: ComputerToolOptions): unknown[] {
  const workspaceDir = path.resolve(options.workspaceDir)
  const protectedPaths = (options.protectedPaths ?? []).map((item) => path.resolve(item))
  const readOnlyPaths = (options.readOnlyPaths ?? []).map((item) => path.resolve(item))
  const readonly = options.access === 'readonly'
  const tools: unknown[] = []

  tools.push({
    name: 'read_file',
    label: '读取文件',
    description:
      '读取文本文件。相对路径按当前工作区解析，也可以直接给绝对路径；' +
      '数据库、密钥文件与内置工具包目录拒绝访问，技能目录可读。图片请使用 read_image。',
    annotations: { readOnlyHint: true, idempotentHint: true },
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '文件路径：相对工作区或绝对路径。' },
        offset: { type: 'integer', description: '可选。从第几行开始读取，从 1 起算。' },
        limit: { type: 'integer', description: '可选。最多读取多少行。' }
      },
      required: ['path'],
      additionalProperties: false
    },
    async execute(_toolCallId: string, params: Record<string, unknown>): Promise<ToolResult> {
      try {
        const resolved = await resolvePath(
          workspaceDir,
          protectedPaths,
          requiredText(params, 'path', '文件路径'),
          { allowRoot: false }
        )
        const info = await stat(resolved)
        if (info.isDirectory()) {
          return failureResult('这是一个目录，请用 find_files 搜索目录中的文件。', 'is_directory', {
            path: displayPath(workspaceDir, resolved)
          })
        }
        if (info.size > MAX_READ_BYTES) {
          return failureResult(
            `文件过大（${formatSize(info.size)}），超过 ${formatSize(MAX_READ_BYTES)} 的读取上限。请用 offset/limit 分段读取。`,
            'too_large',
            { size: info.size }
          )
        }
        const buffer = await readFile(resolved)
        if (looksBinary(buffer)) {
          return failureResult('这是二进制文件，无法按文本读取；图片请使用 read_image。', 'binary', {
            path: displayPath(workspaceDir, resolved),
            size: info.size
          })
        }
        const text = buffer.toString('utf8')
        const lines = text.split(/\r?\n/)
        const offset = numberParam(params, 'offset', POSITIVE_INT) ?? 1
        const limit = numberParam(params, 'limit', POSITIVE_INT)
        const start = offset - 1
        const selected = limit ? lines.slice(start, start + limit) : lines.slice(start)
        const body = selected.join('\n')
        const header =
          limit || offset > 1
            ? `文件：${displayPath(workspaceDir, resolved)}（第 ${offset}–${offset + selected.length - 1} 行，共 ${lines.length} 行）\n\n`
            : `文件：${displayPath(workspaceDir, resolved)}（${lines.length} 行，${formatSize(info.size)}）\n\n`
        return textResult(header + body, {
          ok: true,
          path: displayPath(workspaceDir, resolved),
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
      '把文本写入文件；父目录不存在时自动创建。相对路径按当前工作区解析，也可以直接给绝对路径。' +
      '会覆盖已有文件；数据库、密钥文件与内置工具包目录拒绝访问，技能目录只读。',
    annotations: { destructiveHint: true },
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '文件路径：相对工作区或绝对路径。' },
        content: { type: 'string', description: '要写入的 UTF-8 文本。' }
      },
      required: ['path', 'content'],
      additionalProperties: false
    },
    async execute(_toolCallId: string, params: Record<string, unknown>): Promise<ToolResult> {
      if (readonly) {
        return failureResult('当前会话对文件是只读的，不能写入文件。数据未被修改。', 'readonly')
      }
      try {
        const inputPath = requiredText(params, 'path', '文件路径')
        const resolved = await resolvePath(
          workspaceDir,
          protectedPaths,
          inputPath,
          { allowRoot: false }
        )
        await assertWritablePath(readOnlyPaths, resolved, inputPath)
        const content = textParam(params, 'content', { trim: false }) ?? ''
        const bytes = Buffer.byteLength(content, 'utf8')
        if (bytes > MAX_WRITE_BYTES) {
          return failureResult(
            `写入内容过大（${formatSize(bytes)}），超过 ${formatSize(MAX_WRITE_BYTES)} 上限。数据未被修改。`,
            'too_large',
            { size: bytes }
          )
        }
        await mkdir(path.dirname(resolved), { recursive: true })
        await writeFile(resolved, content, 'utf8')
        return textResult(`已写入文件：${displayPath(workspaceDir, resolved)}（${formatSize(bytes)}）。`, {
          ok: true,
          path: displayPath(workspaceDir, resolved),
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
      '对文本文件做精确文本替换。每个 oldText 必须在原文件中唯一出现。可以一次传多个 edits；' +
      '相对路径按当前工作区解析，也可以直接给绝对路径。',
    annotations: { destructiveHint: true },
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '文件路径：相对工作区或绝对路径。' },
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
    async execute(_toolCallId: string, params: Record<string, unknown>): Promise<ToolResult> {
      if (readonly) {
        return failureResult('当前会话对文件是只读的，不能编辑文件。数据未被修改。', 'readonly')
      }
      try {
        const inputPath = requiredText(params, 'path', '文件路径')
        const resolved = await resolvePath(
          workspaceDir,
          protectedPaths,
          inputPath,
          { allowRoot: false }
        )
        await assertWritablePath(readOnlyPaths, resolved, inputPath)
        const info = await stat(resolved)
        if (info.isDirectory()) {
          return failureResult('目标是目录，不能编辑。', 'is_directory')
        }
        if (info.size > MAX_READ_BYTES) {
          return failureResult('文件过大，已拒绝编辑。数据未被修改。', 'too_large')
        }
        const original = await readFile(resolved, 'utf8')
        const edits = Array.isArray(params.edits) ? params.edits : []
        if (edits.length === 0) {
          return failureResult('edits 不能为空。', 'empty_edits')
        }
        let next = original
        let applied = 0
        for (const raw of edits as Array<Record<string, unknown>>) {
          const oldText = textParam(raw, 'oldText', { trim: false }) ?? ''
          const newText = textParam(raw, 'newText', { trim: false }) ?? ''
          if (!oldText) {
            return failureResult('oldText 不能为空。数据未被修改。', 'empty_old_text')
          }
          const first = next.indexOf(oldText)
          if (first === -1) {
            return failureResult('没有找到 oldText，文件未被修改。', 'not_found', { applied })
          }
          if (next.indexOf(oldText, first + oldText.length) !== -1) {
            return failureResult('oldText 在原文件中出现多次，请提供更长的唯一匹配。文件未被修改。', 'not_unique', {
              applied
            })
          }
          next = `${next.slice(0, first)}${newText}${next.slice(first + oldText.length)}`
          applied += 1
        }
        const bytes = Buffer.byteLength(next, 'utf8')
        if (bytes > MAX_WRITE_BYTES) {
          return failureResult('编辑后内容过大，已拒绝写入。数据未被修改。', 'too_large')
        }
        await writeFile(resolved, next, 'utf8')
        return textResult(
          `已编辑文件：${displayPath(workspaceDir, resolved)}（${applied} 处替换，${formatSize(bytes)}）。`,
          { ok: true, path: displayPath(workspaceDir, resolved), applied, bytes }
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
      '按 glob 模式搜索文件，例如 *.md、src/**/*.ts。起点默认是当前工作区，也可以给绝对路径。' +
      '不跟随符号链接，最多访问 5000 个条目。',
    annotations: { readOnlyHint: true, idempotentHint: true },
    parameters: {
      type: 'object',
      properties: {
        pattern: {
          type: 'string',
          description: 'glob 模式；省略时默认为 **/*，列出目录下所有文件。'
        },
        path: { type: 'string', description: '可选。搜索起始目录：相对工作区或绝对路径。' },
        maxResults: {
          type: 'integer',
          description: `可选。最多返回多少条，默认 ${MAX_SEARCH_RESULTS}。`
        }
      },
      additionalProperties: false
    },
    async execute(_toolCallId: string, params: Record<string, unknown>): Promise<ToolResult> {
      try {
        const start = await resolvePath(workspaceDir, protectedPaths, textParam(params, 'path') ?? '.', {
          allowRoot: true
        })
        const info = await stat(start)
        if (!info.isDirectory()) {
          return failureResult('搜索起点不是目录。', 'not_directory')
        }
        const pattern = textParam(params, 'pattern') ?? '**/*'
        const matcher = globToRegExp(pattern)
        const results: Array<{ path: string; size: number }> = []
        const state = { visited: 0, truncated: false }
        await collectFiles(workspaceDir, start, start, matcher, results, state, 0)
        const limit = Math.min(
          MAX_SEARCH_RESULTS,
          numberParam(params, 'maxResults', POSITIVE_INT) ?? MAX_SEARCH_RESULTS
        )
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
      '读取一张图片（png / jpeg / gif / webp），把图片内容返回给模型。' +
      '相对路径按当前工作区解析，也可以直接给绝对路径。',
    annotations: { readOnlyHint: true },
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '图片路径：相对工作区或绝对路径。' }
      },
      required: ['path'],
      additionalProperties: false
    },
    async execute(_toolCallId: string, params: Record<string, unknown>): Promise<ToolResult> {
      try {
        const resolved = await resolvePath(
          workspaceDir,
          protectedPaths,
          requiredText(params, 'path', '图片路径'),
          { allowRoot: false }
        )
        const info = await stat(resolved)
        if (info.isDirectory()) {
          return failureResult('目标是目录，不是图片。', 'is_directory')
        }
        if (info.size > MAX_IMAGE_BYTES) {
          return failureResult(
            `图片过大（${formatSize(info.size)}），超过 ${formatSize(MAX_IMAGE_BYTES)} 上限。`,
            'too_large',
            { size: info.size }
          )
        }
        const mimeType = IMAGE_MIME[path.extname(resolved).toLowerCase()]
        if (!mimeType) {
          return failureResult('不支持的图片格式；只支持 png / jpeg / gif / webp。', 'unsupported_type')
        }
        const buffer = await readFile(resolved)
        const shown = displayPath(workspaceDir, resolved)
        return {
          content: [
            { type: 'text', text: `图片：${shown}（${formatSize(info.size)}，${mimeType}）` },
            { type: 'image', data: buffer.toString('base64'), mimeType }
          ],
          details: {
            ok: true,
            path: shown,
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
