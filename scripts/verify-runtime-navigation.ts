/**
 * 导航 / 侧栏预览 / 待确认提案的运行时回归（NEW-1、NP-1、NEW-2、NP-2、NP-3）。
 *
 * 覆盖三件在真实 Electron 里只能靠人眼观察的事，这里用「假 parentPort + 真 runtime 入口」
 * 在本机跑一遍：
 * 1. 侧栏预览轮询不得改写「上次活动会话」：只有显式的 chat-set-active 才写；
 * 2. 20 条会话的预览必须一次批量 IPC 取回，且不创建 PI 会话、不广播快照；
 * 3. 预览风暴（模拟生成中侧栏逐条预览）期间，切换团队（org-set-current）仍能 1s 内返回；
 * 4. 界面提案的应答丢失（超时）后，兜底回滚能取消那条看不见的待确认提案，后续变更不再被堵。
 *
 * 不启动 Electron、不调用真实模型、不读写用户 AppData：
 * 隔离目录 tmp/verify-runtime-navigation/，自建 SQLite 与假消息端口。
 *
 * 运行：
 *   node node_modules/esbuild/bin/esbuild scripts/verify-runtime-navigation.ts \
 *     --bundle --platform=node --format=cjs --external:esbuild \
 *     --outfile=tmp/verify-runtime-navigation/verify.cjs
 *   node tmp/verify-runtime-navigation/verify.cjs
 */
import { EventEmitter } from 'node:events'
import { randomUUID } from 'node:crypto'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import { createOrganizationRepository } from '../src/persistence/index.ts'
import type { OrganizationSnapshot } from '../src/shared/organization.ts'

const OUTPUT_DIR = join(process.cwd(), 'tmp', 'verify-runtime-navigation')
const WORK_DIR = join(OUTPUT_DIR, 'runtime-tmp')
const DB_PATH = join(WORK_DIR, 'raya.db')
const RUNTIME_BUNDLE = join(WORK_DIR, 'runtime.cjs')
const TASK_COUNT = 20

interface Check {
  name: string
  ok: boolean
  detail: string
}

const checks: Check[] = []
const evidence: Record<string, unknown> = {}
/** runtime 自己的日志很多，收敛到文件里，只把结论行打到终端。 */
const runtimeLog: string[] = []
const print = (line: string): void => {
  process.stdout.write(`${line}\n`)
}
function record(name: string, ok: boolean, detail: string, extra?: unknown): void {
  checks.push({ name, ok, detail })
  if (extra !== undefined) evidence[name] = extra
  print(`${ok ? 'PASS' : 'FAIL'}  ${name}: ${detail}`)
}

type RuntimeMessage = { type?: string; requestId?: string; [key: string]: unknown }

/** runtime 侧 process.parentPort 的替身：收消息走 EventEmitter，发消息进队列。 */
class FakePort extends EventEmitter {
  readonly sent: RuntimeMessage[] = []
  closed = false
  start(): void {}
  close(): void {
    this.closed = true
  }
  postMessage(message: RuntimeMessage): void {
    this.sent.push(message)
    if (message.type === 'chat-state') pendingStateEvents += 1
    const waiter = message.requestId ? this.waiters.get(message.requestId) : undefined
    if (waiter && message.requestId) {
      this.waiters.delete(message.requestId)
      waiter(message)
    }
  }
  deliver(message: RuntimeMessage): void {
    this.emit('message', { data: message })
  }
  private readonly waiters = new Map<string, (message: RuntimeMessage) => void>()
  waitFor(requestId: string, timeoutMs: number): Promise<RuntimeMessage> {
    return new Promise<RuntimeMessage>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiters.delete(requestId)
        reject(new Error(`等待 ${requestId} 的应答超时（${timeoutMs} ms）`))
      }, timeoutMs)
      this.waiters.set(requestId, (message) => {
        clearTimeout(timer)
        resolve(message)
      })
    })
  }
  /** 抛掉一个应答等待（模拟主进程侧超时：应答永远不会再被消费）。 */
  dropWaiter(requestId: string): void {
    this.waiters.delete(requestId)
  }
  countSince(index: number, type: string): number {
    return this.sent.slice(index).filter((message) => message.type === type).length
  }
}

let port: FakePort

