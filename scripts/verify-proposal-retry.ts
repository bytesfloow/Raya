/**
 * 待确认卡片生命周期的回归验收：
 * - BUG-ORG-1：已有 pending 时新提案立即失败（稳定错误码 + 旧卡标题），不排队、不产生第二张卡；
 * - BUG-ORG-4：failed 状态的卡片允许用同一个 proposalId 重新确认（重新校验、刷新内容、回到待确认），
 *   不新建提案；用户再点一次「确认」才执行。
 *
 * 不启动 Electron、不调用真实模型、不读 AppData：
 * 使用项目内 tmp/verify-proposal-retry/runtime-tmp 下的隔离 SQLite。
 *
 * 运行：
 *   npx esbuild scripts/verify-proposal-retry.ts --bundle --platform=node --format=esm \
 *     --outfile=tmp/verify-proposal-retry/verify-proposal-retry.mjs
 *   node tmp/verify-proposal-retry/verify-proposal-retry.mjs
 */
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createOrganizationRepository } from '../src/persistence/index.ts'
import { ProposalConflictError, ProposalService } from '../src/runtime/organization/proposals.ts'
import { MAIN_CONVERSATION_ID } from '../src/shared/chat.ts'
import type { ProposalView } from '../src/shared/organization.ts'

const OUTPUT_DIR = join(process.cwd(), 'tmp', 'verify-proposal-retry')
const WORK_DIR = join(OUTPUT_DIR, 'runtime-tmp')
const DB_PATH = join(WORK_DIR, 'raya.db')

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

