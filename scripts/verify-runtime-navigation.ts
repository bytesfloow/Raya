/**
 * 导航 / 侧栏预览 / 系统变更的运行时回归（NEW-1、NP-1、NEW-2、NP-2、NP-3）。
 *
 * 覆盖三件在真实 Electron 里只能靠人眼观察的事，这里用「假 parentPort + 真 runtime 入口」
 * 在本机跑一遍：
 * 1. 侧栏预览轮询不得改写「上次活动会话」：只有显式的 chat-set-active 才写；
 * 2. 20 条成员会话（session:<id>）的预览必须一次批量 IPC 取回，且不创建 PI 会话、不广播快照；
 * 3. 预览风暴（模拟生成中侧栏逐条预览）期间，切换团队（org-set-current）仍能 1s 内返回；
 * 4. 界面发起的 org-apply 直接生效，不需要待确认状态。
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
import { writeWorkingDirectory } from '../src/runtime/settings/general-settings.ts'
import { chiefConversationId } from '../src/shared/chat.ts'
import type { OrganizationSnapshot } from '../src/shared/organization.ts'

const OUTPUT_DIR = join(process.cwd(), 'tmp', 'verify-runtime-navigation')
const WORK_DIR = join(OUTPUT_DIR, 'runtime-tmp')
const DB_PATH = join(WORK_DIR, 'raya.db')
const RUNTIME_BUNDLE = join(WORK_DIR, 'runtime.cjs')
/** 应用数据目录：会话文件与归档都写在这里（旧的 RAYA_WORKSPACE_DIR 已不存在）。 */
const DATA_DIR = join(WORK_DIR, 'data')
/** 全局工作目录：指向隔离目录，runtime 不得碰用户主目录。 */
const WORKING_DIR = join(WORK_DIR, 'working')
const SESSION_COUNT = 20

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
    // 读一条成员会话的完整内容会回一条 session-ack：旧侧栏据此再拉一整批。
    if (message.type === 'session-ack') pendingReadAcks += 1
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
let pendingReadAcks = 0
let previewRequestsSent = 0

/**
 * 逐条读一条成员会话的完整内容（旧侧栏的读法）。
 * 成员会话只能只读查看：走 session-get-conversation，不创建会话服务、不广播状态。
 */
async function readAllSessions(
  organizationId: string,
  sessionIds: string[]
): Promise<void> {
  previewRequestsSent += sessionIds.length
  await Promise.all(
    sessionIds.map((sessionId) =>
      call({ type: 'session-get-conversation', organizationId, sessionId }, 20_000).then(
        () => undefined,
        () => undefined
      )
    )
  )
}

