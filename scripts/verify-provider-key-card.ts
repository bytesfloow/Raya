/**
 * 供应商密钥卡片 broker 验收：不启动 Electron，不调用真实模型。
 *
 * 覆盖：
 * - 系统管家发起后卡片出现，提交时 onSubmit 收到值并保存；
 * - 用户取消、超时、停止生成、运行时退出都会结束挂起的 CLI；
 * - worker 不能发起；同一会话同时只允许一张卡片；
 * - onSubmit 失败时卡片保留并显示错误，可以重试；
 * - 提交/取消必须带正确的会话。
 *
 * 运行：
 *   npx esbuild scripts/verify-provider-key-card.ts --bundle --platform=node \
 *     --format=esm --outfile=tmp/verify-provider-key-card/run.mjs
 *   node tmp/verify-provider-key-card/run.mjs
 */
import { randomUUID } from 'node:crypto'
import type { ChatProviderKeyRequestPart } from '../src/shared/chat.ts'
import { signRpcIdentity } from '../src/runtime/rpc/auth.ts'
import {
  ProviderKeyRequestBroker,
  type ProviderKeyCardHost
} from '../src/runtime/provider-keys/request-broker.ts'
import type { ProviderKeyRequestParams } from '../src/runtime/provider-keys/types.ts'

interface Check {
  name: string
  ok: boolean
  detail: unknown
}

