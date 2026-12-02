/**
 * NEW-A 回归：委派任务里发起的提案必须有一个用户可达的确认 / 取消入口。
 *
 * 复现的现场链路（tmp/fixes/regression-org.md NEW-A）：
 *   1. Main 把「建团队」派给组织管理员（系统团队里的 org_admin）；
 *   2. 执行者在 task:<taskId> 会话里 propose，提案 conversation_id 落在任务会话；
 *   3. 界面只在「发起它的会话」里渲染卡片，而 bot 派发的任务会话没有任何入口
 *      → [data-proposal-card]=0、侧栏无入口，所有团队变更被一张看不见的卡锁死；
 *   4. 重启时关闭会话 abort 了等待确认的工具调用，卡片被写成 cancelled 并静默消失。
 *
 * 修复后的期望：
 *   - bot 派发的任务里的提案，展示会话回到派发者的用户会话（Main / 应用开发 / 团队 Chief）；
 *   - 冲突提示里的入口也随之指向那个可达会话，不再指一条不存在的入口；
 *   - 用户自己开的直达会话里的提案仍在那个任务会话展示（侧栏本来就能进）；
 *   - 应用退出路径上的 abort 不改库里的 pending：重启后卡片仍在，仍能确认 / 取消。
 *
 * 不启动 Electron、不调用真实模型、不读 AppData；隔离 SQLite。
 *
 * 运行：
 *   node_modules/.bin/esbuild scripts/verify-proposal-visibility.ts --bundle --platform=node \
 *     --format=esm --outfile=tmp/verify-proposal-visibility/run.mjs
 *   node tmp/verify-proposal-visibility/run.mjs
 */
import { mkdir, rm } from 'node:fs/promises'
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

const OUTPUT_DIR = join(process.cwd(), 'tmp', 'verify-proposal-visibility')
const WORK_DIR = join(OUTPUT_DIR, 'runtime-tmp')
const DB_PATH = join(WORK_DIR, 'raya.db')

interface Check {
  name: string
  ok: boolean
  detail: string
}

