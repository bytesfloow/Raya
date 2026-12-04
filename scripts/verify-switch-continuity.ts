/**
 * FIX-2 回归：切换会话 / 团队不得中止正在生成的回复。
 *
 * 场景（不启动 Electron、不调用真实模型）：
 * 1. 任务会话 A 正在流式生成；
 * 2. 模拟导航：把活动会话记到 B，并打开 B 的会话状态（旧验收正是这一步之后去读了错的会话）；
 * 3. A 仍在 streaming，随后正常完成并落库 assistant 全文；
 * 4. 若会话确实在生成中被关闭，状态里必须有可见的「已取消」助手消息或中断提示，
 *    不能只剩用户消息、也不能留下永远 streaming 的占位。
 *
 * 运行：
 *   npx esbuild scripts/verify-switch-continuity.ts --bundle --platform=node --format=esm \
 *     --external:@earendil-works/pi-coding-agent \
 *     --outfile=tmp/verify-switch-continuity/verify-switch-continuity.mjs
 *   node tmp/verify-switch-continuity/verify-switch-continuity.mjs
 */
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createOrganizationRepository } from '../src/persistence/index.ts'
import { SystemActionService } from '../src/runtime/organization/actions.ts'
import { createTaskStoreService } from '../src/runtime/tasks/store.ts'
import { ConversationManager } from '../src/runtime/chat/manager.ts'
import { CustomAppService } from '../src/runtime/apps/custom.ts'
import { recordActiveConversation } from '../src/runtime/navigation/active-conversation.ts'
import type { SessionBackend, SessionCreateOptions } from '../src/runtime/chat/backend.ts'
import type { ChatSessionState } from '../src/shared/chat.ts'

const OUTPUT_DIR = join(process.cwd(), 'tmp', 'verify-switch-continuity')
const WORK_DIR = join(OUTPUT_DIR, 'runtime-tmp')
const DB_PATH = join(WORK_DIR, 'raya.db')
const WORKSPACE_ROOT = join(WORK_DIR, 'workspaces')
const APPS_ROOT = join(WORK_DIR, 'apps')
const TASK_A = 'task-switch-a'
const TASK_B = 'task-switch-b'
const CID_A = `task:${TASK_A}`
const CID_B = `task:${TASK_B}`

interface Check {
  name: string
  ok: boolean
  detail: string
}

