/**
 * `raya` CLI ↔ 运行时 RPC 的端到端验收：真命名管道 + 真 CLI 进程。
 *
 * 覆盖：
 *   - `raya --help` / `raya provider list --help` 能拿到能力定义；
 *   - `raya provider list --json` 返回结构化数据；
 *   - 人读输出包含绑定 / 密钥 / 预选信息；
 *   - `--schema` 输出参数 / 结果 schema；
 *   - 未知命令退出码 2；缺少 RPC 管道时退出码 1 且错误可读。
 *
 * 不启动 Electron、不读 AppData、不调用真实模型。
 *
 * 运行：
 *   node_modules/.bin/esbuild scripts/verify-raya-cli.ts --bundle --platform=node \
 *     --format=esm --outfile=tmp/verify-raya-cli/run.mjs
 *   node tmp/verify-raya-cli/run.mjs
 */
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { createRpcServer } from '../src/runtime/rpc/server.ts'
import { signRpcIdentity } from '../src/runtime/rpc/auth.ts'

interface Check {
  name: string
  ok: boolean
  detail: unknown
}

const checks: Check[] = []

function record(name: string, ok: boolean, detail?: unknown): void {
  checks.push({ name, ok, detail })
  const text = typeof detail === 'string' ? detail : JSON.stringify(detail ?? '')
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}: ${text}`)
}

const overview = {
  customized: true,
  default: {
    providerId: 'deepseek',
    modelId: 'deepseek-v4',
    providerName: 'DeepSeek',
    modelName: 'DeepSeek V4',
    available: true
  },
  overrides: [
    {
      botId: 'bot-1',
      botName: 'Alice',
      teamName: '研发一组',
      providerId: 'openai',
      modelId: 'gpt-5',
      providerName: 'OpenAI',
      modelName: 'GPT-5'
    }
  ],
  providers: [
    {
      id: 'deepseek',
      name: 'DeepSeek',
      bound: true,
      keyRequired: true,
      keyConfigured: true,
      available: true,
      preselected: [{ id: 'deepseek-v4', name: 'DeepSeek V4' }],
      modelCount: 2
    },
    {
      id: 'openai',
      name: 'OpenAI',
      bound: false,
      keyRequired: true,
      keyConfigured: null,
      available: null,
      preselected: [],
      modelCount: 1
    }
  ],
  source: 'verify',
  error: null
}

const pipeName = `\\\\.\\pipe\\raya-verify-${randomUUID()}`
const rpcAuthSecret = randomUUID()
const systemToken = signRpcIdentity(
  {
    botId: 'main-bot',
    botName: '系统管家',
    role: 'system',
    organizationId: null,
    conversationId: 'main',
    taskId: null,
    dispatcherKind: null
  },
  rpcAuthSecret
)
const workerToken = signRpcIdentity(
  {
    botId: 'worker-1',
    botName: '执行者',
    role: 'worker',
    organizationId: 'org-1',
    conversationId: 'task:task-1',
    taskId: 'task-1',
    dispatcherKind: 'bot'
  },
  rpcAuthSecret
)
const server = createRpcServer({
  pipeName,
  context: {
    modelSettings: {
      getProviderOverview: () => overview
    } as never,
    rpcAuthSecret,
    vault: {
      list: async () => [],
      request: async () => ({ name: '', created: false })
    }
  }
})
await server.start()

interface RunResult {
  code: number
  stdout: string
  stderr: string
}

function runCli(
  args: string[],
  withPipe = true,
  token = systemToken
): Promise<RunResult> {
  const env = { ...process.env }
  if (withPipe) {
    env.RAYA_RPC_PIPE = pipeName
    env.RAYA_RPC_TOKEN = token
  } else {
    delete env.RAYA_RPC_PIPE
    delete env.RAYA_RPC_TOKEN
  }

  const child = spawn(process.execPath, [join('apps', 'builtin', 'raya', 'index.js'), ...args], {
    env,
    stdio: ['ignore', 'pipe', 'pipe']
  })
  let stdout = ''
  let stderr = ''
  child.stdout.on('data', (chunk: Buffer) => {
    stdout += chunk.toString('utf8')
  })
  child.stderr.on('data', (chunk: Buffer) => {
    stderr += chunk.toString('utf8')
  })
  return new Promise((resolve) => {
    child.on('close', (code) => resolve({ code: code ?? -1, stdout, stderr }))
  })
}

try {
  const help = await runCli(['--help'])
  record(
    'raya-help-lists-provider-list',
    help.code === 0 && help.stdout.includes('raya provider list'),
    help.stdout
  )

  const commandHelp = await runCli(['provider', 'list', '--help'])
  record(
    'raya-list-help',
    commandHelp.code === 0 &&
      commandHelp.stdout.includes('列出模型提供商') &&
      commandHelp.stdout.includes('raya provider list'),
    commandHelp.stdout
  )

  const json = await runCli(['provider', 'list', '--json'])
  const parsed = ((): typeof overview | null => {
    try {
      return JSON.parse(json.stdout) as typeof overview
    } catch {
      return null
    }
  })()
  record(
    'raya-list-json',
    json.code === 0 &&
      parsed !== null &&
      parsed.providers.length === 2 &&
      parsed.default?.providerId === 'deepseek' &&
      parsed.overrides[0]?.botName === 'Alice',
    json.stdout
  )

  const human = await runCli(['provider', 'list'])
  record(
    'raya-list-human',
    human.code === 0 &&
      human.stdout.includes('DeepSeek') &&
      human.stdout.includes('密钥已配置') &&
      human.stdout.includes('已绑定（1）') &&
      human.stdout.includes('未绑定（1）') &&
      human.stdout.includes('Alice'),
    human.stdout
  )

  const schema = await runCli(['--schema'])
  const parsedSchema = ((): unknown => {
    try {
      return JSON.parse(schema.stdout)
    } catch {
      return null
    }
  })()
  record(
    'raya-schema',
    schema.code === 0 &&
      Boolean(parsedSchema) &&
      JSON.stringify(parsedSchema).includes('paramsSchema'),
    schema.stdout
  )

  const workerDenied = await runCli(['provider', 'list'], true, workerToken)
  record(
    'raya-provider-list-worker-denied',
    workerDenied.code === 1 && workerDenied.stderr.includes('权限'),
    { code: workerDenied.code, stderr: workerDenied.stderr }
  )

  const unknown = await runCli(['nope'])
  record(
    'raya-unknown-command-exit-2',
    unknown.code === 2 && unknown.stderr.includes('未知命令'),
    { code: unknown.code, stderr: unknown.stderr }
  )

  const noPipe = await runCli(['provider', 'list'], false)
  record(
    'raya-missing-pipe-exit-1',
    noPipe.code === 1 && noPipe.stderr.includes('RAYA_RPC_PIPE'),
    { code: noPipe.code, stderr: noPipe.stderr }
  )
} finally {
  await server.stop()
}

const failed = checks.filter((check) => !check.ok)
console.log(`\n${checks.length - failed.length}/${checks.length} checks passed`)
if (failed.length > 0) {
  process.exitCode = 1
}