async function call(
  message: Record<string, unknown>,
  timeoutMs = 20_000
): Promise<RuntimeMessage> {
  const requestId = randomUUID()
  const waiter = port.waitFor(requestId, timeoutMs)
  port.deliver({ ...message, requestId })
  const ack = await waiter
  return { ...ack, requestId }
}

function sendNoWait(message: Record<string, unknown>): string {
  const requestId = randomUUID()
  port.deliver({ ...message, requestId })
  return requestId
}

async function snapshot(): Promise<OrganizationSnapshot> {
  const ack = await call({ type: 'org-get-snapshot' })
  if (!ack.ok || !ack.snapshot) throw new Error(String(ack.error ?? '快照读取失败'))
  return ack.snapshot as OrganizationSnapshot
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

/** 旧侧栏的“读了状态又按状态广播再读”回路：用一个上限防止脚本自己跑飞。 */
const LEGACY_REFETCH_LIMIT = 6
let pendingStateEvents = 0
let previewRequestsSent = 0

async function readAllStates(conversationIds: string[]): Promise<void> {
  previewRequestsSent += conversationIds.length
  await Promise.all(
    conversationIds.map((conversationId) =>
      call({ type: 'chat-get-state', conversationId }, 20_000).then(
        () => undefined,
        () => undefined
      )
    )
  )
}

async function prepareDatabase(): Promise<{ organizationId: string; taskIds: string[] }> {
  await rm(WORK_DIR, { recursive: true, force: true })
  await mkdir(WORK_DIR, { recursive: true })

  const repo = createOrganizationRepository(DB_PATH)
  await repo.open()
  try {
    const organization = repo.createOrganization({
      name: '预览验收小队',
      description: '预览与活动会话回归',
      newChief: { name: '预览首席', title: '总指挥', responsibilities: '协调' },
      newMembers: [{ name: '预览开发', title: '开发', responsibilities: '实现' }]
    })
    const member = organization.bots.find((bot) => !bot.isChief)!
    const taskIds: string[] = []
    for (let index = 0; index < TASK_COUNT; index += 1) {
      const taskId = `task-preview-${index.toString().padStart(2, '0')}`
      taskIds.push(taskId)
      repo.createTask({
        id: taskId,
        organizationId: organization.id,
        parentTaskId: null,
        dispatcherKind: 'user',
        dispatcherBotId: null,
        dispatcherName: '用户',
        executorBotId: member.id,
        executorName: member.name,
        title: `预览会话 ${index}`,
        instructions: '',
        conversationId: `task:${taskId}`
      })
      repo.upsertTaskMessage(taskId, {
        id: `user-${taskId}`,
        role: 'user',
        text: `第 ${index} 条会话的提问`,
        status: 'complete',
        createdAt: new Date(2026, 0, 1, 0, index).toISOString()
      })
      repo.upsertTaskMessage(taskId, {
        id: `assistant-${taskId}`,
        role: 'assistant',
        text: `第 ${index} 条会话的回复摘要`,
        status: 'complete',
        createdAt: new Date(2026, 0, 1, 0, index, 30).toISOString()
      })
    }
    return { organizationId: organization.id, taskIds }
  } finally {
    await repo.close()
  }
}

async function buildRuntimeBundle(): Promise<void> {
  await build({
    entryPoints: [join(process.cwd(), 'src', 'runtime', 'index.ts')],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node22',
    external: ['electron', '@earendil-works/pi-coding-agent'],
    outfile: RUNTIME_BUNDLE,
    logLevel: 'warning'
  })
}

async function startRuntime(): Promise<void> {
  port = new FakePort()
  ;(process as unknown as { parentPort: FakePort }).parentPort = port
  process.env.RAYA_WORKSPACE_DIR = join(WORK_DIR, 'workspaces')
  process.env.RAYA_APPS_DIR = join(WORK_DIR, 'apps')
  process.env.RAYA_DB_PATH = DB_PATH
  process.env.RAYA_RUNTIME = '1'
  // 只加载模块里的消息循环：bootstrap 会自己完成 SQLite 打开与握手。
  await import(pathToFileURL(RUNTIME_BUNDLE).href)
  const deadline = Date.now() + 30_000
  while (Date.now() < deadline) {
    if (port.sent.some((message) => message.type === 'runtime-ready')) return
    await sleep(20)
  }
  throw new Error('runtime-ready 握手超时')
}

async function main(): Promise<void> {
  const rawLog = console.log
  const rawError = console.error
  console.log = (...args: unknown[]): void => {
    runtimeLog.push(args.map((value) => String(value)).join(' '))
  }
  console.error = (...args: unknown[]): void => {
    runtimeLog.push(`[stderr] ${args.map((value) => String(value)).join(' ')}`)
  }
  try {
    await run()
  } finally {
    console.log = rawLog
    console.error = rawError
  }
}

async function run(): Promise<void> {
  const { taskIds } = await prepareDatabase()
  await buildRuntimeBundle()
  await startRuntime()

  const ready = port.sent.find((message) => message.type === 'runtime-ready') as
    | { storageStatus?: string }
    | undefined
  record(
    'runtime-boots-on-isolated-db',
    ready?.storageStatus === 'ready',
    `storage=${String(ready?.storageStatus)} db=${DB_PATH}`
  )

  // ---------------------------------------------------------------- NEW-1 / NP-1
  const base = await snapshot()
  const before = String(base.activeConversationId)
  const taskConversations = taskIds.map((taskId) => `task:${taskId}`)

  let mark = port.sent.length
  for (const conversationId of taskConversations) {
    await call({ type: 'chat-get-state', conversationId })
  }
  const snapshotsAfterReads = port.countSince(mark, 'org-snapshot')
  const afterReads = await snapshot()
  record(
    'reads-do-not-overwrite-active-conversation',
    String(afterReads.activeConversationId) === before,
    `before=${before} after=${String(afterReads.activeConversationId)} 快照广播=${snapshotsAfterReads}`,
    { before, after: String(afterReads.activeConversationId), snapshotsAfterReads }
  )

  // 二次读取（相当于又一次侧栏轮询）也不得改变。
  for (const conversationId of taskConversations) {
    await call({ type: 'chat-get-state', conversationId })
  }
  const afterSecondReads = await snapshot()
  record(
    'repeated-reads-keep-active-conversation',
    String(afterSecondReads.activeConversationId) === before,
    `after=${String(afterSecondReads.activeConversationId)}`,
    { after: String(afterSecondReads.activeConversationId) }
  )

  // 显式导航：只有这一条消息能改「上次活动会话」。
  const explicit = taskConversations[3]
  let activateAck: RuntimeMessage | null = null
  try {
    activateAck = await call({ type: 'chat-set-active', conversationId: explicit }, 8_000)
  } catch {
    activateAck = null
  }
  const afterActivate = await snapshot()
  record(
    'explicit-navigation-writes-active-conversation',
    activateAck?.ok === true && String(afterActivate.activeConversationId) === explicit,
    `ack=${String(activateAck?.ok)} active=${String(afterActivate.activeConversationId)} expected=${explicit}`,
    { active: String(afterActivate.activeConversationId), expected: explicit }
  )

  for (const conversationId of taskConversations) {
    await call({ type: 'chat-get-state', conversationId })
  }
  const afterReadsPostNav = await snapshot()
  record(
    'reads-after-navigation-keep-user-choice',
    String(afterReadsPostNav.activeConversationId) === explicit,
    `after=${String(afterReadsPostNav.activeConversationId)} expected=${explicit}`
  )

  // ---------------------------------------------------------------- NEW-2a 预览批量
  mark = port.sent.length
  const previewStart = Date.now()
  let previewAck: RuntimeMessage | null = null
  let previewFailure = ''
  try {
    previewAck = await call({ type: 'chat-get-previews', conversationIds: taskConversations }, 5_000)
  } catch (error) {
    previewFailure = error instanceof Error ? error.message : String(error)
  }
  const previewMs = Date.now() - previewStart
  const previewIpcCount = port.sent
    .slice(mark)
    .filter((message) => message.type === 'chat-previews-ack').length
  const previews = (previewAck?.previews ?? []) as { conversationId: string; text: string; at: string | null }[]
  const expectedText = `第 19 条会话的回复摘要`
  const lastPreview = previews.find((item) => item.conversationId === `task:${taskIds[19]}`)
  record(
    'previews-are-batched-in-one-ipc',
    previews.length === TASK_COUNT &&
      previewIpcCount === 1 &&
      previewMs < 1_000 &&
      (lastPreview?.text ?? '') === expectedText,
    previewFailure
      ? `失败：${previewFailure}`
      : `返回 ${previews.length}/${TASK_COUNT} 条 · IPC ${previewIpcCount} 次 · ${previewMs} ms · 末条="${lastPreview?.text ?? ''}"`,
    { previews: previews.length, ipc: previewIpcCount, ms: previewMs, lastText: lastPreview?.text ?? null }
  )
  record(
    'previews-do-not-open-sessions',
    port.countSince(mark, 'chat-state') === 0,
    `批量预览期间的 chat-state 广播=${port.countSince(mark, 'chat-state')}`
  )

  // ---------------------------------------------------------------- NEW-2b 导航延迟
  // 先热一遍：把每条会话的会话服务建好，避免把「首次创建」算进风暴里。
  for (const conversationId of taskConversations) {
    await call({ type: 'chat-get-state', conversationId })
  }
  const organizationIds = (await snapshot()).organizations.filter((org) => !org.isSystem).map((org) => org.id)

  const legacy = await storm({
    label: 'legacy-preview-storm',
    durationMs: 2_000,
    tickMs: 33,
    fire: async () => {
      // 旧渲染层行为：每个 tick 为每条会话并发读一次完整状态，
      // 而每次读取都会广播一条会话状态，侧栏又据此再拉一整批（就是线上 817 次超时的自激回路）。
      await readAllStates(taskConversations)
      const refetches = Math.min(pendingStateEvents, LEGACY_REFETCH_LIMIT)
      pendingStateEvents = 0
      for (let index = 0; index < refetches; index += 1) {
        await readAllStates(taskConversations)
      }
    },
    organizationIds
  })

  const batched = await storm({
    label: 'batched-preview-storm',
    durationMs: 2_000,
    tickMs: 33,
    fire: async () => {
      // 新渲染层行为：一个 tick 一次批量预览；若运行时还没有该 IPC（旧码）则退化为逐条读。
      try {
        previewRequestsSent += 1
        await call({ type: 'chat-get-previews', conversationIds: taskConversations }, 3_000)
      } catch {
        await readAllStates(taskConversations)
      }
    },
    organizationIds
  })

  record(
    'navigation-stays-responsive-during-preview-storm',
    batched.navMaxMs < 1_000 &&
      batched.navErrors === 0 &&
      batched.previewRequests * 10 <= legacy.previewRequests,
    `批量预览风暴：${batched.previewRequests} 次预览请求、nav 最大 ${batched.navMaxMs} ms（平均 ${batched.navAvgMs} ms，${batched.navCount} 次，错误 ${batched.navErrors}）` +
      ` · 旧式风暴：${legacy.previewRequests} 次预览请求、nav 最大 ${legacy.navMaxMs} ms（平均 ${legacy.navAvgMs} ms，错误 ${legacy.navErrors}）`,
    { legacy, batched }
  )

  // ---------------------------------------------------------------- NEW-2 隐藏 pending
  const teamIds = (await snapshot()).organizations.filter((org) => !org.isSystem).map((org) => org.id)
  const victim = teamIds[teamIds.length - 1]
  const proposeRequestId = randomUUID()
  const proposeWaiter = port.waitFor(proposeRequestId, 20_000)
  port.deliver({
    type: 'org-propose-ui',
    requestId: proposeRequestId,
    payload: { kind: 'delete_organization', input: { organizationId: victim } }
  })
  const proposeAck = await proposeWaiter
  const proposalId = String((proposeAck.proposal as { id?: string } | undefined)?.id ?? '')
  // 模拟主进程 8s 超时：应答被丢掉，界面永远收不到这张卡。
  port.dropWaiter(proposeRequestId)

  // 场景一：冲突提示必须给出可达入口（卡片在 Main bot 对话里）。
  let conflictText = ''
  try {
    await call({
      type: 'org-propose-ui',
      payload: { kind: 'copy_organization', input: { organizationId: teamIds[0], name: '被挡住的复制' } }
    })
  } catch (error) {
    conflictText = error instanceof Error ? error.message : String(error)
  }
  const conflictAck = port.sent
    .slice(-4)
    .find((message) => message.type === 'org-ack' && message.ok === false)
  const conflictMessage = String(
    (conflictAck as { error?: string } | undefined)?.error ?? conflictText
  )
  record(
    'pending-conflict-points-to-reachable-entry',
    conflictMessage.includes('入口：'),
    `提示="${conflictMessage}"`,
    { conflictMessage }
  )

  // 场景二：应答丢失后回滚，后续变更不需要重启就能继续。
  const discardAck = await call(
    {
      type: 'org-discard-ui-proposal',
      proposalRequestId: proposeRequestId,
      proposalId
    },
    5_000
  ).catch(() => null)
  const afterDiscard = await snapshot()
  const pendingAfterDiscard = afterDiscard.pendingProposals.length
  let retryProposed = false
  let retryError = ''
  try {
    const retry = await call({
      type: 'org-propose-ui',
      payload: { kind: 'copy_organization', input: { organizationId: teamIds[0], name: '回滚后的复制' } }
    })
    retryProposed = retry.ok === true
    const retryId = String((retry.proposal as { id?: string } | undefined)?.id ?? '')
    if (retryId) {
      await call({ type: 'org-reject-proposal', proposalId: retryId })
    }
  } catch (error) {
    retryError = error instanceof Error ? error.message : String(error)
  }
  record(
    'lost-propose-ack-rolls-back-hidden-pending',
    discardAck !== null && pendingAfterDiscard === 0 && retryProposed,
    `回滚 ack=${discardAck ? 'yes' : 'no'} · 回滚后 pending=${pendingAfterDiscard} · 重新提案=${retryProposed}${retryError ? `（${retryError}）` : ''}`,
    { pendingAfterDiscard, retryProposed, retryError }
  )

  const verdict = checks.every((check) => check.ok) ? 'pass' : 'fail'
  await writeFile(join(OUTPUT_DIR, 'runtime.log'), `${runtimeLog.join('\n')}\n`, 'utf8')
  await writeFile(
    join(OUTPUT_DIR, 'verification.json'),
    JSON.stringify(
      {
        verdict,
        generatedAt: new Date().toISOString(),
        gitHead: process.env.RAYA_VERIFY_HEAD ?? null,
        checks,
        evidence,
        isolation: { databasePath: DB_PATH, workspace: join(WORK_DIR, 'workspaces') }
      },
      null,
      2
    ),
    'utf8'
  )

  const failed = checks.filter((check) => !check.ok)
  print(`\nSUMMARY total=${checks.length} passed=${checks.length - failed.length} failed=${failed.length}`)
  if (failed.length > 0) process.exitCode = 1
  // runtime 里的 SQLite / 定时器会拖住进程：结论写完后主动退出。
  await sleep(50)
  process.exit(process.exitCode ?? 0)
}

interface StormResult {
  label: string
  navCount: number
  navMaxMs: number
  navAvgMs: number
  navErrors: number
  navP95Ms: number
  previewRequests: number
}

/** 并发跑「预览风暴 + 连续切团队」，记录切团队 RTT。 */
async function storm(options: {
  label: string
  durationMs: number
  tickMs: number
  fire: () => Promise<void>
  organizationIds: string[]
}): Promise<StormResult> {
  const navLatencies: number[] = []
  let navErrors = 0
  const previewRequestsAtStart = previewRequestsSent
  let storming = true
  let navIndex = 0

  const previewLoop = (async (): Promise<void> => {
    while (storming) {
      void options.fire()
      await sleep(options.tickMs)
    }
  })()

  const navLoop = (async (): Promise<void> => {
    while (storming) {
      const organizationId = options.organizationIds[navIndex % options.organizationIds.length]
      navIndex += 1
      const startedAt = Date.now()
      try {
        await call({ type: 'org-set-current', organizationId }, 15_000)
        navLatencies.push(Date.now() - startedAt)
      } catch {
        navErrors += 1
        navLatencies.push(Date.now() - startedAt)
      }
      await sleep(60)
    }
  })()

  await sleep(options.durationMs)
  storming = false
  await Promise.all([previewLoop, navLoop])
  // 风暴里的预览请求还在飞：等它们落地，再看延迟（运行时会串行处理消息）。
  await sleep(300)

  const sorted = navLatencies.slice().sort((left, right) => left - right)
  const p95 = sorted.length > 0 ? sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))] : 0
  const total = navLatencies.reduce((sum, value) => sum + value, 0)
  return {
    label: options.label,
    navCount: navLatencies.length,
    navMaxMs: sorted.length > 0 ? sorted[sorted.length - 1] : 0,
    navAvgMs: navLatencies.length > 0 ? Math.round(total / navLatencies.length) : 0,
    navErrors,
    navP95Ms: p95,
    previewRequests: previewRequestsSent - previewRequestsAtStart
  }
}

void main().catch((error: unknown) => {
  process.stderr.write(`${String(error)}\n`)
  process.exitCode = 1
  process.exit(1)
})