async function main(): Promise<void> {
  await rm(WORK_DIR, { recursive: true, force: true })
  await mkdir(WORK_DIR, { recursive: true })

  let repo = createOrganizationRepository(DB_PATH)
  await repo.open()
  let proposals = new ProposalService(repo, () => undefined, () => undefined)

  try {
    const team = repo.createOrganization({
      name: '提案生命周期验收团队',
      description: '回归：单卡与失败重试',
      newChief: { name: '验收首席', title: '总指挥', responsibilities: '协调' },
      newMembers: [{ name: '验收执行', title: '执行', responsibilities: '执行任务' }]
    })

    /* ---------------- BUG-ORG-1：单卡冲突立即失败 ---------------- */
    const firstCall = proposals.propose(
      {
        kind: 'create_bot',
        input: {
          name: '第一张卡的成员',
          responsibilities: '只用来占住待确认槽位',
          organizationId: team.id
        }
      },
      undefined,
      MAIN_CONVERSATION_ID
    )
    const first = await pendingView(proposals)
    record('first-proposal-is-pending', first.status === 'pending', `id=${first.id} title=${first.title}`)

    let conflict: unknown = null
    try {
      await proposals.propose(
        {
          kind: 'create_bot',
          input: {
            name: '第二张卡的成员',
            responsibilities: '本提案不应该出卡',
            organizationId: team.id
          }
        },
        undefined,
        MAIN_CONVERSATION_ID
      )
    } catch (error) {
      conflict = error
    }
    const conflictError = conflict instanceof Error ? conflict : null
    const conflictCode =
      conflict instanceof ProposalConflictError
        ? conflict.code
        : (conflict as { code?: string } | null)?.code
    record(
      'second-proposal-fails-immediately-with-stable-code',
      conflictCode === 'proposal_pending_conflict' &&
        Boolean(conflictError) &&
        (conflictError?.message ?? '').includes(first.title) &&
        /确认或取消/.test(conflictError?.message ?? ''),
      `code=${String(conflictCode)} message=${conflictError?.message ?? '(none)'}`
    )
    const persistedPending = repo.listProposals().filter((item) => item.status === 'pending')
    record(
      'only-one-card-exists-after-conflict',
      proposals.getPendingViews().length === 1 &&
        persistedPending.length === 1 &&
        !repo.getBot(
          repo.getSnapshotBase().organizations.flatMap((item) => item.bots).find((bot) => bot.name === '第二张卡的成员')?.id ?? ''
        ),
      `memoryPending=${proposals.getPendingViews().length} dbPending=${persistedPending.length}`
    )

    // 处理旧卡后再提案：立即可用，不存在「延迟几分钟才冒出来的幽灵卡」。
    await proposals.reject(first.id)
    await firstCall
    const retryCall = proposals.propose(
      {
        kind: 'create_bot',
        input: {
          name: '旧卡处理后的成员',
          responsibilities: '旧卡释放槽位后应立即可用',
          organizationId: team.id
        }
      },
      undefined,
      MAIN_CONVERSATION_ID
    )
    const retryView = await pendingView(proposals)
    record(
      'slot-is-reusable-right-after-old-card-resolved',
      retryView.id !== first.id && retryView.status === 'pending',
      `newId=${retryView.id}`
    )
    const retryApplied = await proposals.confirm(retryView.id)
    await retryCall
    record(
      'proposal-after-conflict-applies',
      retryApplied.status === 'applied' &&
        repo
          .getSnapshotBase()
          .organizations.find((item) => item.id === team.id)!
          .bots.some((bot) => bot.name === '旧卡处理后的成员'),
      `status=${retryApplied.status}`
    )

    /* ---------------- BUG-ORG-4：失败卡用同一 id 重试 ---------------- */
    const retryTeam = repo.createOrganization({
      name: '失败重试验收团队',
      description: '回归：失败卡原地重试',
      newChief: { name: '重试首席', title: '总指挥', responsibilities: '协调' },
      newMembers: [{ name: '重试执行', title: '执行', responsibilities: '执行任务' }]
    })
    const retryMember = retryTeam.bots.find((bot) => !bot.isChief)!
    const failingCall = proposals.propose(
      { kind: 'delete_member', input: { botId: retryMember.id } },
      undefined,
      MAIN_CONVERSATION_ID
    )
    const failingView = await pendingView(proposals)
    // 卡片已经建好之后再产生未归档任务：确认时会重新校验并安全失败。
    const lateTaskId = 'task-verify-retry-late'
    repo.createTask({
      id: lateTaskId,
      organizationId: retryTeam.id,
      parentTaskId: null,
      dispatcherKind: 'user',
      dispatcherBotId: null,
      dispatcherName: '用户',
      executorBotId: retryMember.id,
      executorName: retryMember.name,
      title: '确认前才出现的任务',
      instructions: '',
      conversationId: `task:${lateTaskId}`
    })
    const failedView = await proposals.confirm(failingView.id)
    const failureOutcome = await failingCall
    record(
      'failed-card-is-marked-retryable',
      failedView.status === 'failed' &&
        failedView.retryable === true &&
        failureOutcome.status === 'failed' &&
        /未归档任务/.test(failureOutcome.message) &&
        Boolean(repo.getBot(retryMember.id)),
      `status=${failedView.status} retryable=${failedView.retryable} message=${failureOutcome.message}`
    )

    // 重启后失败卡仍是可重试状态（载荷从 SQLite 恢复）。
    await repo.close()
    repo = createOrganizationRepository(DB_PATH)
    await repo.open()
    proposals = new ProposalService(repo, () => undefined, () => undefined)
    const restoredFailed = proposals
      .getRecentViews()
      .find((view) => view.id === failedView.id)
    record(
      'failed-card-is-retryable-after-restart',
      restoredFailed?.status === 'failed' && restoredFailed?.retryable === true,
      `restoredRetryable=${String(restoredFailed?.retryable)} status=${restoredFailed?.status ?? 'none'}`
    )

    // 处理掉阻塞原因（归档任务）后重试：先回到待确认并刷新卡片内容，
    // 用户看过最新影响面后再点一次「确认」才真正执行。
    repo.updateTask(lateTaskId, { status: 'archived' })
    const revived = await proposals.confirm(failedView.id)
    record(
      'retry-revives-to-pending-without-applying',
      revived.status === 'pending' &&
        revived.id === failedView.id &&
        repo.getBot(retryMember.id) !== null,
      `status=${revived.status} id=${revived.id} botExists=${Boolean(repo.getBot(retryMember.id))}`
    )
    const retried = await proposals.confirm(failedView.id)
    record(
      'retry-same-proposal-applies',
      retried.status === 'applied' &&
        retried.id === failedView.id &&
        repo.getBot(retryMember.id) === null,
      `status=${retried.status} id=${retried.id} botExists=${Boolean(repo.getBot(retryMember.id))}`
    )
    const deleteRows = repo.listProposals().filter((row) => row.kind === 'delete_member')
    record(
      'retry-does-not-create-a-new-proposal',
      deleteRows.length === 1 && deleteRows[0]?.id === failedView.id,
      `rows=${deleteRows.map((row) => `${row.id}:${row.status}`).join(',')}`
    )

    await writeFile(
      join(OUTPUT_DIR, 'verification.json'),
      JSON.stringify(
        {
          verdict: checks.every((check) => check.ok) ? 'pass' : 'fail',
          generatedAt: new Date().toISOString(),
          checks,
          evidence,
          isolation: { databasePath: DB_PATH }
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