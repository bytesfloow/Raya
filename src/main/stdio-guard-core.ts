import { appendFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'

/**
 * stdio 守卫的纯 node 部分：不 import electron，方便脚本层回归直接驱动。
 *
 * 背景见 stdio-guard.ts。这里只做两件事：
 *   1. 把一个 stream 包装成「断流后静默丢弃」，并把断流原因写进诊断日志；
 *   2. 诊断日志的写入器（目录延迟解析 + ready 前先缓冲）。
 */

export type StdioName = 'stdout' | 'stderr'

/** 对端已经没人读的输出错误：继续写只会重复报错，应当静默停写。 */
export const BROKEN_CODES: ReadonlySet<string> = new Set([
  'EPIPE',
  'ERR_STREAM_DESTROYED',
  'ERR_STREAM_CLOSED',
  'ERR_STREAM_WRITE_AFTER_END',
  'ECONNRESET',
  // 关掉控制台宿主 / 句柄被回收时 Windows 上看到的错误码。
  'EIO',
  'EBADF',
  'ENXIO'
])

/** 连续这么多次非断流类写失败，也当成通道不可用：高频路径不能无界写日志。 */
export const CONSECUTIVE_FAILURE_LIMIT = 3

/** ready 之前最多先攒这么多行诊断，避免Raya 起不来时无界增长。 */
const MAX_BUFFERED_LINES = 200

export interface StdioGuard {
  broken: boolean
  failures: number
}

export function createStdioGuard(): StdioGuard {
  return { broken: false, failures: 0 }
}

function errorCode(error: unknown): string | null {
  const code = (error as NodeJS.ErrnoException | null | undefined)?.code
  return typeof code === 'string' ? code : null
}

function describe(error: unknown): string {
  if (error instanceof Error) return `${errorCode(error) ?? 'ERR'} ${error.message}`
  return String(error)
}

export function isBrokenError(error: unknown): boolean {
  const code = errorCode(error)
  return code !== null && BROKEN_CODES.has(code)
}

export interface DiagnosticsLogger {
  record: (message: string) => void
  /** 目录可解析后调用一次，把 ready 之前攒下的行落盘。 */
  flush: () => void
}

/**
 * 诊断日志写入器。目录由 `resolveDir` 在每次真正要写时解析：
 * ready 之前 `app.getPath('logs')` 还不可用，此时先缓冲，等 flush 再落盘。
 */
export function createDiagnosticsLogger(
  resolveDir: () => string | null,
  fileName = 'main-stdio.log'
): DiagnosticsLogger {
  let filePath: string | null = null
  const buffered: string[] = []

  const resolveFile = (): string | null => {
    if (filePath) return filePath
    const dir = resolveDir()
    if (!dir) return null
    try {
      mkdirSync(dir, { recursive: true })
      filePath = join(dir, fileName)
    } catch {
      return null
    }
    return filePath
  }

  const write = (line: string): void => {
    const target = resolveFile()
    if (!target) {
      if (buffered.length < MAX_BUFFERED_LINES) buffered.push(line)
      return
    }
    while (buffered.length > 0) {
      const pending = buffered.shift()
      if (pending !== undefined) appendLine(target, pending)
    }
    appendLine(target, line)
  }

  return {
    record(message: string): void {
      write(`${new Date().toISOString()} ${message}`)
    },
    flush(): void {
      const target = resolveFile()
      if (!target) return
      while (buffered.length > 0) {
        const pending = buffered.shift()
        if (pending !== undefined) appendLine(target, pending)
      }
    }
  }
}

/** 任何写失败都吞掉：这是诊断信息，不能因为记录失败再崩一次。 */
function appendLine(filePath: string, line: string): void {
  try {
    appendFileSync(filePath, `${line}\n`)
  } catch {
    // 目录不可写时放弃记录。
  }
}

export interface StreamGuardOptions {
  name: StdioName
  stream: unknown
  guard: StdioGuard
  record: (message: string) => void
}

function isWriteStream(value: unknown): value is NodeJS.WriteStream {
  if (typeof value !== 'object' || value === null) return false
  const candidate = value as { write?: unknown }
  return typeof candidate.write === 'function'
}

/**
 * 给一个 stream 装上守卫：
 *   - 断流类错误（BROKEN_CODES）一次即标记不可用；
 *   - 其它错误先记录，连续 CONSECUTIVE_FAILURE_LIMIT 次也降级为不可用，
 *     避免每次写都同步 appendFileSync 导致日志无界增长 + 主进程同步 IO 抖动。
 */
export function installStreamGuard({ name, stream, guard, record }: StreamGuardOptions): void {
  const markBroken = (reason: string): void => {
    if (guard.broken) return
    guard.broken = true
    record(`${name} unusable (${reason}); further ${name} writes are dropped`)
  }

  const noteFailure = (error: unknown, phase: string): void => {
    if (isBrokenError(error)) {
      markBroken(describe(error))
      return
    }
    guard.failures += 1
    record(`${name} ${phase}: ${describe(error)}`)
    if (guard.failures >= CONSECUTIVE_FAILURE_LIMIT) {
      markBroken(`repeated write failures (${guard.failures}x, last ${describe(error)})`)
    }
  }

  if (!isWriteStream(stream)) {
    markBroken('stream unavailable')
    return
  }

  // 关键一步：流错误有监听器就不会升级成 uncaughtException。
  stream.on('error', (error: Error) => {
    noteFailure(error, 'write failed')
  })

  if (stream.destroyed || stream.writableEnded) markBroken('already ended')

  const original = stream.write.bind(stream)
  const guarded = function guardedWrite(this: unknown, ...args: unknown[]): boolean {
    const last = args.length > 0 ? args[args.length - 1] : undefined
    const done = typeof last === 'function' ? (last as (error?: Error | null) => void) : null

    if (guard.broken) {
      if (done) process.nextTick(done, null)
      return true
    }

    try {
      const result = (original as (...rest: unknown[]) => boolean)(...args)
      guard.failures = 0
      return result
    } catch (error) {
      // 同步 EPIPE（例如 SyncWriteStream 直接写 fd 时）也走同一条降级路径。
      noteFailure(error, 'write threw')
      if (done) process.nextTick(done, null)
      return true
    }
  }

  stream.write = guarded as typeof stream.write
}

/** 把子进程输出转发到 stream；通道断开后静默丢弃。 */
export function writeThrough(guard: StdioGuard, stream: NodeJS.WriteStream, text: string): void {
  if (guard.broken) return
  stream.write(text)
}