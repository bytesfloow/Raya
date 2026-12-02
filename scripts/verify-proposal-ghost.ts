/**
 * 幽灵提案卡 / 延迟提案（OR G-1 残留）的回归验收。
 *
 * 复现的机械链路（来自 tmp/e2e/instances/org/logs/main.log）：
 *   1. 旧卡片占住唯一的待确认槽位；
 *   2. 委派任务（会话 task:<taskId>）提交变更，被 proposal_pending_conflict 立即拒绝；
 *   3. 旧卡片被用户处理，槽位释放；
 *   4. 同一任务被重新投递（Chief 用 dispatch_task append=true 追加指令 / 执行者再次调用工具）；
 *   5. 当前实现会为同一任务、同一变更再出一张 pending 卡 —— 即用户看到的“突然冒出的待确认卡”。
 *
 * 修复后期望：
 *   - 第 5 步不再出卡：同一任务 + 同一变更只允许成功出卡一次（稳定错误码）；
 *   - 已 applied 的同一变更被同一任务重复投递时返回 proposal_already_applied，不重复执行；
 *   - 委派任务不会有永久 working 的终态：执行者结束运行却没有 report_task 时落为 failed。
 *
 * 不启动 Electron、不调用真实模型、不读 AppData：
 * 使用项目内 tmp/verify-proposal-ghost/runtime-tmp 下的隔离 SQLite。
 *
 * 运行：
 *   npx esbuild scripts/verify-proposal-ghost.ts --bundle --platform=node --format=esm \
 *     --outfile=tmp/verify-proposal-ghost/verify-proposal-ghost.mjs
 *   node tmp/verify-proposal-ghost/verify-proposal-ghost.mjs
 */
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createOrganizationRepository } from '../src/persistence/index.ts'
import {
  ProposalService,
  type ProposalConflictError
} from '../src/runtime/organization/proposals.ts'
import { ConversationManager } from '../src/runtime/chat/manager.ts'
import { TaskStoreService } from '../src/runtime/tasks/store.ts'
import type { SessionBackend, SessionCreateOptions, AgentSessionHandle } from '../src/runtime/chat/backend.ts'
import { MAIN_BOT_ID, ORG_ADMIN_BOT_ID, SYSTEM_ORG_ID } from '../src/persistence/db.ts'
import { MAIN_CONVERSATION_ID, taskConversationId } from '../src/shared/chat.ts'
import type { ProposalView } from '../src/shared/organization.ts'

const OUTPUT_DIR = join(process.cwd(), 'tmp', 'verify-proposal-ghost')
const WORK_DIR = join(OUTPUT_DIR, 'runtime-tmp')
const DB_PATH = join(WORK_DIR, 'raya.db')
const WORKSPACE_ROOT = join(WORK_DIR, 'workspaces')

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

async function pendingView(proposals: ProposalService): Promise<ProposalView> {
  const deadline = Date.now() + 2000
  while (Date.now() < deadline) {
    const [view] = proposals.getPendingViews()
    if (view) return view
    await sleep(10)
  }
  throw new Error('提案没有在预期时间内进入待确认状态。')
}

/**
 * 提交一次提案但不无限等待确认结果：修复后重复投递会立即抛错；
 * 修复前会再建一张 pending 卡并一直挂着，这里用超时收口并记录。
 */
async function attemptPropose(
  proposals: ProposalService,
  payload: Parameters<ProposalService['propose']>[0],
  conversationId: string
): Promise<{ error: unknown; ghost: ProposalView | null }> {
  let error: unknown = null
  let ghost: ProposalView | null = null
  const call = proposals.propose(payload, undefined, conversationId).catch((failure: unknown) => {
    error = failure
    return null
  })
  const deadline = Date.now() + 500
  while (Date.now() < deadline) {
    const [view] = proposals.getPendingViews()
    if (view) {
      ghost = view
      break
    }
    if (error) break
    await sleep(10)
  }
  // 复现时确实建出了幽灵卡：收口掉，避免进程挂住。
  if (ghost) {
    await proposals.reject(ghost.id).catch(() => undefined)
    await Promise.race([call, sleep(500)])
  }
  return { error, ghost }
}

function errorCode(error: unknown): string {
  return String((error as { code?: unknown } | null)?.code ?? '')
}