const checks: Check[] = []
function record(name: string, ok: boolean, detail: string): void {
  checks.push({ name, ok, detail })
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

function createService(repo: ReturnType<typeof createOrganizationRepository>): ProposalService {
  return new ProposalService(repo, () => undefined, () => undefined)
}
async function main(): Promise<void> {
  await rm(WORK_DIR, { recursive: true, force: true })
  await mkdir(WORK_DIR, { recursive: true })

  let repo = createOrganizationRepository(DB_PATH)
  await repo.open()
  let proposals = createService(repo)

  try {
    const team = repo.createOrganization({
      name: '可达性验收团队',
      description: 'NEW-A：委派任务里的提案必须可达',
      newChief: { name: '可达首席', title: '总指挥', responsibilities: '协调' },
      newMembers: [{ name: '可达执行', title: '执行', responsibilities: '执行任务' }]
    })
    const member = team.bots.find((bot) => !bot.isChief)!
    const chief = team.bots.find((bot) => bot.isChief)!

    /* ------------------ 1. Main 派给组织管理员的任务 ------------------ */
    // 现场：Main bot 把任务派给系统团队的 org_admin，执行者在任务会话里提案。
    const mainTask = repo.createTask({
      organizationId: SYSTEM_ORG_ID,
      parentTaskId: null,
      dispatcherKind: 'bot',
      dispatcherBotId: MAIN_BOT_ID,
      dispatcherName: '系统管家',
      executorBotId: ORG_ADMIN_BOT_ID,
      executorName: '组织管理员',
      title: '新建团队「可达小队」',
      instructions: '直接提案',
      conversationId: taskConversationId('task-visibility-main')
    })
    const mainTaskConversation = mainTask.conversationId

    const mainCall = proposals.propose(
      {
        kind: 'create_organization',
        input: {
          name: '可达小队',
          description: '由委派任务里的组织管理员提案',
          newChief: { name: '小队长', title: '总指挥', responsibilities: '协调' },
          newMembers: []
        }
      },
      undefined,
      mainTaskConversation
    )
    const mainPending = await pendingView(proposals)
    record(
      'delegated-task-proposal-is-presented-in-main',
      mainPending.conversationId === MAIN_CONVERSATION_ID,
      `stored=${mainPending.conversationId} presented=${mainPending.conversationId}`
    )

    // 库里仍保存原始任务会话：重启后仍能按任务做幂等重建。
    const storedRow = repo.getProposal(mainPending.id)
    record(
      'stored-conversation-keeps-origin-task',
      storedRow?.conversationId === mainTaskConversation,
      `db=${storedRow?.conversationId ?? 'missing'}`
    )

    /* ------------------ 2. 冲突提示指向可达入口 ------------------ */
    let conflict: unknown = null
    try {
      await proposals.propose(
        {
          kind: 'create_bot',
          input: { name: '被拦下的成员', responsibilities: '槽位被占时被拒', organizationId: team.id }
        },
        undefined,
        MAIN_CONVERSATION_ID
      )
    } catch (error) {
      conflict = error
    }
    const conflictError = conflict as ProposalConflictError | null
    record(
      'conflict-hint-points-at-main',
      conflictError?.pending?.conversationId === MAIN_CONVERSATION_ID &&
        conflictError.message.includes('Main bot'),
      `pendingConversation=${conflictError?.pending?.conversationId ?? 'none'} hint=${
        conflictError?.message.split('入口：')[1] ?? 'none'
      }`
    )

    /* ------------------ 3. 在 Main 确认后生效，槽位立即释放 ------------------ */
    const confirmed = await proposals.confirm(mainPending.id)
    await mainCall
    const afterConfirm = repo.listOrganizations().some((org) => org.name === '可达小队')
    record(
      'confirm-from-main-applies-the-change',
      confirmed.status === 'applied' && afterConfirm,
      `status=${confirmed.status} teamCreated=${afterConfirm} pending=${proposals.getPendingViews().length}`
    )
    record(
      'slot-is-free-right-after-confirm',
      proposals.getPendingViews().length === 0,
      `pending=${proposals.getPendingViews().length}`
    )

    /* ------------------ 4. 取消同样生效，且不写库 ------------------ */
    const rejectTask = repo.createTask({
      organizationId: SYSTEM_ORG_ID,
      parentTaskId: null,
      dispatcherKind: 'bot',
      dispatcherBotId: MAIN_BOT_ID,
      dispatcherName: '系统管家',
      executorBotId: ORG_ADMIN_BOT_ID,
      executorName: '组织管理员',
      title: '删除团队',
      instructions: '提案删除',
      conversationId: taskConversationId('task-visibility-reject')
    })
    const rejectCall = proposals.propose(
      {
        kind: 'delete_organization',
        input: { organizationId: team.id }
      },
      undefined,
      rejectTask.conversationId
    )
    const rejectPending = await pendingView(proposals)
    record(
      'delegated-task-reject-card-is-reachable',
      rejectPending.conversationId === MAIN_CONVERSATION_ID,
      `presented=${rejectPending.conversationId}`
    )
    const rejected = await proposals.reject(rejectPending.id)
    await rejectCall
    record(
      'reject-from-main-keeps-team-and-frees-slot',
      rejected.status === 'rejected' &&
        repo.listOrganizations().some((org) => org.id === team.id) &&
        proposals.getPendingViews().length === 0,
      `status=${rejected.status} pending=${proposals.getPendingViews().length}`
    )

    /* ------------------ 5. 团队 Chief 派发的任务回到 Chief 会话 ------------------ */
    const chiefTask = repo.createTask({
      organizationId: team.id,
      parentTaskId: null,
      dispatcherKind: 'bot',
      dispatcherBotId: chief.id,
      dispatcherName: chief.name,
      executorBotId: member.id,
      executorName: member.name,
      title: 'Chief 派发',
      instructions: '提案给成员',
      conversationId: taskConversationId('task-visibility-chief')
    })
    const chiefCall = proposals.propose(
      {
        kind: 'create_bot',
        input: { name: 'Chief 提案成员', responsibilities: '验证归属', organizationId: team.id }
      },
      undefined,
      chiefTask.conversationId
    )
    const chiefPending = await pendingView(proposals)
    record(
      'chief-dispatched-proposal-is-presented-in-chief',
      chiefPending.conversationId === chiefConversationId(team.id),
      `presented=${chiefPending.conversationId} expected=${chiefConversationId(team.id)}`
    )
    await proposals.reject(chiefPending.id)
    await chiefCall

    /* ------------------ 6. 用户直达会话：卡片仍在该会话 ------------------ */
    const directTask = repo.createTask({
      organizationId: team.id,
      parentTaskId: null,
      dispatcherKind: 'user',
      dispatcherBotId: null,
      dispatcherName: '用户',
      executorBotId: member.id,
      executorName: member.name,
      title: `与${member.name}的对话`,
      instructions: '',
      conversationId: taskConversationId('task-visibility-direct')
    })
    const directCall = proposals.propose(
      {
        kind: 'create_bot',
        input: { name: '直达会话提案成员', responsibilities: '验证归属', organizationId: team.id }
      },
      undefined,
      directTask.conversationId
    )
    const directPending = await pendingView(proposals)
    record(
      'direct-conversation-proposal-stays-inline',
      directPending.conversationId === directTask.conversationId,
      `presented=${directPending.conversationId}`
    )
    await proposals.reject(directPending.id)
    await directCall

    /* ------------------ 7. 非建团队类变更同样回到 Main ------------------ */
    const renameTask = repo.createTask({
      organizationId: SYSTEM_ORG_ID,
      parentTaskId: null,
      dispatcherKind: 'bot',
      dispatcherBotId: MAIN_BOT_ID,
      dispatcherName: '系统管家',
      executorBotId: ORG_ADMIN_BOT_ID,
      executorName: '组织管理员',
      title: '改成员资料',
      instructions: '提案改资料',
      conversationId: taskConversationId('task-visibility-rename')
    })
    const renameCall = proposals.propose(
      {
        kind: 'update_bot',
        input: { botId: member.id, responsibilities: 'NEW-A：改资料也要可达' }
      },
      undefined,
      renameTask.conversationId
    )
    const renamePending = await pendingView(proposals)
    record(
      'other-proposal-kinds-are-presented-in-main-too',
      renamePending.conversationId === MAIN_CONVERSATION_ID,
      `kind=${renamePending.kind} presented=${renamePending.conversationId}`
    )
    await proposals.reject(renamePending.id)
    await renameCall

    /* ------------------ 8. 两条会话各一张卡：各自窗口可见，侧栏无入口 ------------------ */
    const mainWindowCall = proposals.propose(
      {
        kind: 'create_bot',
        input: { name: 'Main 窗口的卡', responsibilities: '验证会话内可见', organizationId: team.id }
      },
      undefined,
      MAIN_CONVERSATION_ID
    )
    const mainWindowCard = await pendingIn(proposals, MAIN_CONVERSATION_ID)
    const appWindowCall = proposals.propose(
      {
        kind: 'create_bot',
        input: { name: '应用开发窗口的卡', responsibilities: '验证会话内可见', organizationId: team.id }
      },
      undefined,
      APP_DEV_CONVERSATION_ID
    )
    const appWindowCard = await pendingIn(proposals, APP_DEV_CONVERSATION_ID)
    const twoCards = proposals.getPendingViews()
    // 与渲染层同一条过滤：窗口切到哪条会话，就只看到哪条会话的卡。
    const mainWindow = proposalsForConversation(twoCards, MAIN_CONVERSATION_ID)
    const appWindow = proposalsForConversation(twoCards, APP_DEV_CONVERSATION_ID)
    const otherWindow = proposalsForConversation(twoCards, chiefConversationId(team.id))
    record(
      'two-conversations-hold-one-card-each',
      mainWindowCard !== null && appWindowCard !== null && twoCards.length === 2,
      `main=${mainWindowCard?.id ?? 'none'} appDev=${appWindowCard?.id ?? 'none'} pending=${twoCards.length}`
    )
    record(
      'switching-conversation-shows-only-its-own-card',
      mainWindow.length === 1 &&
        mainWindow[0].conversationId === MAIN_CONVERSATION_ID &&
        appWindow.length === 1 &&
        appWindow[0].conversationId === APP_DEV_CONVERSATION_ID &&
        otherWindow.length === 0,
      `main=${mainWindow.length} appDev=${appWindow.length} chief=${otherWindow.length}`
    )

    const sidebarScan = await scanSidebarForApprovalEntries()
    record(
      'sidebar-has-no-approval-entry',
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
    await proposals.reject(mainWindowCard!.id)
    await mainWindowCall
    const appAfterMainRejected = proposals
      .getPendingViews()
      .find((view) => view.id === appWindowCard!.id)
    record(
      'confirming-or-cancelling-one-card-leaves-the-other-alone',
      appAfterMainRejected?.status === 'pending' &&
        proposalsForConversation(proposals.getPendingViews(), APP_DEV_CONVERSATION_ID).length === 1,
      `appDev=${
        appAfterMainRejected?.status ?? 'missing'
      } pending=${proposals.getPendingViews().length}`
    )
    await proposals.reject(appWindowCard!.id)
    await appWindowCall

    /* ------------------ 9. 退出路径的 abort 不丢 pending ------------------ */
    const shutdownTask = repo.createTask({
      organizationId: SYSTEM_ORG_ID,
      parentTaskId: null,
      dispatcherKind: 'bot',
      dispatcherBotId: MAIN_BOT_ID,
      dispatcherName: '系统管家',
      executorBotId: ORG_ADMIN_BOT_ID,
      executorName: '组织管理员',
      title: '重启前提案',
      instructions: '提案后应用退出',
      conversationId: taskConversationId('task-visibility-shutdown')
    })
    const controller = new AbortController()
    const shutdownCall = proposals.propose(
      {
        kind: 'create_bot',
        input: { name: '重启后仍可确认', responsibilities: '验证重启恢复', organizationId: team.id }
      },
      controller.signal,
      shutdownTask.conversationId
    )
    const shutdownPending = await pendingView(proposals)
    // 等价于 runtime-close：先标记退出，再关闭会话（SDK abort 触发 tool signal）。
    proposals.beginShutdown()
    controller.abort()
    const shutdownOutcome = await shutdownCall
    const persisted = repo.getProposal(shutdownPending.id)
    record(
      'shutdown-abort-keeps-pending-in-store',
      persisted?.status === 'pending' && shutdownOutcome.status !== 'applied',
      `dbStatus=${persisted?.status ?? 'missing'} outcome=${shutdownOutcome.status}`
    )

    /* ------------------ 10. 重启后卡片仍在、仍在 Main、仍可确认 ------------------ */
    await repo.close()
    repo = createOrganizationRepository(DB_PATH)
    await repo.open()
    proposals = createService(repo)
    const restored = proposals.getPendingViews()
    const restoredView = restored.find((view) => view.id === shutdownPending.id) ?? null
    record(
      'restart-restores-pending-in-main',
      restoredView !== null && restoredView.conversationId === MAIN_CONVERSATION_ID,
      `pending=${restored.length} presented=${restoredView?.conversationId ?? 'missing'}`
    )

    const restoredConfirm = restoredView ? await proposals.confirm(restoredView.id) : null
    const createdAfterRestart = repo.listOrganizations().some((org) => {
      return org.bots.some((bot) => bot.name === '重启后仍可确认')
    })
    record(
      'restored-card-is-still-confirmable',
      restoredConfirm?.status === 'applied' && createdAfterRestart,
      `status=${restoredConfirm?.status ?? 'none'} botCreated=${createdAfterRestart}`
    )
  } finally {
    await repo.close().catch(() => undefined)
  }

  const failed = checks.filter((check) => !check.ok)
  console.log(`\nSUMMARY total=${checks.length} passed=${checks.length - failed.length} failed=${failed.length}`)
  if (failed.length > 0) process.exitCode = 1
}

void main().catch((error: unknown) => {
  console.error('[verify-proposal-visibility] crashed', error)
  process.exitCode = 1
})