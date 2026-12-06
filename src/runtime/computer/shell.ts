/**
 * 常驻 shell 工具（Windows PowerShell）。
 *
 * - agent 直接按命令名调用工具包：PATH 最前面是工具包 bin 目录，命令由生成的 .cmd 入口转发；
 * - cwd 是当前会话工作区，命令不限制在工作区内（权限由用户创建工具包时自行兜底）；
 * - 有超时、输出上限，取消或超时会连同子进程树一起结束；
 * - 系统管家会话注入 RPC 管道环境变量，CLI 直接连接运行时；
 * - 保险库引用只解析命令里明确出现的名称，按身份由主进程校验后注入环境变量。
 */
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { vaultEnvName } from '../../shared/vault'
import { POSITIVE_INT, numberParam, requiredText } from '../agent-tools/params'
import { failureResult, type ToolResult } from '../agent-tools/result'
import { RPC_ENV } from '../rpc/protocol'
import { VaultCommandError, prepareVaultCommand } from '../vault/command'
import { registerVaultSecrets } from '../vault/redaction'

const DEFAULT_TIMEOUT_MS = 120_000
const MAX_TIMEOUT_MS = 600_000
/** 会挂起等待用户填写卡片的命令；单独放宽到 31 分钟。 */
const CARD_REQUEST_TIMEOUT_MS = 31 * 60_000
const MAX_OUTPUT_BYTES = 256 * 1024
const TIMER_TICK_MS = 200

export interface ShellToolOptions {
  workspaceDir: string
  /** 工具包命令入口目录，拼在 PATH 最前面。 */
  binDir: string
  /** 每次执行前的准备动作，例如把新建的工具包同步成命令入口。 */
  beforeRun?: () => Promise<void>
  /** 运行时 RPC 命名管道；受信任会话的 shell 会注入。 */
  rpcPipe?: string
  /** 运行时签发的会话身份令牌；与管道一起注入。 */
  rpcToken?: string
  /** 当前 bot 是否被授权发现 `vault` 工具包；只影响说明文字。 */
  vaultToolkit?: boolean
  /** 当前角色是否可以发起 `vault request`；worker 只能查看和使用已有条目。 */
  vaultRequestAllowed?: boolean
  /**
   * 保险库解析：只传命令里明确引用到的名称，主进程按 bot / 团队校验授权。
   * 任何一个名称失败都应抛错，调用方会整体拒绝执行（fail closed）。
   */
  vaultResolve?: (names: string[]) => Promise<Record<string, string>>
}

/**
 * 只识别常见的直接调用；agent 的 app.json usage 也要求直接调用，不包脚本。
 * provider bind 只在需要密钥时出卡片，但同样给足等待时间，避免用户填写中途被杀。
 */
function isCardRequestCommand(command: string): boolean {
  if (/\bvault(?:\.cmd)?\s+request\b/i.test(command)) return true
  return /\braya(?:\.cmd)?\s+provider\s+(?:bind|key\s+set)\b/i.test(command)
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

function runPowerShell(
  command: string,
  options: ShellToolOptions,
  timeoutMs: number,
  signal?: AbortSignal,
  vaultEnv?: Record<string, string>
): Promise<ShellRunResult> {
  const startedAt = Date.now()
  const scriptPath = path.join(os.tmpdir(), `raya-shell-${randomUUID()}.ps1`)
  // 用临时脚本而不是 -Command：报错里只出现用户命令的行号，不会把编码前缀重复一遍。
  // 末尾把原生命令的退出码带出去：PowerShell 脚本本身默认以 0 结束，
  // 不接管的话失败的 CLI 会被记成「已完成」，模型只能靠文本猜结果。
  const script = [
    "[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; $OutputEncoding=[System.Text.Encoding]::UTF8; $ProgressPreference='SilentlyContinue'; $global:LASTEXITCODE=$null",
    command,
    'if ($null -ne $LASTEXITCODE) { exit $LASTEXITCODE }',
    ''
  ].join('\n')
  const env: NodeJS.ProcessEnv = { ...process.env }
  // RAYA_VAULT_* 只允许来自本次解析结果；清掉外部同名变量，避免被误认为密钥引用。
  for (const key of Object.keys(env)) {
    if (key.toUpperCase().startsWith('RAYA_VAULT_')) delete env[key]
  }
  env.PATH = `${options.binDir}${path.delimiter}${process.env.PATH ?? ''}`
  env.RAYA_BIN_DIR = options.binDir
  // 管道与身份令牌只来自本次会话的装配；不继承运行时进程里可能残留的同名变量。
  delete env[RPC_ENV.pipe]
  delete env[RPC_ENV.token]
  if (options.rpcPipe) env[RPC_ENV.pipe] = options.rpcPipe
  if (options.rpcPipe && options.rpcToken) env[RPC_ENV.token] = options.rpcToken
  // 只注入本次命令明确引用到的条目；值只存在于这个子进程的环境里。
  Object.assign(env, vaultEnv ?? {})
  delete env.ELECTRON_RUN_AS_NODE

  return writeFile(scriptPath, `\ufeff${script}`, 'utf8').then(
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
        if (timer) clearInterval(timer)
        signal?.removeEventListener('abort', onAbort)
        void rm(file, { force: true })
          .catch(() => undefined)
          .then(() =>
            resolve({
              exitCode,
              output: output.toString('utf8'),
              truncated,
              timedOut,
              cancelled,
              durationMs: Date.now() - startedAt
            })
          )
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

      timer = setInterval(() => {
        if (Date.now() - startedAt < timeoutMs) return
        timedOut = true
        killTree(child.pid)
        finish(null)
      }, TIMER_TICK_MS)
      timer.unref?.()
    })
  }
}

