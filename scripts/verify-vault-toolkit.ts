/**
 * 保险库工具包验收：真命名管道 + 真 CLI + 真 broker，不启动 Electron。
 *
 * 覆盖：
 * - `vault list` 只读条目名 / 用途，按角色放行；
 * - `vault request` 挂起、出卡片、主进程回执后唤醒 CLI；
 * - worker 不能发起 request，但可以 list；
 * - 缺令牌、缺管道、未知参数、未知命令的退出码与报错；
 * - broker 对“已有可用条目必须 --rotate”、同会话只允许一张卡片、取消状态的处理。
 *
 * 运行：
 *   npx esbuild scripts/verify-vault-toolkit.ts --bundle --platform=node \
 *     --format=esm --outfile=tmp/verify-vault-toolkit/run.mjs
 *   node tmp/verify-vault-toolkit/run.mjs
 */
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import type { OrganizationRepository } from '../src/persistence/index.ts'
import type {
  ChatVaultRequestPart
} from '../src/shared/chat.ts'
import type { VaultRequestInspection } from '../src/shared/vault.ts'
import { createRpcServer } from '../src/runtime/rpc/server.ts'
import { signRpcIdentity } from '../src/runtime/rpc/auth.ts'
import {
  VaultRequestBroker,
  type VaultBrokerClient,
  type VaultCardHost
} from '../src/runtime/vault/request-broker.ts'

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

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function expectRejects(
  name: string,
  run: () => Promise<unknown>,
  includes: string
): Promise<void> {
  try {
    await run()
    record(name, false, '没有抛出错误')
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    record(name, message.includes(includes), message)
  }
}

const secret = randomUUID()
const systemIdentity = {
  botId: 'main-bot',
  botName: '系统管家',
  role: 'system' as const,
  organizationId: null,
  conversationId: 'main',
  taskId: null,
  dispatcherKind: null
}
const chiefIdentity = {
  botId: 'chief-1',
  botName: '研发 Chief',
  role: 'chief' as const,
  organizationId: 'org-1',
  conversationId: 'chief:org-1',
  taskId: null,
  dispatcherKind: null
}
const workerIdentity = {
  botId: 'worker-1',
  botName: '执行者',
  role: 'worker' as const,
  organizationId: 'org-1',
  conversationId: 'task:task-1',
  taskId: 'task-1',
  dispatcherKind: 'bot' as const
}
const systemToken = signRpcIdentity(systemIdentity, secret)
const chiefToken = signRpcIdentity(chiefIdentity, secret)
const workerToken = signRpcIdentity(workerIdentity, secret)

const fakeRepo = {
  getBot(id: string) {
    if (id === 'main-bot') return { id, name: '系统管家' }
    if (id === 'chief-1') return { id, name: '研发 Chief' }
    if (id === 'worker-1') return { id, name: '执行者' }
    return null
  },
  getOrganization(id: string) {
    return id === 'org-1' ? { id, name: '研发一组' } : null
  }
} as unknown as OrganizationRepository

const inspections = new Map<string, VaultRequestInspection>()
function inspectionFor(name: string): VaultRequestInspection {
  return (
    inspections.get(name) ?? {
      exists: false,
      enabled: false,
      hasValue: false,
      description: '',
      grants: [],
      usable: false
    }
  )
}

const client: VaultBrokerClient = {
  list: async () => [
    { name: 'OPENAI_API_KEY', description: '调用 OpenAI' },
    { name: 'SMTP_PASSWORD', description: '发送邮件' }
  ],
  inspect: async (_caller, name) => inspectionFor(name),
  openRequest: async () => undefined,
  closeRequest: () => undefined
}

class FakeHost implements VaultCardHost {
  readonly appended: ChatVaultRequestPart[] = []
  readonly updated: ChatVaultRequestPart[] = []
  onAppend: ((part: ChatVaultRequestPart) => void) | null = null

  appendVaultRequestCard(_conversationId: string, part: ChatVaultRequestPart): boolean {
    this.appended.push(part)
    this.onAppend?.(part)
    return true
  }

  updateVaultRequestCard(_conversationId: string, part: ChatVaultRequestPart): boolean {
    this.updated.push(part)
    return true
  }
}