async function prepareDatabase(): Promise<{ organizationId: string; sessionIds: string[] }> {
  await rm(WORK_DIR, { recursive: true, force: true })
  await mkdir(WORK_DIR, { recursive: true })
  await mkdir(DATA_DIR, { recursive: true })
  await mkdir(WORKING_DIR, { recursive: true })

  const repo = createOrganizationRepository(DB_PATH)
  await repo.open()
  try {
    const organization = repo.createOrganization({
      name: '预览验收小队',
      description: '预览与活动会话回归',
      newChief: { name: '预览首席', title: '总指挥', responsibilities: '协调' },
      newMembers: [{ name: '预览开发', title: '开发', responsibilities: '实现' }]
    })
    const chief = organization.bots.find((bot) => bot.isChief)!
    const member = organization.bots.find((bot) => !bot.isChief)!
    const sessionIds: string[] = []
    for (let index = 0; index < SESSION_COUNT; index += 1) {
      const sessionId = `session-preview-${index.toString().padStart(2, '0')}`
      sessionIds.push(sessionId)
      repo.createSession({
        id: sessionId,
        organizationId: organization.id,
        chiefBotId: chief.id,
        chiefName: chief.name,
        memberBotId: member.id,
        memberName: member.name,
        title: `预览会话 ${index}`,
        instructions: '',
        conversationId: `session:${sessionId}`
      })
      repo.upsertSessionMessage(sessionId, {
        id: `user-${sessionId}`,
        role: 'user',
        text: `第 ${index} 条会话的提问`,
        status: 'complete',
        createdAt: new Date(2026, 0, 1, 0, index).toISOString()
      })
      repo.upsertSessionMessage(sessionId, {
        id: `assistant-${sessionId}`,
        role: 'assistant',
        text: `第 ${index} 条会话的回复摘要`,
        status: 'complete',
        createdAt: new Date(2026, 0, 1, 0, index, 30).toISOString()
      })
    }
    // 全局工作目录来自通用设置：指向隔离目录，runtime 不得碰用户主目录。
    writeWorkingDirectory(repo, WORKING_DIR)
    return { organizationId: organization.id, sessionIds }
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
  process.env.RAYA_DATA_DIR = DATA_DIR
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
  const { organizationId, sessionIds } = await prepareDatabase()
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
  const sessionConversations = sessionIds.map((sessionId) => `session:${sessionId}`)

  // 侧栏读成员会话：只能只读查看，走 session-get-conversation（chat-get-state 会拒绝成员会话）。
  let mark = port.sent.length
  for (const sessionId of sessionIds) {
    await call({ type: 'session-get-conversation', organizationId, sessionId })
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
  await call({ type: 'chat-get-previews', conversationIds: sessionConversations })
  for (const sessionId of sessionIds) {
    await call({ type: 'session-get-conversation', organizationId, sessionId })
  }
  const afterSecondReads = await snapshot()
  record(
    'repeated-reads-keep-active-conversation',
    String(afterSecondReads.activeConversationId) === before,
    `after=${String(afterSecondReads.activeConversationId)}`,
    { after: String(afterSecondReads.activeConversationId) }
  )

  // 显式导航：只有这一条消息能改「上次活动会话」。用户现在只能打开 Chief 会话。
  const explicit = chiefConversationId(organizationId)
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

  await call({ type: 'chat-get-previews', conversationIds: sessionConversations })
  for (const sessionId of sessionIds) {
    await call({ type: 'session-get-conversation', organizationId, sessionId })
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
    previewAck = await call({ type: 'chat-get-previews', conversationIds: sessionConversations }, 5_000)
  } catch (error) {
    previewFailure = error instanceof Error ? error.message : String(error)
  }
  const previewMs = Date.now() - previewStart
  const previewIpcCount = port.sent
    .slice(mark)
    .filter((message) => message.type === 'chat-previews-ack').length
  const previews = (previewAck?.previews ?? []) as { conversationId: string; text: string; at: string | null }[]
  const expectedText = `第 19 条会话的回复摘要`
  const lastPreview = previews.find((item) => item.conversationId === `session:${sessionIds[19]}`)
  record(
    'previews-are-batched-in-one-ipc',
    previews.length === SESSION_COUNT &&
      previewIpcCount === 1 &&
      previewMs < 1_000 &&
      (lastPreview?.text ?? '') === expectedText,
    previewFailure
      ? `失败：${previewFailure}`
      : `返回 ${previews.length}/${SESSION_COUNT} 条 · IPC ${previewIpcCount} 次 · ${previewMs} ms · 末条="${lastPreview?.text ?? ''}"`,
    { previews: previews.length, ipc: previewIpcCount, ms: previewMs, lastText: lastPreview?.text ?? null }
  )
  record(
    'previews-do-not-open-sessions',
    port.countSince(mark, 'chat-state') === 0,
    `批量预览期间的 chat-state 广播=${port.countSince(mark, 'chat-state')}`
  )

  // ---------------------------------------------------------------- NEW-2b 导航延迟
  // 先热一遍：把每条成员会话读通一次，避免把「首次读取」算进风暴里。
  for (const sessionId of sessionIds) {
    await call({ type: 'session-get-conversation', organizationId, sessionId })
  }
  const organizationIds = (await snapshot()).organizations.filter((org) => !org.isSystem).map((org) => org.id)

  const legacy = await storm({
    label: 'legacy-preview-storm',
    durationMs: 2_000,
    tickMs: 33,
    fire: async () => {
      // 旧渲染层行为：每个 tick 为每条会话并发读一次完整内容，
      // 而每次读取都会回一条结果，侧栏又据此再拉一整批（就是线上 817 次超时的自激回路）。
      await readAllSessions(organizationId, sessionIds)
      const refetches = Math.min(pendingReadAcks, LEGACY_REFETCH_LIMIT)
      pendingReadAcks = 0
      for (let index = 0; index < refetches; index += 1) {
        await readAllSessions(organizationId, sessionIds)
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
        await call({ type: 'chat-get-previews', conversationIds: sessionConversations }, 3_000)
      } catch {
        await readAllSessions(organizationId, sessionIds)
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

  // ---------------------------------------------------------------- org-apply 直接生效
  const beforeApply = await snapshot()
  const teamCountBefore = beforeApply.organizations.length
  const createAck = await call({
    type: 'org-apply',
    action: {
      kind: 'create_organization',
      input: {
        name: '直接变更验收团队',
        newChief: { name: '直接变更首席', responsibilities: '统筹团队工作' }
      }
    }
  })
  const afterCreate = await snapshot()
  const createdTeam = afterCreate.organizations.find((org) => org.name === '直接变更验收团队')
  record(
    'org-apply-creates-immediately',
    createAck.ok === true &&
      Boolean(createdTeam) &&
      afterCreate.organizations.length === teamCountBefore + 1,
    `ack=${String(createAck.ok)} team=${createdTeam?.id ?? '(none)'} count=${afterCreate.organizations.length}`
  )

  const deleteAck = await call({
    type: 'org-apply',
    action: {
      kind: 'delete_organization',
      input: { organizationId: createdTeam?.id ?? '' }
    }
  })
  const afterDelete = await snapshot()
  record(
    'org-apply-deletes-immediately',
    deleteAck.ok === true &&
      afterDelete.organizations.length === teamCountBefore &&
      !afterDelete.organizations.some((org) => org.name === '直接变更验收团队'),
    `ack=${String(deleteAck.ok)} count=${afterDelete.organizations.length}`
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
        isolation: { databasePath: DB_PATH, dataDir: DATA_DIR, workingDirectory: WORKING_DIR }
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