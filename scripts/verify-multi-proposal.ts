/**
 * 「按会话各自一张待确认卡」的回归验收。
 *
 * 产品语义（用户明确要求）：
 *   - 每条会话最多 1 张 pending 提案，不同会话可以同时各有一张；
 *   - 卡片只渲染在它所属的会话窗口里，确认 / 取消只影响本卡；
 *   - 侧栏没有任何审批入口 / 计数红点，也没有「去处理」跳转；
 *   - 同一会话再提案立即被拒，文案点名「本会话」与旧卡标题；
 *   - 委派任务里的提案仍归属用户来源会话（不回退到 c79f059 之前的行为）；
 *   - 重启后所有 pending 都还在、都还能确认，不静默丢弃。
 *
 * 不启动 Electron、不调用真实模型、不读 AppData；隔离 SQLite。
 *
 * 运行：
 *   node_modules/.bin/esbuild scripts/verify-multi-proposal.ts --bundle --platform=node \
 *     --format=esm --outfile=tmp/verify-multi-proposal/run.mjs
 *   node tmp/verify-multi-proposal/run.mjs
 */
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createOrganizationRepository } from '../src/persistence/index.ts'
import {
  ProposalConflictError,
  ProposalService
} from '../src/runtime/organization/proposals.ts'
import { MAIN_BOT_ID, ORG_ADMIN_BOT_ID, SYSTEM_ORG_ID } from '../src/persistence/db.ts'
import {
  MAIN_CONVERSATION_ID,
  chiefConversationId,
  taskConversationId
} from '../src/shared/chat.ts'
import { APP_DEV_CONVERSATION_ID } from '../src/shared/apps.ts'
import type { ProposalView } from '../src/shared/organization.ts'
import { proposalsForConversation } from '../src/renderer/src/lib/timeline-order.ts'
import {
  scanSidebarForApprovalEntries,
  sidebarKeepsCardsInTheirConversation
} from './lib/sidebar-approvals.ts'

const OUTPUT_DIR = join(process.cwd(), 'tmp', 'verify-multi-proposal')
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

async function pendingIn(
  proposals: ProposalService,
  conversationId: string
): Promise<ProposalView | null> {
  const deadline = Date.now() + 2000
  while (Date.now() < deadline) {
    const view = proposals
      .getPendingViews()
      .find((item) => item.conversationId === conversationId)
    if (view) return view
    await sleep(10)
  }
  return null
}

function conflictOf(error: unknown): ProposalConflictError | null {
  return error instanceof ProposalConflictError ? error : null
}

function createService(repo: ReturnType<typeof createOrganizationRepository>): ProposalService {
  return new ProposalService(repo, () => undefined, () => undefined)
}

function teamMember(
  repo: ReturnType<typeof createOrganizationRepository>,
  organizationId: string,
  name: string
): boolean {
  return Boolean(
    repo
      .getOrganization(organizationId)
      ?.bots.some((bot) => bot.name === name)
  )
}