const checks: Check[] = []
function record(name: string, ok: boolean, detail?: unknown): void {
  checks.push({ name, ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}: ${JSON.stringify(detail ?? '')}`)
}

const secret = randomUUID()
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
  secret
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
  secret
)

class Host implements ProviderKeyCardHost {
  readonly parts = new Map<string, ChatProviderKeyRequestPart>()
  appendProviderKeyCard(_conversationId: string, part: ChatProviderKeyRequestPart): boolean {
    this.parts.set(part.id, part)
    return true
  }
  updateProviderKeyCard(_conversationId: string, part: ChatProviderKeyRequestPart): boolean {
    this.parts.set(part.id, part)
    return true
  }
  list(): ChatProviderKeyRequestPart[] {
    return [...this.parts.values()]
  }
}

function baseParams(onSubmit: (value: string) => Promise<void>): ProviderKeyRequestParams {
  return {
    providerId: 'deepseek',
    providerName: 'DeepSeek',
    purpose: '绑定 DeepSeek 并预选 1 个模型',
    replacing: false,
    onSubmit
  }
}

function track(promise: Promise<void>): {
  state: () => string
  error: () => unknown
} {
  let state = 'pending'
  let error: unknown = null
  void promise.then(
    () => {
      state = 'resolved'
    },
    (reason: unknown) => {
      state = 'rejected'
      error = reason
    }
  )
  return { state: () => state, error: () => error }
}

async function tick(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0))
}

async function testSubmit(): Promise<void> {
  const host = new Host()
  const broker = new ProviderKeyRequestBroker(secret)
  broker.attachHost(host)
  let received = ''
  const pending = track(
    broker.request(systemToken, baseParams(async (value) => {
      received = value
    }))
  )
  await tick()
  const part = host.list()[0]
  record(
    'broker-creates-pending-card',
    Boolean(part) && part?.request.state === 'pending' && part.request.providerId === 'deepseek',
    part?.request
  )
  const result = await broker.submit({
    requestId: part.request.requestId,
    conversationId: 'main',
    value: 'sk-test-value'
  })
  await tick()
  record(
    'broker-submit-applies-value',
    result.ok === true &&
      received === 'sk-test-value' &&
      pending.state() === 'resolved' &&
      host.list()[0]?.request.state === 'submitted',
    { result, received, state: pending.state() }
  )
}

async function testCancel(): Promise<void> {
  const host = new Host()
  const broker = new ProviderKeyRequestBroker(secret)
  broker.attachHost(host)
  const pending = track(broker.request(systemToken, baseParams(async () => undefined)))
  await tick()
  const requestId = host.list()[0].request.requestId
  const result = broker.cancel({ requestId, conversationId: 'main' })
  await tick()
  record(
    'broker-cancel-rejects-cli',
    result.ok === true &&
      pending.state() === 'rejected' &&
      (pending.error() as { code?: string }).code === 'cancelled' &&
      host.list()[0]?.request.state === 'cancelled',
    { result, state: pending.state(), error: pending.error() }
  )
}

async function testTimeout(): Promise<void> {
  const host = new Host()
  const broker = new ProviderKeyRequestBroker(secret, 30)
  broker.attachHost(host)
  const pending = track(broker.request(systemToken, baseParams(async () => undefined)))
  await new Promise((resolve) => setTimeout(resolve, 60))
  record(
    'broker-timeout-expires-card',
    pending.state() === 'rejected' &&
      (pending.error() as { code?: string }).code === 'expired' &&
      host.list()[0]?.request.state === 'expired',
    { state: pending.state(), error: pending.error() }
  )
}

async function testRoleAndConflict(): Promise<void> {
  const host = new Host()
  const broker = new ProviderKeyRequestBroker(secret)
  broker.attachHost(host)
  let workerError: { code?: string } | null = null
  try {
    await broker.request(workerToken, baseParams(async () => undefined))
  } catch (error) {
    workerError = error as { code?: string }
  }
  record('broker-worker-denied', workerError?.code === 'forbidden', workerError)

  const first = track(broker.request(systemToken, baseParams(async () => undefined)))
  await tick()
  let conflict: { code?: string } | null = null
  try {
    await broker.request(systemToken, baseParams(async () => undefined))
  } catch (error) {
    conflict = error as { code?: string }
  }
  record(
    'broker-one-pending-per-conversation',
    conflict?.code === 'conflict',
    conflict
  )
  broker.cancelConversation('main', '测试清理')
  await tick()
  record('broker-cancel-conversation', first.state() === 'rejected', first.state())
}

async function testRetryAfterFailure(): Promise<void> {
  const host = new Host()
  const broker = new ProviderKeyRequestBroker(secret)
  broker.attachHost(host)
  let attempts = 0
  const pending = track(
    broker.request(
      systemToken,
      baseParams(async () => {
        attempts += 1
        if (attempts === 1) throw new Error('供应商状态已变化，请重试。')
      })
    )
  )
  await tick()
  const part = host.list()[0]
  const first = await broker.submit({
    requestId: part.request.requestId,
    conversationId: 'main',
    value: 'first'
  })
  await tick()
  const failedPart = host.list()[0]
  record(
    'broker-submit-failure-keeps-card',
    first.ok === false &&
      pending.state() === 'pending' &&
      failedPart.request.state === 'pending' &&
      failedPart.request.error === '供应商状态已变化，请重试。',
    { first, state: pending.state(), view: failedPart.request }
  )
  const second = await broker.submit({
    requestId: part.request.requestId,
    conversationId: 'main',
    value: 'second'
  })
  await tick()
  record(
    'broker-submit-retry-succeeds',
    second.ok === true &&
      pending.state() === 'resolved' &&
      host.list()[0]?.request.state === 'submitted',
    { second, state: pending.state() }
  )
}

async function testWrongConversation(): Promise<void> {
  const host = new Host()
  const broker = new ProviderKeyRequestBroker(secret)
  broker.attachHost(host)
  const pending = track(broker.request(systemToken, baseParams(async () => undefined)))
  await tick()
  const requestId = host.list()[0].request.requestId
  const result = await broker.submit({
    requestId,
    conversationId: 'other-conversation',
    value: 'value'
  })
  record(
    'broker-wrong-conversation-rejected',
    result.ok === false && pending.state() === 'pending',
    { result, state: pending.state() }
  )
  broker.dispose()
  await tick()
  record(
    'broker-dispose-expires-pending',
    pending.state() === 'rejected' &&
      (pending.error() as { code?: string }).code === 'expired' &&
      host.list()[0]?.request.state === 'expired',
    { state: pending.state(), error: pending.error() }
  )
}

async function testAbort(): Promise<void> {
  const host = new Host()
  const broker = new ProviderKeyRequestBroker(secret)
  broker.attachHost(host)
  const controller = new AbortController()
  const pending = track(
    broker.request(systemToken, baseParams(async () => undefined), controller.signal)
  )
  await tick()
  controller.abort()
  await tick()
  record(
    'broker-abort-cancels-card',
    pending.state() === 'rejected' &&
      (pending.error() as { code?: string }).code === 'cancelled' &&
      host.list()[0]?.request.state === 'cancelled',
    { state: pending.state(), error: pending.error() }
  )
}

await testSubmit()
await testCancel()
await testTimeout()
await testRoleAndConflict()
await testRetryAfterFailure()
await testWrongConversation()
await testAbort()

const failed = checks.filter((check) => !check.ok)
console.log(`\n${checks.length - failed.length}/${checks.length} checks passed`)
if (failed.length > 0) process.exitCode = 1
