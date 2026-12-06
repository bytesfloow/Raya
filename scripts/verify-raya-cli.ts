/**
 * `raya` CLI ↔ 运行时 RPC 的端到端验收：真命名管道 + 真 CLI 进程。
 *
 * 覆盖：
 *   - `raya --help` / `raya provider list --help` 能拿到能力定义；
 *   - `raya provider list --json` 返回结构化数据；
 *   - 人读输出包含绑定 / 密钥 / 预选信息；
 *   - `--schema` 输出参数 / 结果 schema；
 *   - 新的供应商绑定 / 解绑 / 预选 / 默认 / 覆盖命令；
 *   - 密钥卡片通过 onSubmit 回传，值不进入命令行；
 *   - 被引用拦截退出码 5、权限不足 3、未知命令 2、缺少管道 1。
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
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRpcServer } from '../src/runtime/rpc/server.ts'
import { signRpcIdentity } from '../src/runtime/rpc/auth.ts'
import { ModelSettingsBlockedError } from '../src/runtime/settings/model-settings.ts'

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

const providerStatus = {
  id: 'deepseek',
  name: 'DeepSeek',
  bound: true,
  keyRequired: true,
  keyConfigured: true,
  credentialSource: 'raya',
  available: true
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
      modelCount: 2,
      credentialSource: 'raya'
    },
    {
      id: 'openai',
      name: 'OpenAI',
      bound: false,
      keyRequired: true,
      keyConfigured: null,
      available: null,
      preselected: [],
      modelCount: 1,
      credentialSource: 'none'
    }
  ],
  source: 'verify',
  error: null
}

const detail = {
  provider: providerStatus,
  preselected: [{ id: 'deepseek-v4', name: 'DeepSeek V4' }],
  modelCount: 2,
  usages: {
    defaultModelId: 'deepseek-v4',
    defaultModelName: 'DeepSeek V4',
    overrides: [
      {
        botId: 'bot-1',
        botName: 'Alice',
        teamName: '研发一组',
        modelId: 'deepseek-v4',
        modelName: 'DeepSeek V4'
      }
    ]
  }
}

const modelList = {
  provider: { id: 'deepseek', name: 'DeepSeek', bound: true },
  models: [
    {
      id: 'deepseek-v4',
      name: 'DeepSeek V4',
      reasoning: true,
      contextWindow: 131072,
      maxTokens: 8192,
      input: ['text'],
      preselected: true,
      isDefault: true,
      usedByBots: 1
    }
  ],
  total: 1,
  limit: 50,
  offset: 0,
  truncated: false
}

const defaultRef = {
  providerId: 'deepseek',
  modelId: 'deepseek-v4',
  providerName: 'DeepSeek',
  modelName: 'DeepSeek V4'
}

const references = [
  {
    kind: 'default',
    botId: null,
    botName: null,
    teamName: null,
    modelId: 'deepseek-v4',
    modelName: 'DeepSeek V4'
  },
  {
    kind: 'override',
    botId: 'bot-1',
    botName: 'Alice',
    teamName: '研发一组',
    modelId: 'deepseek-v4',
    modelName: 'DeepSeek V4'
  }
]

const bindResult = {
  ok: true,
  changed: true,
  alreadyBound: false,
  provider: providerStatus,
  preselected: [{ id: 'deepseek-v4', name: 'DeepSeek V4' }],
  default: { before: null, after: defaultRef, changed: true }
}

const selectResult = {
  ok: true,
  changed: true,
  provider: providerStatus,
  preselected: [{ id: 'deepseek-v4', name: 'DeepSeek V4' }]
}

const defaultResult = {
  ok: true,
  changed: true,
  default: { before: null, after: defaultRef, changed: true }
}

const overrideResult = {
  ok: true,
  changed: true,
  bot: { id: 'bot-1', name: 'Alice', teamName: '研发一组' },
  override: {
    before: null,
    after: {
      providerId: 'deepseek',
      modelId: 'deepseek-v4',
      providerName: 'DeepSeek',
      modelName: 'DeepSeek V4'
    },
    changed: true
  }
}

const blockedInfo = {
  title: '现在不能解除「DeepSeek」的绑定',
  text: '全局默认模型正在使用它的预选模型「DeepSeek V4」。请先在「模型」里改掉这些设置，再来移除。',
  hint: '先运行 raya model default set 或 raya model override clear 改掉引用，再重试。',
  details: { references }
}

let submittedKey = ''

const modelSettings = {
  getProviderOverview: () => overview,
  getProviderDetail: () => detail,
  getProviderModels: () => modelList,
  bindProvider: async (
    _provider: string,
    _models: string[] | 'all',
    keys: { request: (info: unknown) => Promise<void> }
  ) => {
    await keys.request({
      providerId: 'deepseek',
      providerName: 'DeepSeek',
      purpose: '绑定 DeepSeek 并预选 1 个模型',
      replacing: false,
      applyKey: async (value: string) => {
        submittedKey = value
      }
    })
    return bindResult
  },
  unbindProvider: async (_provider: string, options: { dryRun?: boolean } = {}) => {
    if (options.dryRun) {
      return {
        ok: true,
        dryRun: true,
        changed: false,
        blocked: true,
        references,
        wouldRemove: {
          binding: true,
          key: true,
          preselected: [{ id: 'deepseek-v4', name: 'DeepSeek V4' }]
        },
        hint: blockedInfo.hint,
        blockText: blockedInfo.text
      }
    }
    throw new ModelSettingsBlockedError(blockedInfo)
  },
  selectProviderModels: async (
    _provider: string,
    _models: string[] | 'all'
  ) => selectResult,
  setProviderKey: async (
    _provider: string,
    keys: { request: (info: unknown) => Promise<void> }
  ) => {
    await keys.request({
      providerId: 'deepseek',
      providerName: 'DeepSeek',
      purpose: '替换 DeepSeek 的密钥',
      replacing: true,
      applyKey: async (value: string) => {
        submittedKey = value
      }
    })
    return { ok: true, changed: true, provider: providerStatus }
  },
  removeProviderKey: async (
    _provider: string,
    options: { dryRun?: boolean } = {}
  ) => {
    if (options.dryRun) {
      return {
        ok: true,
        dryRun: true,
        changed: false,
        blocked: true,
        references,
        wouldRemove: { key: true },
        hint: blockedInfo.hint,
        blockText: blockedInfo.text
      }
    }
    throw new ModelSettingsBlockedError(blockedInfo)
  },
  setDefaultModel: async () => defaultResult,
  setBotOverride: async () => overrideResult,
  clearBotOverride: async (_bot: string, options: { dryRun?: boolean } = {}) => {
    if (options.dryRun) {
      return {
        ok: true,
        dryRun: true,
        changed: false,
        blocked: false,
        references: [],
        wouldRemove: { override: defaultRef }
      }
    }
    return {
      ok: true,
      changed: true,
      bot: overrideResult.bot,
      override: { before: defaultRef, after: null, changed: true }
    }
  }
}

const providerKeys = {
  request: async (_token: string | undefined, params: { onSubmit: (value: string) => Promise<void> }) => {
    await params.onSubmit('TEST-PROVIDER-KEY')
  }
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
    modelSettings: modelSettings as never,
    rpcAuthSecret,
    providerKeys: providerKeys as never,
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

const cliPath = join(process.cwd(), 'apps', 'builtin', 'raya', 'index.js')

function runCli(
  args: string[],
  withPipe = true,
  token = systemToken,
  cwd = process.cwd()
): Promise<RunResult> {
  const env = { ...process.env }
  if (withPipe) {
    env.RAYA_RPC_PIPE = pipeName
    env.RAYA_RPC_TOKEN = token
  } else {
    delete env.RAYA_RPC_PIPE
    delete env.RAYA_RPC_TOKEN
  }

  const child = spawn(process.execPath, [cliPath, ...args], {
    env,
    cwd,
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

function parseJson(value: string): unknown {
  try {
    return JSON.parse(value)
  } catch {
    return null
  }
}

try {
  const help = await runCli(['--help'])
  record(
    'raya-help-lists-provider-management',
    help.code === 0 &&
      help.stdout.includes('raya provider list') &&
      help.stdout.includes('raya provider bind') &&
      help.stdout.includes('raya model override set'),
    help.stdout
  )

  const commandHelp = await runCli(['provider', 'bind', '--help'])
  record(
    'raya-bind-help',
    commandHelp.code === 0 &&
      commandHelp.stdout.includes('绑定供应商') &&
      commandHelp.stdout.includes('--models'),
    commandHelp.stdout
  )

  const listJson = await runCli(['provider', 'list', '--json'])
  const parsedList = parseJson(listJson.stdout) as typeof overview | null
  record(
    'raya-list-json',
    listJson.code === 0 &&
      parsedList !== null &&
      parsedList.providers.length === 2 &&
      parsedList.default?.providerId === 'deepseek' &&
      parsedList.overrides[0]?.botName === 'Alice',
    listJson.stdout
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

  const show = await runCli(['provider', 'show', 'deepseek', '--json'])
  const parsedShow = parseJson(show.stdout) as typeof detail | null
  record(
    'raya-provider-show',
    show.code === 0 &&
      parsedShow?.provider.id === 'deepseek' &&
      parsedShow.preselected[0]?.id === 'deepseek-v4' &&
      parsedShow.usages.defaultModelId === 'deepseek-v4',
    show.stdout
  )

  const models = await runCli(['provider', 'models', 'deepseek', '--json'])
  const parsedModels = parseJson(models.stdout) as typeof modelList | null
  record(
    'raya-provider-models',
    models.code === 0 &&
      parsedModels?.models[0]?.id === 'deepseek-v4' &&
      parsedModels.models[0]?.preselected === true &&
      parsedModels.models[0]?.reasoning === true,
    models.stdout
  )

  const bind = await runCli([
    'provider',
    'bind',
    'deepseek',
    '--models',
    'deepseek-v4',
    '--json'
  ])
  const parsedBind = parseJson(bind.stdout) as typeof bindResult | null
  record(
    'raya-provider-bind-through-key-card',
    bind.code === 0 &&
      parsedBind?.provider.bound === true &&
      submittedKey === 'TEST-PROVIDER-KEY',
    { stdout: bind.stdout, submittedKey }
  )

  const keySet = await runCli(['provider', 'key', 'set', 'deepseek', '--json'])
  record(
    'raya-provider-key-set-through-card',
    keySet.code === 0 &&
      (parseJson(keySet.stdout) as { provider?: { keyConfigured?: boolean } } | null)
        ?.provider?.keyConfigured === true &&
      submittedKey === 'TEST-PROVIDER-KEY',
    { stdout: keySet.stdout, submittedKey }
  )

  const select = await runCli([
    'provider',
    'select',
    'deepseek',
    '--models',
    'deepseek-v4',
    '--json'
  ])
  record(
    'raya-provider-select',
    select.code === 0 && parseJson(select.stdout) !== null,
    select.stdout
  )

  const defaultSet = await runCli([
    'model',
    'default',
    'set',
    'deepseek',
    '--model',
    'deepseek-v4',
    '--json'
  ])
  record(
    'raya-model-default-set',
    defaultSet.code === 0 &&
      (parseJson(defaultSet.stdout) as typeof defaultResult | null)?.default.after
        ?.modelId === 'deepseek-v4',
    defaultSet.stdout
  )

  const overrideSet = await runCli([
    'model',
    'override',
    'set',
    '--bot',
    '研发一组/Alice',
    '--provider',
    'deepseek',
    '--model',
    'deepseek-v4',
    '--json'
  ])
  record(
    'raya-model-override-set',
    overrideSet.code === 0 &&
      (parseJson(overrideSet.stdout) as typeof overrideResult | null)?.bot.teamName ===
        '研发一组',
    overrideSet.stdout
  )

  const blocked = await runCli(['provider', 'unbind', 'deepseek', '--force', '--json'])
  const blockedPayload = parseJson(blocked.stderr) as {
    error?: { code?: string; hint?: string; details?: { references?: unknown[] } }
  } | null
  record(
    'raya-provider-unbind-blocked-exit-5',
    blocked.code === 5 &&
      blockedPayload?.error?.code === 'blocked' &&
      Array.isArray(blockedPayload.error.details?.references),
    { code: blocked.code, stderr: blocked.stderr }
  )

  const dryRun = await runCli(['provider', 'unbind', 'deepseek', '--dry-run', '--json'])
  record(
    'raya-provider-unbind-dry-run',
    dryRun.code === 0 &&
      (parseJson(dryRun.stdout) as { dryRun?: boolean; blocked?: boolean } | null)
        ?.dryRun === true &&
      (parseJson(dryRun.stdout) as { blocked?: boolean } | null)?.blocked === true,
    dryRun.stdout
  )

  const keyRemoveBlocked = await runCli([
    'provider',
    'key',
    'remove',
    'deepseek',
    '--force',
    '--json'
  ])
  record(
    'raya-provider-key-remove-blocked-exit-5',
    keyRemoveBlocked.code === 5 &&
      (parseJson(keyRemoveBlocked.stderr) as { error?: { code?: string } } | null)
        ?.error?.code === 'blocked',
    { code: keyRemoveBlocked.code, stderr: keyRemoveBlocked.stderr }
  )

  const missingForce = await runCli(['provider', 'unbind', 'deepseek'])
  record(
    'raya-unbind-requires-force-exit-2',
    missingForce.code === 2 && missingForce.stderr.includes('--force'),
    { code: missingForce.code, stderr: missingForce.stderr }
  )

  const schema = await runCli(['--schema'])
  const parsedSchema = parseJson(schema.stdout) as { commands?: Array<{ method?: string }> } | null
  record(
    'raya-schema-includes-bind',
    schema.code === 0 &&
      Array.isArray(parsedSchema?.commands) &&
      parsedSchema.commands.some((command) => command.method === 'provider.bind'),
    schema.stdout
  )

  const workerDenied = await runCli(['provider', 'list'], true, workerToken)
  record(
    'raya-provider-list-worker-denied-exit-3',
    workerDenied.code === 3 && workerDenied.stderr.includes('权限'),
    { code: workerDenied.code, stderr: workerDenied.stderr }
  )

  const version = await runCli(['--version'])
  record(
    'raya-version',
    version.code === 0 && version.stdout.includes('raya 1.1.0'),
    version.stdout
  )

  const fromAnotherCwd = await runCli(['provider', 'list', '--json'], true, systemToken, tmpdir())
  record(
    'raya-runs-from-another-cwd',
    fromAnotherCwd.code === 0 &&
      (parseJson(fromAnotherCwd.stdout) as typeof overview | null)?.providers.length === 2,
    { code: fromAnotherCwd.code, stdout: fromAnotherCwd.stdout, cwd: tmpdir() }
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