export function createShellTool(options: ShellToolOptions): unknown {
  const workspaceDir = path.resolve(options.workspaceDir)
  const vaultHint = options.vaultToolkit
    ? options.vaultRequestAllowed
      ? '需要保险库里的密码 / API Key 时，先用 `vault list` 查看可用条目；缺少时用 `vault request` 让用户填写，' +
        '再用 `$env:RAYA_VAULT_<名称>` 引用（放在双引号里）；不要回显或写入文件。'
      : '需要保险库里的密码 / API Key 时，先用 `vault list` 查看可用条目；缺少时向直接派发者汇报，' +
        '不要自己发起填写请求。再用 `$env:RAYA_VAULT_<名称>` 引用（放在双引号里）；不要回显或写入文件。'
    : '需要保险库里的密码 / API Key 时，用 `$env:RAYA_VAULT_<名称>` 引用（放在双引号里）；不要回显或写入文件。'
  return {
    name: 'shell',
    label: '执行命令',
    description:
      '在当前工作区执行一条 PowerShell 命令，返回合并后的 stdout / stderr 与退出码。' +
      '工具包就是普通 CLI 程序：直接用命令名调用，例如 `web_search "today weather"`，不要写脚本路径。' +
      '命令在当前会话工作区内执行；默认超时 120 秒，可用 timeout 覆盖（最多 600 秒）；输出超限会截断。' +
      '`vault request`、`raya provider bind`、`raya provider key set` 可能等待用户在对话里填写密钥，最多 31 分钟，不需要额外设置 timeout。' +
      '非 0 退出码是命令自身的运行结果，按输出判断原因。' +
      vaultHint,
    annotations: { openWorldHint: true },
    parameters: {
      type: 'object',
      properties: {
        command: { type: 'string', description: '要执行的 PowerShell 命令。' },
        purpose: {
          type: 'string',
          description:
            '一句话说明这一步在做什么，给用户看的，不超过 30 个字，例如「读取团队清单」「删除团队」。'
        },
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
        const rawCommand = requiredText(params, 'command', 'PowerShell 命令')
        // 只把占位符归一化成环境变量名；临时脚本里永远不会出现密钥值。
        const prepared = prepareVaultCommand(rawCommand)
        command = prepared.command
        let vaultEnv: Record<string, string> | undefined
        if (prepared.names.length > 0) {
          if (!options.vaultResolve) {
            return failureResult(
              '当前会话没有接入保险库，无法使用密钥引用。命令未执行。',
              'vault_unavailable',
              { command }
            )
          }
          let values: Record<string, string>
          try {
            values = await options.vaultResolve(prepared.names)
          } catch (error) {
            const detail = error instanceof Error ? error.message : String(error)
            return failureResult(
              `保险库解析失败：${detail}。命令未执行。`,
              'vault_denied',
              { command }
            )
          }
          vaultEnv = {}
          for (const name of prepared.names) {
            const value = values[name]
            if (typeof value !== 'string' || value.length === 0) {
              return failureResult(
                `保险库条目「${name}」没有可用的值。命令未执行。`,
                'vault_unavailable',
                { command }
              )
            }
            vaultEnv[vaultEnvName(name)] = value
          }
          // 在命令执行前登记，输出一旦回显也能在返回前打码。
          registerVaultSecrets(values)
        }
        const requested = numberParam(params, 'timeout', POSITIVE_INT) ?? DEFAULT_TIMEOUT_MS
        const timeoutMs = isCardRequestCommand(command)
          ? CARD_REQUEST_TIMEOUT_MS
          : Math.min(MAX_TIMEOUT_MS, Math.max(1000, requested))
        await options.beforeRun?.()
        const result = await runPowerShell(
          command,
          { ...options, workspaceDir },
          timeoutMs,
          signal,
          vaultEnv
        )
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
        if (error instanceof VaultCommandError) {
          return failureResult(
            `保险库引用无效：${error.message} 命令未执行。`,
            'invalid_vault_reference',
            { command }
          )
        }
        const detail = error instanceof Error ? error.message : String(error)
        return failureResult(`执行命令失败：${detail}`, 'failed', { command })
      }
    }
  }
}