/** 假后端：立即返回一段文本，不调用任何工具（模拟“执行者结束运行但没有 report_task”）。 */
function silentBackend(): SessionBackend {
  let seq = 0
  return {
    async create(_options: SessionCreateOptions): Promise<AgentSessionHandle> {
      seq += 1
      return {
        id: `fake-session-${seq}`,
        modelLabel: null,
        sessionFile: null,
        async send(): Promise<string | undefined> {
          return '已结束运行，但本次没有调用 report_task。'
        },
        async cancel(): Promise<void> {},
        async close(): Promise<void> {}
      }
    }
  }
}

async function main(): Promise<void> {
  await rm(WORK_DIR, { recursive: true, force: true })
  await mkdir(WORK_DIR, { recursive: true })
  await mkdir(WORKSPACE_ROOT, { recursive: true })

  const repo = createOrganizationRepository(DB_PATH)
  await repo.open()
  const proposals = new ProposalService(repo, () => undefined, () => undefined)

  try {
    const team = repo.createOrganization({
      name: '幽灵提案验收团队',
      description: '回归：待确认冲突后的重复投递',
      newChief: { name: '幽灵首席', title: '总指挥', responsibilities: '协调' },
      newMembers: [{ name: '幽灵执行', title: '执行', responsibilities: '执行任务' }]
    })
    const member = team.bots.find((bot) => !bot.isChief)!

    /* ------------------ 1. 旧卡片占住槽位 ------------------ */
    const oldCall = proposals.propose(
      {
        kind: 'create_bot',
        input: {
          name: '占位成员',
          responsibilities: '只用来占住唯一的待确认槽位',
          organizationId: team.id
        }
      },
      undefined,
      MAIN_CONVERSATION_ID
    )
    const old = await pendingView(proposals)
    record('old-card-holds-the-only-slot', old.status === 'pending', `id=${old.id} title=${old.title}`)

    /* ------------------ 2. 委派任务被 pending 拦截 ------------------ */
    // 委派任务由 Main 派发：卡片展示在 Main，与本会话自己的卡片共用同一个槽位。
    const ghostTask = repo.createTask({
      organizationId: SYSTEM_ORG_ID,
      parentTaskId: null,
      dispatcherKind: 'bot',
      dispatcherBotId: MAIN_BOT_ID,
      dispatcherName: '系统管家',
      executorBotId: ORG_ADMIN_BOT_ID,
      executorName: '组织管理员',
      title: '幽灵提案验收任务',
      instructions: '直接提案',
      conversationId: taskConversationId('task-ghost-verify')
    })
    const taskConversationIdValue = ghostTask.conversationId
    const ghostPayload = {
      kind: 'create_bot' as const,
      input: {
        name: '幽灵成员',
        responsibilities: '被旧卡拦截后不应在槽位释放时自动出卡',
        organizationId: team.id
      }
    }
    let conflict: unknown = null
    try {
      await proposals.propose(ghostPayload, undefined, taskConversationIdValue)
    } catch (error) {
      conflict = error
    }
    const conflictError = conflict as ProposalConflictError | null
    record(
      'task-proposal-is-blocked-immediately',
      errorCode(conflict) === 'proposal_pending_conflict' &&
        (conflictError?.pending?.id ?? '') === old.id &&
        (conflictError?.pending?.conversationId ?? '') === MAIN_CONVERSATION_ID,
      `code=${errorCode(conflict)} pending=${conflictError?.pending?.id ?? 'none'} conversation=${
        conflictError?.pending?.conversationId ?? 'none'
      }`
    )

    /* ------------------ 3. 旧卡片处理，槽位释放 ------------------ */
    await proposals.reject(old.id)
    await oldCall
    record(
      'slot-is-free-after-old-card-resolved',
      proposals.getPendingViews().length === 0,
      `pending=${proposals.getPendingViews().length}`
    )

    /* ------------------ 4/5. 同一任务被重新投递：不得再出卡 ------------------ */
    const replayAttempt = await attemptPropose(proposals, ghostPayload, taskConversationIdValue)
    const replay = replayAttempt.error
    const ghostPending = proposals.getPendingViews()
    record(
      're-delivered-task-does-not-create-a-ghost-card',
      replayAttempt.ghost === null && ghostPending.length === 0,
      `ghost=${replayAttempt.ghost?.id ?? 'none'} pending=${ghostPending.length} code=${errorCode(replay)}`
    )
    record(
      'replay-is-refused-with-stable-code',
      errorCode(replay) === 'proposal_attempt_blocked',
      `code=${errorCode(replay)} message=${(replay as Error | null)?.message ?? '(none)'}`
    )
    const ghostRows = repo
      .listProposals()
      .filter((row) => row.title.includes('幽灵成员'))
    record(
      'replay-does-not-write-a-proposal-row',
      ghostRows.length === 0,
      `rows=${ghostRows.map((row) => `${row.id}:${row.status}`).join(',') || '(none)'}`
    )

    /* ------------------ 6. 同一任务 + 同一变更只成功出卡一次 ------------------ */
    const onceConversation = taskConversationId('task-apply-once')
    const oncePayload = {
      kind: 'create_bot' as const,
      input: {
        name: '只应创建一次',
        responsibilities: '重复投递不得重复生效',
        organizationId: team.id
      }
    }
    const onceCall = proposals.propose(oncePayload, undefined, onceConversation)
    const onceView = await pendingView(proposals)
    const onceApplied = await proposals.confirm(onceView.id)
    const onceOutcome = await onceCall
    const botsAfterFirst = repo
      .getOrganization(team.id)!
      .bots.filter((bot) => bot.name === '只应创建一次').length
    record(
      'first-proposal-applies-once',
      onceApplied.status === 'applied' &&
        onceOutcome.status === 'applied' &&
        botsAfterFirst === 1,
      `status=${onceApplied.status} bots=${botsAfterFirst}`
    )

    const replayAppliedAttempt = await attemptPropose(proposals, oncePayload, onceConversation)
    const replayApplied = replayAppliedAttempt.error
    const botsAfterReplay = repo
      .getOrganization(team.id)!
      .bots.filter((bot) => bot.name === '只应创建一次').length
    record(
      'applied-change-is-not-proposed-twice',
      proposals.getPendingViews().length === 0 &&
        botsAfterReplay === 1 &&
        errorCode(replayApplied) === 'proposal_already_applied',
      `pending=${proposals.getPendingViews().length} bots=${botsAfterReplay} code=${errorCode(replayApplied)}`
    )

    /* ------------------ 7. 委派任务不得永久 working ------------------ */
    const tasks = new TaskStoreService({
      repo,
      workspaceRoot: WORKSPACE_ROOT,
      onChanged: () => undefined
    })
    const manager = new ConversationManager({
      repo,
      proposals,
      backend: silentBackend(),
      workspaceRoot: WORKSPACE_ROOT,
      appsRoot: join(WORKSPACE_ROOT, 'apps'),
      tasks,
      emitChat: () => undefined
    })
    const dispatched = await manager.dispatchTask(
      {
        conversationId: `chief:${team.id}`,
        organizationId: team.id,
        botId: team.bots.find((bot) => bot.isChief)!.id,
        isChief: true,
        currentTaskId: null,
        dispatcherKind: 'bot'
      },
      {
        to: member.id,
        title: '没有 report_task 的任务',
        instructions: '只回复一句话，不要调用 report_task。'
      }
    )
    const deadline = Date.now() + 10000
    let finalStatus = tasks.getTask(dispatched.id)?.status ?? 'missing'
    while (Date.now() < deadline && (finalStatus === 'working' || finalStatus === 'dispatched')) {
      await sleep(50)
      finalStatus = tasks.getTask(dispatched.id)?.status ?? 'missing'
    }
    record(
      'delegated-task-never-stays-working',
      finalStatus === 'failed' || finalStatus === 'reported',
      `status=${finalStatus}`
    )
    const taskEvents = repo
      .listTaskEvents(50)
      .filter((event) => event.taskId === dispatched.id)
    record(
      'unreported-run-is-recorded-as-failed',
      finalStatus === 'failed' && taskEvents.some((event) => event.kind === 'failed'),
      `status=${finalStatus} events=${taskEvents.map((event) => event.kind).join(',') || '(none)'}`
    )
    await manager.closeAll().catch(() => undefined)

    await writeFile(
      join(OUTPUT_DIR, 'verification.json'),
      JSON.stringify(
        {
          verdict: checks.every((check) => check.ok) ? 'pass' : 'fail',
          generatedAt: new Date().toISOString(),
          checks,
          evidence,
          isolation: { databasePath: DB_PATH, workspaceRoot: WORKSPACE_ROOT }
        },
        null,
        2
      ),
      'utf8'
    )

    const failed = checks.filter((check) => !check.ok)
    console.log(
      `\nSUMMARY total=${checks.length} passed=${checks.length - failed.length} failed=${failed.length}`
    )
    if (failed.length > 0) process.exitCode = 1
  } finally {
    await repo.close()
  }
}

void main().catch((error: unknown) => {
  console.error(error)
  process.exitCode = 1
})