async function brokerChecks(): Promise<void> {
  const host = new FakeHost()
  const broker = new VaultRequestBroker(fakeRepo, secret, client)
  broker.attachHost(host)

  const pending = broker.request(systemToken, {
    name: 'NEW_KEY',
    description: '调用新服务',
    rotate: false
  })
  await sleep(10)
  const card = host.appended[0]
  record('broker 出卡片', Boolean(card), card?.request.name)
  record(
    '新建卡片状态正确',
    card?.request.exists === false &&
      card.request.state === 'pending' &&
      card.request.requesterName === '系统管家',
    card?.request
  )

  await expectRejects(
    '同会话第二张卡片被拒',
    () =>
      broker.request(systemToken, {
        name: 'SECOND_KEY',
        description: '第二把钥匙',
        rotate: false
      }),
    '已有一张'
  )

  broker.handleResult({
    requestId: card.request.requestId,
    ok: true,
    state: 'submitted',
    name: 'NEW_KEY',
    created: true
  })
  const outcome = await pending
  record(
    '主进程回执后 CLI 拿到结果',
    outcome.name === 'NEW_KEY' && outcome.created === true,
    outcome
  )
  record(
    '卡片更新为已提交',
    host.updated.some((part) => part.request.state === 'submitted'),
    host.updated.map((part) => part.request.state)
  )

  inspections.set('USABLE_KEY', {
    exists: true,
    enabled: true,
    hasValue: true,
    description: '已有密钥',
    grants: [{ type: 'bot', id: 'main-bot' }],
    usable: true
  })
  await expectRejects(
    '已有可用条目拒绝无 --rotate 请求',
    () =>
      broker.request(systemToken, {
        name: 'USABLE_KEY',
        description: '轮换',
        rotate: false
      }),
    '已经可以使用'
  )

  const rotateHost = new FakeHost()
  const rotateBroker = new VaultRequestBroker(fakeRepo, secret, client)
  rotateBroker.attachHost(rotateHost)
  const rotatePending = rotateBroker.request(systemToken, {
    name: 'USABLE_KEY',
    description: '轮换过期密钥',
    rotate: true
  })
  await sleep(10)
  const rotateCard = rotateHost.appended[0]
  record(
    '--rotate 允许覆盖并提示',
    rotateCard?.request.rotate === true && rotateCard.request.exists === true,
    rotateCard?.request
  )
  rotateBroker.handleResult({
    requestId: rotateCard.request.requestId,
    ok: true,
    state: 'submitted',
    name: 'USABLE_KEY',
    created: false
  })
  const rotateOutcome = await rotatePending
  record('轮换结果不是新建', rotateOutcome.created === false, rotateOutcome)

  await expectRejects(
    'worker 不能发起请求',
    () =>
      broker.request(workerToken, {
        name: 'WORKER_KEY',
        description: 'worker 请求',
        rotate: false
      }),
    '只有系统管家或团队 Chief'
  )

  const list = await broker.list(workerToken)
  record(
    'worker 可以 list 但不能 request',
    list.entries.length === 2 && list.canRequest === false,
    list
  )
  const systemList = await broker.list(systemToken)
  record('系统管家可以 list 且能 request', systemList.canRequest === true, systemList)

  const cancelHost = new FakeHost()
  const cancelBroker = new VaultRequestBroker(fakeRepo, secret, client)
  cancelBroker.attachHost(cancelHost)
  const cancelPending = cancelBroker.request(chiefToken, {
    name: 'CANCEL_KEY',
    description: '取消测试',
    rotate: false
  })
  await sleep(10)
  cancelBroker.cancelConversation('chief:org-1', '用户取消了填写')
  await expectRejects('取消后请求被拒绝', () => cancelPending, '用户取消')
  record(
    '取消后卡片状态为 cancelled',
    cancelHost.updated.some((part) => part.request.state === 'cancelled'),
    cancelHost.updated.map((part) => part.request.state)
  )
}

interface RunResult {
  code: number
  stdout: string
  stderr: string
  durationMs: number
}

function runCli(
  args: string[],
  options: { pipe: string; token?: string; timeoutMs?: number }
): Promise<RunResult> {
  const env = { ...process.env }
  env.RAYA_RPC_PIPE = options.pipe
  if (options.token) env.RAYA_RPC_TOKEN = options.token
  else delete env.RAYA_RPC_TOKEN
  const startedAt = Date.now()
  const child = spawn(process.execPath, [join('apps', 'builtin', 'vault', 'index.js'), ...args], {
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
    child.on('close', (code) =>
      resolve({ code: code ?? -1, stdout, stderr, durationMs: Date.now() - startedAt })
    )
  })
}