async function main(): Promise<void> {
  await rm(WORK_DIR, { recursive: true, force: true })
  await mkdir(WORK_DIR, { recursive: true })

  let repo = createOrganizationRepository(DB_PATH)
  await repo.open()
  let proposals = createService(repo)

  try {
    const team = repo.createOrganization({
      name: '多卡验收团队',
      description: '按会话各自一张待确认卡',
      newChief: { name: '多卡首席', title: '总指挥', responsibilities: '协调' },
      newMembers: [{ name: '多卡执行', title: '执行', responsibilities: '执行任务' }]
    })
    const member = team.bots.find((bot) => !bot.isChief)!
    const chief = team.bots.find((bot) => bot.isChief)!

    /* ---------------- 1. 不同会话各出一张卡，可并存 ---------------- */
    const mainCall = proposals.propose(
      {
        kind: 'create_organization',
        input: {
          name: '多卡小队',
          description: 'Main 会话的建团队卡',
          newChief: { name: '多卡小队长', title: '总指挥', responsibilities: '协调' },
          newMembers: []
        }
      },
      undefined,
      MAIN_CONVERSATION_ID
    )
    const mainCard = await pendingIn(proposals, MAIN_CONVERSATION_ID)
    const appDevCall = proposals.propose(
      {
        kind: 'create_bot',
        input: {
          name: '应用开发会话的成员',
          responsibilities: '应用开发窗口自己的卡',
          organizationId: team.id
        }
      },
      undefined,
      APP_DEV_CONVERSATION_ID
    )
    const appDevCard = await pendingIn(proposals, APP_DEV_CONVERSATION_ID)
    const pendingAfterTwo = proposals.getPendingViews()
    record(
      'two-conversations-can-hold-one-card-each',
      mainCard !== null &&
        appDevCard !== null &&
        mainCard.id !== appDevCard.id &&
        pendingAfterTwo.length === 2 &&
        pendingAfterTwo.every((view) => view.status === 'pending'),
      `main=${mainCard?.id ?? 'none'} appDev=${appDevCard?.id ?? 'none'} pending=${pendingAfterTwo.length}`
    )
    record(
      'cards-are-bound-to-their-own-conversation',
      pendingAfterTwo.filter((view) => view.conversationId === MAIN_CONVERSATION_ID).length === 1 &&
        pendingAfterTwo.filter((view) => view.conversationId === APP_DEV_CONVERSATION_ID).length ===
          1,
      pendingAfterTwo.map((view) => `${view.conversationId}:${view.kind}`).join(', ')
    )
    // 与渲染层同一条过滤：切到哪条会话，就只看到哪条会话的卡（侧栏不参与）。
    const mainWindow = proposalsForConversation(pendingAfterTwo, MAIN_CONVERSATION_ID)
    const appDevWindow = proposalsForConversation(pendingAfterTwo, APP_DEV_CONVERSATION_ID)
    const chiefWindowBefore = proposalsForConversation(pendingAfterTwo, chiefConversationId(team.id))
    record(
      'switching-conversation-shows-only-its-own-card',
      mainWindow.length === 1 &&
        mainWindow[0].id === mainCard!.id &&
        appDevWindow.length === 1 &&
        appDevWindow[0].id === appDevCard!.id &&
        chiefWindowBefore.length === 0,
      `main=${mainWindow.length} appDev=${appDevWindow.length} chief=${chiefWindowBefore.length}`
    )
    const sidebarScan = await scanSidebarForApprovalEntries()
    record(
      'sidebar-has-no-approval-entry-and-no-count',
      sidebarScan.ok,
      sidebarScan.ok
        ? `scanned=${sidebarScan.scanned.join(',')} 无待确认索引 / 去处理 / 计数红点`
        : `found=${sidebarScan.found.join(',')}`
    )
    const cardsInConversation = await sidebarKeepsCardsInTheirConversation()
    record(
      'cards-are-visible-only-inside-their-conversation',
      cardsInConversation.ok,
      cardsInConversation.detail
    )

    /* ---------------- 2. 同一会话再提案：立即被拒，点名本会话与旧卡标题 ---------------- */
    let sameConversationConflict: unknown = null
    try {
      await proposals.propose(
        {
          kind: 'create_bot',
          input: { name: '同会话第二张卡', responsibilities: '不应出卡', organizationId: team.id }
        },
        undefined,
        MAIN_CONVERSATION_ID
      )
    } catch (error) {
      sameConversationConflict = error
    }
    const conflict = conflictOf(sameConversationConflict)
    const conflictMessage = conflict?.message ?? ''
    record(
      'same-conversation-second-proposal-is-rejected',
      conflict !== null &&
        conflict.code === 'proposal_pending_conflict' &&
        conflictMessage.includes(mainCard!.title) &&
        conflictMessage.includes('本会话已有待确认变更') &&
        /请先确认或取消它/.test(conflictMessage) &&
        /回到发起这次变更的会话|回到与 .* 的对话|回到「应用开发」对话/.test(conflictMessage) &&
        !/侧栏|去处理|确认面板/.test(conflictMessage) &&
        !/系统同一时间只保留一张|全局/.test(conflictMessage),
      `code=${conflict?.code ?? 'none'} message=${conflictMessage || '(none)'}`
    )
    record(
      'rejection-points-at-the-conflicting-conversation',
      conflict?.pending?.id === mainCard!.id &&
        conflict?.pending?.conversationId === MAIN_CONVERSATION_ID,
      `pendingId=${conflict?.pending?.id ?? 'none'} conversation=${
        conflict?.pending?.conversationId ?? 'none'
      }`
    )
    record(
      'rejection-does-not-touch-the-other-conversation-card',
      proposals.getPendingViews().length === 2 &&
        repo.getProposal(appDevCard!.id)?.status === 'pending',
      `memoryPending=${proposals.getPendingViews().length} dbAppDev=${
        repo.getProposal(appDevCard!.id)?.status ?? 'missing'
      }`
    )

    /* ---------------- 3. 确认 A 卡：B 卡仍 pending、仍可操作 ---------------- */
    const appliedMain = await proposals.confirm(mainCard!.id)
    const mainOutcome = await mainCall
    const appDevStillPending = proposals
      .getPendingViews()
      .find((view) => view.id === appDevCard!.id)
    record(
      'confirming-a-card-applies-only-that-card',
      appliedMain.status === 'applied' &&
        mainOutcome.status === 'applied' &&
        repo.listOrganizations().some((org) => org.name === '多卡小队'),
      `status=${appliedMain.status} outcome=${mainOutcome.status}`
    )
    record(
      'other-card-stays-pending-and-operable',
      appDevStillPending?.status === 'pending' &&
        repo.getProposal(appDevCard!.id)?.status === 'pending' &&
        proposals.getPendingViews().length === 1,
      `pending=${appDevStillPending?.status ?? 'none'} total=${proposals.getPendingViews().length}`
    )

    /* ---------------- 4. B 卡确认后各自 applied ---------------- */
    const appliedAppDev = await proposals.confirm(appDevCard!.id)
    const appDevOutcome = await appDevCall
    record(
      'both-cards-apply-independently',
      appliedAppDev.status === 'applied' &&
        appDevOutcome.status === 'applied' &&
        teamMember(repo, team.id, '应用开发会话的成员') &&
        proposals.getPendingViews().length === 0,
      `status=${appliedAppDev.status} botCreated=${teamMember(repo, team.id, '应用开发会话的成员')}`
    )

    /* ---------------- 5. 委派任务里的卡仍归属用户来源会话，并共享那条会话的槽位 ---------------- */
    const delegatedTask = repo.createTask({
      organizationId: SYSTEM_ORG_ID,
      parentTaskId: null,
      dispatcherKind: 'bot',
      dispatcherBotId: MAIN_BOT_ID,
      dispatcherName: '系统管家',
      executorBotId: ORG_ADMIN_BOT_ID,
      executorName: '组织管理员',
      title: '多卡验收：Main 派发的任务',
      instructions: '直接提案',
      conversationId: taskConversationId('task-multi-proposal-main')
    })
    const delegatedCall = proposals.propose(
      {
        kind: 'create_bot',
        input: { name: '委派任务提案成员', responsibilities: '验证归属', organizationId: team.id }
      },
      undefined,
      delegatedTask.conversationId
    )
    const delegatedCard = await pendingIn(proposals, MAIN_CONVERSATION_ID)
    record(
      'delegated-card-is-presented-in-the-user-conversation',
      delegatedCard !== null &&
        repo.getProposal(delegatedCard.id)?.conversationId === delegatedTask.conversationId,
      `presented=${delegatedCard?.conversationId ?? 'none'} stored=${
        repo.getProposal(delegatedCard?.id ?? '')?.conversationId ?? 'none'
      }`
    )
    // 展示在 Main 的委托卡与 Main 自己的卡共用一个窗口槽位：Main 再提案应被拒。
    let mainWhileDelegated: unknown = null
    try {
      await proposals.propose(
        {
          kind: 'create_bot',
          input: { name: 'Main 抢槽位成员', responsibilities: '不应出卡', organizationId: team.id }
        },
        undefined,
        MAIN_CONVERSATION_ID
      )
    } catch (error) {
      mainWhileDelegated = error
    }
    record(
      'presented-card-occupies-its-window-only',
      conflictOf(mainWhileDelegated)?.pending?.conversationId === MAIN_CONVERSATION_ID &&
        proposals.getPendingViews().length === 1,
      `code=${
        conflictOf(mainWhileDelegated)?.code ?? 'none'
      } pending=${proposals.getPendingViews().length}`
    )
    // 别的会话不受影响：Chief 会话仍能出卡。
    const chiefConversation = chiefConversationId(team.id)
    const chiefCall = proposals.propose(
      {
        kind: 'create_bot',
        input: { name: 'Chief 会话成员', responsibilities: '另一个窗口的卡', organizationId: team.id }
      },
      undefined,
      chiefConversation
    )
    const chiefCard = await pendingIn(proposals, chiefConversation)
    record(
      'a-third-conversation-still-gets-its-own-card',
      chiefCard !== null && proposals.getPendingViews().length === 2,
      `chief=${chiefCard?.id ?? 'none'} pending=${proposals.getPendingViews().length}`
    )
    await proposals.reject(chiefCard!.id)
    await chiefCall
    await proposals.reject(delegatedCard!.id)
    await delegatedCall

    /* ---------------- 6. 取消生成只释放本会话的卡 ---------------- */
    const cancelMainCall = proposals.propose(
      {
        kind: 'create_bot',
        input: { name: '被取消的 Main 卡', responsibilities: '验证会话级取消', organizationId: team.id }
      },
      undefined,
      MAIN_CONVERSATION_ID
    )
    const cancelMainCard = await pendingIn(proposals, MAIN_CONVERSATION_ID)
    const cancelAppDevCall = proposals.propose(
      {
        kind: 'create_bot',
        input: { name: '不应被取消的卡', responsibilities: '别的会话继续待确认', organizationId: team.id }
      },
      undefined,
      APP_DEV_CONVERSATION_ID
    )
    const cancelAppDevCard = await pendingIn(proposals, APP_DEV_CONVERSATION_ID)
    proposals.cancelForConversation(MAIN_CONVERSATION_ID, '用户取消了 Main bot 的生成，变更未生效。')
    const cancelOutcome = await cancelMainCall
    const appDevSurvived = proposals
      .getPendingViews()
      .find((view) => view.id === cancelAppDevCard!.id)
    record(
      'cancelling-generation-only-releases-that-conversation',
      cancelOutcome.status === 'cancelled' &&
        repo.getProposal(cancelMainCard!.id)?.status === 'cancelled' &&
        appDevSurvived?.status === 'pending',
      `cancelled=${cancelOutcome.status} other=${
        repo.getProposal(cancelAppDevCard!.id)?.status ?? 'missing'
      }`
    )
    await proposals.reject(cancelAppDevCard!.id)
    await cancelAppDevCall

    /* ---------------- 7. 失败卡重试不受别的会话占槽影响 ---------------- */
    const failingCall = proposals.propose(
      { kind: 'delete_member', input: { botId: member.id } },
      undefined,
      MAIN_CONVERSATION_ID
    )
    const failingCard = await pendingIn(proposals, MAIN_CONVERSATION_ID)
    const blockingTaskId = 'task-multi-proposal-blocker'
    repo.createTask({
      id: blockingTaskId,
      organizationId: team.id,
      parentTaskId: null,
      dispatcherKind: 'user',
      dispatcherBotId: null,
      dispatcherName: '用户',
      executorBotId: member.id,
      executorName: member.name,
      title: '确认前才出现的任务',
      instructions: '',
      conversationId: `task:${blockingTaskId}`
    })
    const failedCard = await proposals.confirm(failingCard!.id)
    const failedOutcome = await failingCall
    const otherConversationCall = proposals.propose(
      {
        kind: 'create_bot',
        input: { name: '重试期间的别的会话卡', responsibilities: '不应影响重试', organizationId: team.id }
      },
      undefined,
      APP_DEV_CONVERSATION_ID
    )
    const otherConversationCard = await pendingIn(proposals, APP_DEV_CONVERSATION_ID)
    repo.updateTask(blockingTaskId, { status: 'archived' })
    let retryError: unknown = null
    let retried: ProposalView | null = null
    try {
      retried = await proposals.confirm(failedCard.id)
    } catch (error) {
      retryError = error
    }
    record(
      'failed-card-retry-ignores-other-conversation-cards',
      failedCard.status === 'failed' &&
        failedOutcome.status === 'failed' &&
        retryError === null &&
        retried?.status === 'applied' &&
        repo.getBot(member.id) === null,
      `failed=${failedCard.status} retry=${retried?.status ?? 'none'} err=${
        (retryError as Error | null)?.message ?? 'none'
      }`
    )
    await proposals.reject(otherConversationCard!.id)
    await otherConversationCall

    /* ---------------- 8. 重启后两张 pending 都还在、都能确认 ---------------- */
    const restartMainCall = proposals.propose(
      {
        kind: 'create_bot',
        input: { name: '重启后 Main 的卡', responsibilities: '重启后仍可确认', organizationId: team.id }
      },
      undefined,
      MAIN_CONVERSATION_ID
    )
    const restartMainCard = await pendingIn(proposals, MAIN_CONVERSATION_ID)
    const restartAppDevCall = proposals.propose(
      {
        kind: 'create_bot',
        input: { name: '重启后应用开发的卡', responsibilities: '重启后仍可确认', organizationId: team.id }
      },
      undefined,
      APP_DEV_CONVERSATION_ID
    )
    const restartAppDevCard = await pendingIn(proposals, APP_DEV_CONVERSATION_ID)

    await repo.close()
    repo = createOrganizationRepository(DB_PATH)
    await repo.open()
    proposals = createService(repo)

    const restored = proposals.getPendingViews()
    record(
      'restart-restores-every-pending',
      restored.length === 2 &&
        restored.every((view) => view.status === 'pending') &&
        restored.some((view) => view.conversationId === MAIN_CONVERSATION_ID) &&
        restored.some((view) => view.conversationId === APP_DEV_CONVERSATION_ID),
      `pending=${restored.length} ids=${restored.map((view) => view.id).join(',')}`
    )
    const restoredMain = restored.find((view) => view.id === restartMainCard!.id)
    const restoredAppDev = restored.find((view) => view.id === restartAppDevCard!.id)
    record(
      'restored-pending-keeps-its-conversation',
      restoredMain?.conversationId === MAIN_CONVERSATION_ID &&
        restoredAppDev?.conversationId === APP_DEV_CONVERSATION_ID,
      `main=${restoredMain?.conversationId ?? 'none'} appDev=${restoredAppDev?.conversationId ?? 'none'}`
    )
    // 重启后卡片仍然只在各自窗口可见（侧栏依旧没有入口）。
    const restoredMainWindow = proposalsForConversation(restored, MAIN_CONVERSATION_ID)
    const restoredAppDevWindow = proposalsForConversation(restored, APP_DEV_CONVERSATION_ID)
    record(
      'restart-keeps-each-card-in-its-own-window',
      restoredMainWindow.length === 1 &&
        restoredAppDevWindow.length === 1 &&
        restoredMainWindow[0].id === restartMainCard!.id &&
        restoredAppDevWindow[0].id === restartAppDevCard!.id,
      `mainWindow=${restoredMainWindow.length} appDevWindow=${restoredAppDevWindow.length}`
    )
    const restoredAppliedMain = restoredMain ? await proposals.confirm(restoredMain.id) : null
    const restoredAppliedAppDev = restoredAppDev ? await proposals.confirm(restoredAppDev.id) : null
    await Promise.all([
      Promise.race([restartMainCall, sleep(200)]),
      Promise.race([restartAppDevCall, sleep(200)])
    ])
    record(
      'both-restored-cards-are-still-confirmable',
      restoredAppliedMain?.status === 'applied' &&
        restoredAppliedAppDev?.status === 'applied' &&
        teamMember(repo, team.id, '重启后 Main 的卡') &&
        teamMember(repo, team.id, '重启后应用开发的卡') &&
        proposals.getPendingViews().length === 0,
      `main=${restoredAppliedMain?.status ?? 'none'} appDev=${
        restoredAppliedAppDev?.status ?? 'none'
      } pending=${proposals.getPendingViews().length}`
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
  } finally {
    await repo.close().catch(() => undefined)
  }

  const failed = checks.filter((check) => !check.ok)
  console.log(
    `\nSUMMARY total=${checks.length} passed=${checks.length - failed.length} failed=${failed.length}`
  )
  if (failed.length > 0) process.exitCode = 1
}

void main().catch((error: unknown) => {
  console.error('[verify-multi-proposal] crashed', error)
  process.exitCode = 1
})