const checks: Check[] = []
const evidence: Record<string, unknown> = {}
function record(name: string, ok: boolean, detail: string, extra?: unknown): void {
  checks.push({ name, ok, detail })
  if (extra !== undefined) evidence[name] = extra
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}: ${detail}`)
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

async function waitFor<T>(read: () => T | null | undefined, timeoutMs = 3000): Promise<T | null> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const value = read()
    if (value) return value
    await sleep(10)
  }
  return read() ?? null
}

async function main(): Promise<void> {
  await rm(WORK_DIR, { recursive: true, force: true })
  await mkdir(WORKSPACE_ROOT, { recursive: true })
  await mkdir(APPS_ROOT, { recursive: true })
  process.env.RAYA_DB_PATH = DB_PATH
  process.env.RAYA_APPS_DIR = APPS_ROOT

  const repo = createOrganizationRepository(DB_PATH)
  await repo.open()
  const customApps = new CustomAppService({ userRoot: APPS_ROOT, builtinRoot: join(APPS_ROOT, 'builtin'), binRoot: join(APPS_ROOT, 'bin') })
  await customApps.ensureRoots()

  /** 生成闸门：send 先推一段增量，再由测试手动放行或由 close 释放。 */
  const gates = new Map<string, { release: (value?: string) => void; options: SessionCreateOptions }>()
  const emittedStates: ChatSessionState[] = []

  const backend: SessionBackend = {
    async create(options: SessionCreateOptions) {
      let release!: (value?: string) => void
      const done = new Promise<string | undefined>((resolve) => {
        release = (value) => resolve(value)
      })
      // cwd 末段就是 taskId：任务工作区 .../tasks/<taskId>
      const taskId = options.cwd.replace(/\\/g, '/').split('/').pop() ?? options.cwd
      gates.set(taskId, { release, options })
      return {
        id: `fixture-${taskId}`,
        modelLabel: 'fixture/model',
        sessionFile: null,
        async send() {
          options.onEvent({ type: 'delta', delta: '部分回复' })
          return await done
        },
        async cancel() {
          release(undefined)
        },
        async close() {
          release(undefined)
        }
      }
    }
  }

  const manager = new ConversationManager({
    repo,
    actions: new SystemActionService(repo, () => undefined, () => undefined, undefined, customApps),
    tasks: createTaskStoreService({
      repo,
      workspaceRoot: WORKSPACE_ROOT,
      onChanged: () => undefined
    }),
    backend,
    workspaceRoot: WORKSPACE_ROOT,
    appBinDir: join(APPS_ROOT, 'bin'),
    emitChat: (event) => {
      if (event.type === 'state') emittedStates.push(event.state)
    },
    customApps
  })

  try {
    const team = repo.createOrganization({
      name: '切换连续性验收团队',
      description: 'FIX-2',
      newChief: { name: '切换首席', title: '总指挥', responsibilities: '协调' },
      newMembers: [{ name: '切换执行', title: '执行', responsibilities: '执行' }]
    })
    const executor = team.bots.find((bot) => !bot.isChief)!
    for (const id of [TASK_A, TASK_B]) {
      repo.createTask({
        id,
        organizationId: team.id,
        parentTaskId: null,
        dispatcherKind: 'user',
        dispatcherBotId: null,
        dispatcherName: '用户',
        executorBotId: executor.id,
        executorName: executor.name,
        title: `切换连续性 ${id}`,
        instructions: '',
        conversationId: `task:${id}`
      })
    }

    /* ---------------- 1. 生成中切走：不得关闭 / 中止 ---------------- */
    await manager.send(CID_A, '请写一篇长文')
    const streamingA = await waitFor(() => {
      const state = emittedStates.filter((item) => item.conversationId === CID_A).at(-1)
      return state?.phase === 'streaming' ? state : null
    })
    record(
      'a-is-streaming-before-switch',
      Boolean(streamingA),
      `phase=${streamingA?.phase ?? '(none)'} messages=${streamingA?.messages.length ?? 0}`
    )

    record(
      'navigation-records-the-other-conversation',
      recordActiveConversation(repo, CID_B),
      `active=${repo.getAppStateValue('active_conversation_id') ?? '(none)'}`
    )
    const stateB = await manager.getState(CID_B)
    record(
      'opening-another-conversation-succeeds',
      stateB.conversationId === CID_B && stateB.phase !== 'closed',
      `cid=${stateB.conversationId} phase=${stateB.phase}`
    )

    const duringSwitch = await manager.getState(CID_A)
    record(
      'switch-does-not-abort-the-running-turn',
      duringSwitch.phase === 'streaming' &&
        duringSwitch.messages.at(-1)?.status === 'streaming',
      `phase=${duringSwitch.phase} last=${duringSwitch.messages.at(-1)?.status ?? '(none)'}`
    )

    gates.get(TASK_A)?.release('这是完整回复')
    const completedA = await waitFor(() => {
      const state = emittedStates.filter((item) => item.conversationId === CID_A).at(-1)
      return state?.phase === 'ready' ? state : null
    })
    const assistantA = completedA?.messages.at(-1)
    record(
      'switch-back-sees-the-completed-reply',
      completedA?.phase === 'ready' &&
        assistantA?.role === 'assistant' &&
        assistantA?.status === 'complete' &&
        assistantA?.text === '部分回复',
      `phase=${completedA?.phase ?? '(none)'} last=${assistantA?.role}:${assistantA?.status} text=${assistantA?.text ?? ''}`
    )

    /* ---------------- 2. 真的关闭：必须留可见中断标记，且不悬挂 ---------------- */
    await manager.send(CID_B, '再写一篇长文')
    const streamingB = await waitFor(() => {
      const state = emittedStates.filter((item) => item.conversationId === CID_B).at(-1)
      return state?.phase === 'streaming' ? state : null
    })
    record('b-is-streaming-before-close', Boolean(streamingB), `phase=${streamingB?.phase ?? '(none)'}`)

    await manager.closeAll()
    const closedB = emittedStates.filter((item) => item.conversationId === CID_B).at(-1)
    const interruptedAssistant = closedB?.messages.find(
      (message) => message.role === 'assistant' && message.status === 'cancelled'
    )
    const interruptedNotice = closedB?.messages.find(
      (message) => message.role === 'system' && message.text.includes('生成已中断')
    )
    record(
      'closing-mid-run-leaves-a-visible-interruption-marker',
      closedB?.phase === 'closed' && Boolean(interruptedAssistant || interruptedNotice),
      `phase=${closedB?.phase ?? '(none)'} assistant=${interruptedAssistant?.status ?? '(none)'} notice=${interruptedNotice ? 'yes' : 'no'}`
    )
    record(
      'closing-mid-run-does-not-leave-streaming-placeholder',
      closedB?.messages.every((message) => message.status !== 'streaming') === true,
      `statuses=${closedB?.messages.map((message) => `${message.role}:${message.status}`).join(',') ?? '(none)'}`
    )

    /* ---------------- 3. 重启式重新加载：中断记录可核验 ---------------- */
    const reloadedB = await manager.getState(CID_B)
    record(
      'interruption-is-persisted-not-just-in-memory',
      reloadedB.messages.some(
        (message) =>
          (message.role === 'assistant' && message.status === 'cancelled') ||
          (message.role === 'system' && message.text.includes('生成已中断'))
      ),
      `statuses=${reloadedB.messages.map((message) => `${message.role}:${message.status}`).join(',')}`
    )
  } finally {
    await repo.close()
  }

  const passed = checks.filter((check) => check.ok).length
  const failed = checks.length - passed
  await writeFile(
    join(OUTPUT_DIR, 'verification.json'),
    JSON.stringify({ checks, evidence }, null, 2),
    'utf8'
  )
  console.log(`\nSUMMARY total=${checks.length} passed=${passed} failed=${failed}`)
  if (failed > 0) process.exitCode = 1
}

await main()