async function cliChecks(): Promise<void> {
  const host = new FakeHost()
  const requestClient: VaultBrokerClient = {
    ...client,
    inspect: async (_caller, name) => {
      if (name === 'USABLE_KEY') {
        return {
          exists: true,
          enabled: true,
          hasValue: true,
          description: '已有密钥',
          grants: [{ type: 'bot', id: 'main-bot' }],
          usable: true
        }
      }
      return {
        exists: false,
        enabled: false,
        hasValue: false,
        description: '',
        grants: [],
        usable: false
      }
    }
  }
  const broker = new VaultRequestBroker(fakeRepo, secret, requestClient)
  broker.attachHost(host)
  // CLI 请求一到就模拟主进程提交，验证挂起 / 唤醒链路。
  host.onAppend = (part) => {
    setTimeout(() => {
      broker.handleResult({
        requestId: part.request.requestId,
        ok: true,
        state: 'submitted',
        name: part.request.name,
        created: true
      })
    }, 80)
  }

  const pipeName = `\\\\.\\pipe\\raya-vault-verify-${randomUUID()}`
  const server = createRpcServer({
    pipeName,
    context: {
      modelSettings: {} as never,
      rpcAuthSecret: secret,
      vault: broker
    }
  })
  await server.start()
  try {
    const help = await runCli(['--help'], { pipe: pipeName, token: systemToken })
    record(
      'CLI 顶层 help',
      help.code === 0 && help.stdout.includes('vault request') && help.stdout.includes('vault list'),
      help.stdout
    )

    const listJson = await runCli(['list', '--json'], { pipe: pipeName, token: workerToken })
    const parsedList = (() => {
      try {
        return JSON.parse(listJson.stdout) as {
          entries?: Array<{ name: string }>
          canRequest?: boolean
        }
      } catch {
        return null
      }
    })()
    record(
      'worker 可以 list --json',
      listJson.code === 0 &&
        parsedList?.entries?.length === 2 &&
        parsedList.entries[0]?.name === 'OPENAI_API_KEY' &&
        parsedList.canRequest === false,
      listJson.stdout
    )

    const listHuman = await runCli(['list'], { pipe: pipeName, token: workerToken })
    record(
      'worker list 人读输出包含名称与用途且不提示 request',
      listHuman.code === 0 &&
        listHuman.stdout.includes('OPENAI_API_KEY') &&
        listHuman.stdout.includes('调用 OpenAI') &&
        listHuman.stdout.includes('$env:RAYA_VAULT_') &&
        !listHuman.stdout.includes('vault request'),
      listHuman.stdout
    )

    const request = await runCli(
      ['request', 'NEW_KEY', '--description', '调用新服务', '--json'],
      { pipe: pipeName, token: systemToken }
    )
    const parsedRequest = (() => {
      try {
        return JSON.parse(request.stdout) as { ok?: boolean; name?: string; created?: boolean }
      } catch {
        return null
      }
    })()
    record(
      'request 挂起后返回成功',
      request.code === 0 &&
        parsedRequest?.ok === true &&
        parsedRequest.name === 'NEW_KEY' &&
        parsedRequest.created === true &&
        request.durationMs >= 50,
      { parsed: parsedRequest, durationMs: request.durationMs, stderr: request.stderr }
    )

    const workerRequest = await runCli(
      ['request', 'WORKER_KEY', '--description', 'worker 请求'],
      { pipe: pipeName, token: workerToken }
    )
    record(
      'worker request 被拒',
      workerRequest.code === 1 && workerRequest.stderr.includes('只有系统管家或团队 Chief'),
      { code: workerRequest.code, stderr: workerRequest.stderr }
    )

    const usable = await runCli(
      ['request', 'USABLE_KEY', '--description', '重复请求'],
      { pipe: pipeName, token: systemToken }
    )
    record(
      '已有可用条目被拒且提示 --rotate',
      usable.code === 1 &&
        usable.stderr.includes('已经可以使用') &&
        usable.stderr.includes('--rotate'),
      { code: usable.code, stderr: usable.stderr }
    )

    const missingToken = await runCli(['list'], { pipe: pipeName })
    record(
      '缺身份令牌被拒',
      missingToken.code === 1 && missingToken.stderr.includes('身份令牌'),
      { code: missingToken.code, stderr: missingToken.stderr }
    )

    const badArgs = await runCli(['request', 'NEW_KEY'], {
      pipe: pipeName,
      token: systemToken
    })
    record(
      '缺 --description 退出码 2',
      badArgs.code === 2 && badArgs.stderr.includes('--description'),
      { code: badArgs.code, stderr: badArgs.stderr }
    )

    const unknown = await runCli(['nope'], { pipe: pipeName, token: systemToken })
    record(
      '未知命令退出码 2',
      unknown.code === 2 && unknown.stderr.includes('未知命令'),
      { code: unknown.code, stderr: unknown.stderr }
    )
  } finally {
    await server.stop()
  }

  const noPipeEnv = { ...process.env }
  delete noPipeEnv.RAYA_RPC_PIPE
  delete noPipeEnv.RAYA_RPC_TOKEN
  const noPipe = await new Promise<RunResult>((resolve) => {
    const startedAt = Date.now()
    const child = spawn(process.execPath, [join('apps', 'builtin', 'vault', 'index.js'), 'list'], {
      env: noPipeEnv,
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
    child.on('close', (code) =>
      resolve({ code: code ?? -1, stdout, stderr, durationMs: Date.now() - startedAt })
    )
  })
  record(
    '缺管道退出码 1 且报错可读',
    noPipe.code === 1 && noPipe.stderr.includes('RAYA_RPC_PIPE'),
    { code: noPipe.code, stderr: noPipe.stderr }
  )
}

await brokerChecks()
await cliChecks()

const failed = checks.filter((check) => !check.ok)
console.log(`\n${checks.length - failed.length}/${checks.length} checks passed`)
if (failed.length > 0) process.exitCode = 1
