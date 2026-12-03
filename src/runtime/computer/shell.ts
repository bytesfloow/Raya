/**
 * 常驻 shell 工具（Windows PowerShell）。
 *
 * - agent 直接按命令名调用应用：PATH 最前面是应用 bin 目录，命令由生成的 .cmd 入口转发；
 * - cwd 是当前会话工作区，命令不限制在工作区内（权限由用户创建应用时自行兜底）；
 * - 有超时、输出上限，取消或超时会连同子进程树一起结束。
 */
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { POSITIVE_INT, numberParam, requiredText } from '../agent-tools/params'
import { failureResult, type ToolResult } from '../agent-tools/result'

const DEFAULT_TIMEOUT_MS = 120_000
const MAX_TIMEOUT_MS = 600_000
const MAX_OUTPUT_BYTES = 256 * 1024

export interface ShellToolOptions {
  workspaceDir: string
  /** 应用命令入口目录，拼在 PATH 最前面。 */
  binDir: string
  /** 每次执行前的准备动作，例如把新建的应用同步成命令入口。 */
  beforeRun?: () => Promise<void>
}

interface ShellRunResult {
  exitCode: number | null
  output: string
  truncated: boolean
  timedOut: boolean
  cancelled: boolean
  durationMs: number
}

function killTree(pid: number | undefined): void {
  if (!pid) return
  const killer = spawn(
    'taskkill',
    ['/pid', String(pid), '/T', '/F'],
    { windowsHide: true, stdio: 'ignore' }
  )
  killer.on('error', () => undefined)
}

function runPowerShell(command: string, options: ShellToolOptions, timeoutMs: number, signal?: AbortSignal): Promise<ShellRunResult> {
  const startedAt = Date.now()
  const scriptPath = path.join(os.tmpdir(), `raya-shell-${randomUUID()}.ps1`)
  // 用临时脚本而不是 -Command：报错里只出现用户命令的行号，不会把编码前缀重复一遍。
  const script = [
    "[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; $ProgressPreference='SilentlyContinue'",
    command,
    ''
  ].join('\n')
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: `${options.binDir}${path.delimiter}${process.env.PATH ?? ''}`,
    RAYA_BIN_DIR: options.binDir
  }
  delete env.ELECTRON_RUN_AS_NODE

  return writeFile(scriptPath, script, 'utf8').then(
    () => execute(scriptPath),
    (error: unknown) => {
      const detail = error instanceof Error ? error.message : String(error)
      return {
        exitCode: null,
        output: `无法创建临时脚本：${detail}\n`,
        truncated: false,
        timedOut: false,
        cancelled: false,
        durationMs: Date.now() - startedAt
      }
    }
  )

  function execute(file: string): Promise<ShellRunResult> {
    return new Promise<ShellRunResult>((resolve) => {
      const child = spawn(
        'powershell.exe',
        ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', file],
        {
          cwd: options.workspaceDir,
          env,
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'pipe']
        }
      )

      let output = Buffer.alloc(0)
      let truncated = false
      let timedOut = false
      let cancelled = false
      let settled = false
      let timer: NodeJS.Timeout | null = null

      const append = (chunk: Buffer): void => {
        if (output.length >= MAX_OUTPUT_BYTES) {
          truncated = true
          return
        }
        const next = Buffer.concat([output, chunk])
        if (next.length > MAX_OUTPUT_BYTES) {
          truncated = true
          output = next.subarray(0, MAX_OUTPUT_BYTES)
          return
        }
        output = next
      }

      const finish = (exitCode: number | null): void => {
        if (settled) return
        settled = true
        if (timer) clearTimeout(timer)
        signal?.removeEventListener('abort', onAbort)
        void rm(file, { force: true }).catch(() => undefined)
        resolve({
          exitCode,
          output: output.toString('utf8'),
          truncated,
          timedOut,
          cancelled,
          durationMs: Date.now() - startedAt
        })
      }

      const onAbort = (): void => {
        cancelled = true
        killTree(child.pid)
        finish(null)
      }

      child.stdout?.on('data', (chunk: Buffer) => append(chunk))
      child.stderr?.on('data', (chunk: Buffer) => append(chunk))
      child.on('error', (error) => {
        append(Buffer.from(`无法启动 PowerShell：${error.message}\n`, 'utf8'))
        finish(null)
      })
      child.on('close', (code) => finish(code))

      signal?.addEventListener('abort', onAbort, { once: true })
      if (signal?.aborted) {
        onAbort()
        return
      }

      timer = setTimeout(() => {
        timedOut = true
        killTree(child.pid)
        finish(null)
      }, timeoutMs)
      timer.unref?.()
    })
  }
}

export function createShellTool(options: ShellToolOptions): unknown {
  const workspaceDir = path.resolve(options.workspaceDir)
  return {
    name: 'shell',
    label: '执行命令',
    description:
      '在当前工作区执行一条 PowerShell 命令，返回合并后的 stdout / stderr 与退出码。' +
      '应用就是普通 CLI 程序：直接用命令名调用，例如 `web_search "today weather"`，不要写脚本路径。' +
      '命令在当前会话工作区内执行；默认超时 120 秒，可用 timeout 覆盖（最多 600 秒）；输出超限会截断。' +
      '非 0 退出码是命令自身的运行结果，按输出判断原因。',
    annotations: { openWorldHint: true },
    parameters: {
      type: 'object',
      properties: {
        command: { type: 'string', description: '要执行的 PowerShell 命令。' },
        timeout: {
          type: 'integer',
          description: '可选。超时毫秒数，默认 120000，最多 600000。'
        }
      },
      required: ['command'],
      additionalProperties: false
    },
    async execute(
      _toolCallId: string,
      params: Record<string, unknown>,
      signal?: AbortSignal
    ): Promise<ToolResult> {
      let command = ''
      try {
        command = requiredText(params, 'command', 'PowerShell 命令')
        const requested = numberParam(params, 'timeout', POSITIVE_INT) ?? DEFAULT_TIMEOUT_MS
        const timeoutMs = Math.min(MAX_TIMEOUT_MS, Math.max(1000, requested))
        await options.beforeRun?.()
        const result = await runPowerShell(command, { ...options, workspaceDir }, timeoutMs, signal)
        const head = [
          `退出码：${result.exitCode === null ? '未知' : result.exitCode}`,
          `用时：${(result.durationMs / 1000).toFixed(1)}s`,
          result.timedOut ? `超时：超过 ${timeoutMs}ms，已终止` : null,
          result.cancelled ? '已取消' : null,
          result.truncated ? `输出超过 ${MAX_OUTPUT_BYTES} 字节，已截断` : null
        ]
          .filter(Boolean)
          .join(' · ')
        const body = result.output.trim() || '（没有输出）'
        const text = `${head}\n${body}`
        if (result.timedOut || result.cancelled) {
          return failureResult(text, result.timedOut ? 'timed_out' : 'cancelled', {
            command,
            exitCode: result.exitCode,
            truncated: result.truncated,
            durationMs: result.durationMs
          })
        }
        return {
          content: [{ type: 'text', text }],
          details: {
            ok: result.exitCode === 0,
            command,
            exitCode: result.exitCode,
            truncated: result.truncated,
            durationMs: result.durationMs
          },
          isError: result.exitCode !== 0
        }
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error)
        return failureResult(`执行命令失败：${detail}`, 'failed', { command })
      }
    }
  }
}
