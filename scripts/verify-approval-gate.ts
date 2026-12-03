/**
 * 审批门禁：有待确认提案的会话，必须先确认 / 取消才能继续对话。
 *
 * 覆盖（按会话粒度）：
 * - 有 pending 的会话：runtime 的 chat:send 入口直接拒绝，文案可读，且不静默写入用户消息；
 * - 确认 / 取消后同一条会话立即恢复发送（同一个 manager，不重启、不刷新）；
 * - A 会话有卡只锁 A：B 会话照常收发；A 处理完 A 解锁，B 的卡不受影响；
 * - 重启后 pending 仍在 → 仍锁；卡片仍可确认，确认后解锁；
 * - 已生成中的回合允许自然结束，不被门禁强行中断；
 * - 既有只读原因（任务已归档）优先：归档会话报归档原因，不报「待确认的变更」；
 * - 渲染层静态守卫：输入区提示、发送 / 回车被拦、只读优先、卡片仍按会话渲染。
 *
 * 不启动 Electron、不调用真实模型、不读 AppData。
 *
 * 运行：
 *   npx esbuild scripts/verify-approval-gate.ts --bundle --platform=node --format=esm \
 *     --outfile=tmp/verify-approval-gate/verify-approval-gate.mjs
 *   node tmp/verify-approval-gate/verify-approval-gate.mjs
 */
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { OrganizationRepository } from '../src/persistence/index.ts'
import { createOrganizationRepository } from '../src/persistence/index.ts'
import { ProposalService, type ProposalPayload } from '../src/runtime/organization/proposals.ts'
import { createTaskStoreService, type TaskStoreService } from '../src/runtime/tasks/store.ts'
import { ConversationManager } from '../src/runtime/chat/manager.ts'
import { CustomAppService } from '../src/runtime/apps/custom.ts'
import {
  MAIN_CONVERSATION_ID,
  chiefConversationId,
  type ChatEvent,
  type ChatSessionState
} from '../src/shared/chat.ts'
import type { SessionBackend } from '../src/runtime/chat/backend.ts'
import {
  scanSidebarForApprovalEntries,
  sidebarKeepsCardsInTheirConversation
} from './lib/sidebar-approvals.ts'

const OUTPUT_DIR = join(process.cwd(), 'tmp', 'verify-approval-gate')
const WORK_DIR = join(OUTPUT_DIR, 'runtime-tmp')
const DB_PATH = join(WORK_DIR, 'raya.db')
const WORKSPACE_ROOT = join(WORK_DIR, 'workspaces')
const APPS_ROOT = join(WORK_DIR, 'apps')
const BUILTIN_APPS_ROOT = join(WORK_DIR, 'builtin-apps')
const BIN_ROOT = join(WORK_DIR, 'bin')
const GATE_TEXT = '请先确认或取消'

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

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** 只造一种最简单的变更：创建未分配 bot，确认后落库，取消则不落库。 */
function createBotPayload(name: string): ProposalPayload {
  return {
    kind: 'create_bot',
    input: { name, title: '验收成员', responsibilities: `${name} 的职责`, organizationId: null }
  }
}

interface Stage {
  repo: OrganizationRepository
  proposals: ProposalService
  tasks: TaskStoreService
  manager: ConversationManager
  states: ChatSessionState[]
  sendTexts: string[]
  close: () => Promise<void>
}

async function openStage(label: string): Promise<Stage> {
  const repo = createOrganizationRepository(DB_PATH)
  await repo.open()
  const customApps = new CustomAppService({
    userRoot: APPS_ROOT,
    builtinRoot: BUILTIN_APPS_ROOT,
    binRoot: BIN_ROOT
  })
  await customApps.ensureRoots()
  const states: ChatSessionState[] = []
  const sendTexts: string[] = []
  let manager: ConversationManager | null = null
  const proposals = new ProposalService(
    repo,
    () => undefined,
    async (payload, applied) => {
      await manager?.handleProposalApplied(payload, applied)
    },
    undefined,
    customApps
  )
  const tasks = createTaskStoreService({
    repo,
    workspaceRoot: WORKSPACE_ROOT,
    onChanged: () => undefined
  })
  const backend: SessionBackend = {
    async create() {
      return {
        id: `fixture-session-${label}`,
        modelLabel: 'fixture/model',
        sessionFile: null,
        async send(text: string) {
          sendTexts.push(text)
          // 「长回合」用来验证门禁不会强行中断已经在生成的回合。
          if (text.includes('长回合')) await sleep(400)
          return '收到。'
        },
        async cancel() {},
        async close() {}
      }
    }
  }
  const chatManager = new ConversationManager({
    repo,
    proposals,
    tasks,
    backend,
    workspaceRoot: WORKSPACE_ROOT,
    appBinDir: BIN_ROOT,
    emitChat: (event: ChatEvent) => {
      if (event.type === 'state') states.push(event.state)
    },
    customApps
  })
  manager = chatManager
  return {
    repo,
    proposals,
    tasks,
    manager: chatManager,
    states,
    sendTexts,
    async close() {
      await chatManager.closeAll().catch(() => undefined)
      await repo.close()
    }
  }
}

function latestState(stage: Stage, conversationId: string): ChatSessionState | null {
  for (let index = stage.states.length - 1; index >= 0; index -= 1) {
    const state = stage.states[index]
    if (state.conversationId === conversationId) return state
  }
  return null
}

async function waitForPhase(
  stage: Stage,
  conversationId: string,
  phases: ChatSessionState['phase'][],
  timeoutMs = 4000
): Promise<ChatSessionState> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const state = latestState(stage, conversationId)
    if (state && phases.includes(state.phase)) return state
    await sleep(20)
  }
  throw new Error(`会话 ${conversationId} 没有进入 ${phases.join('/')}：${JSON.stringify(latestState(stage, conversationId))}`)
}

/** 发送并等到这一轮收口（完成 / 失败）。 */
async function sendAndWait(stage: Stage, conversationId: string, text: string): Promise<ChatSessionState> {
  const startedAt = stage.states.length
  await stage.manager.send(conversationId, text)
  const deadline = Date.now() + 4000
  while (Date.now() < deadline) {
    for (let index = stage.states.length - 1; index >= startedAt; index -= 1) {
      const state = stage.states[index]
      if (state.conversationId !== conversationId) continue
      if (state.phase === 'streaming' || state.phase === 'starting' || state.phase === 'cancelling') {
        continue
      }
      return state
    }
    await sleep(20)
  }
  throw new Error(`会话 ${conversationId} 没有在预期时间内结束。`)
}

function pendingIn(stage: Stage, conversationId: string): { id: string; title: string } | null {
  const view = stage.proposals
    .getPendingViews()
    .find((item) => item.conversationId === conversationId)
  return view ? { id: view.id, title: view.title } : null
}

async function rejectSend(
  stage: Stage,
  conversationId: string,
  text: string
): Promise<string | null> {
  try {
    await stage.manager.send(conversationId, text)
    return null
  } catch (error) {
    return errorText(error)
  }
}

function assistantReplied(state: ChatSessionState): boolean {
  return state.messages.some(
    (message) => message.role === 'assistant' && message.text === '收到。' && message.status === 'complete'
  )
}

async function main(): Promise<void> {
  await rm(WORK_DIR, { recursive: true, force: true })
  await mkdir(WORK_DIR, { recursive: true })
  await mkdir(WORKSPACE_ROOT, { recursive: true })
  await mkdir(APPS_ROOT, { recursive: true })
  process.env.RAYA_DB_PATH = DB_PATH
  process.env.RAYA_APPS_DIR = APPS_ROOT

  const stageA = await openStage('a')
  // 空库不再种业务团队：脚本自己建一个，chief 会话（第二个会话）才有归属团队。
  const gateTeam = stageA.repo.createOrganization({
    name: '审批门禁探针团队',
    description: '回归：跨会话审批门禁',
    newChief: { name: '门禁首席', responsibilities: '统筹团队工作' },
    newMembers: [{ name: '门禁成员', responsibilities: '执行任务' }]
  })
  const secondConversation = chiefConversationId(gateTeam.id)
  try {
    /* -------- 1. 生成中的回合 + 期间出现的 pending：回合自然结束，门禁仍拦新消息 -------- */
    const longRun = stageA.manager.send(MAIN_CONVERSATION_ID, '第一句（长回合）')
    const streaming = await waitForPhase(stageA, MAIN_CONVERSATION_ID, ['streaming'])
    const mainCall = stageA.proposals.propose(createBotPayload('门禁甲'), undefined, MAIN_CONVERSATION_ID)
    const mainPending = pendingIn(stageA, MAIN_CONVERSATION_ID)
    record(
      'pending-card-belongs-to-main',
      mainPending !== null,
      `pending=${JSON.stringify(mainPending)} phase=${streaming.phase}`
    )

    const blockedDuringRun = await rejectSend(stageA, MAIN_CONVERSATION_ID, '门禁期间的消息')
    record(
      'pending-rejects-send-with-readable-reason',
      Boolean(blockedDuringRun) &&
        blockedDuringRun!.includes('待确认的变更') &&
        blockedDuringRun!.includes(GATE_TEXT),
      `error=${blockedDuringRun ?? '(none)'}`
    )
    record(
      'rejected-send-writes-nothing',
      !stageA.sendTexts.includes('门禁期间的消息') &&
        !(await stageA.manager.getState(MAIN_CONVERSATION_ID)).messages.some(
          (message) => message.text === '门禁期间的消息'
        ) &&
        !stageA.repo
          .listConversationMessages(MAIN_CONVERSATION_ID)
          .some((message) => message.text === '门禁期间的消息'),
      `backendSendCount=${stageA.sendTexts.length}`
    )

    await longRun
    const runSettled = await waitForPhase(
      stageA,
      MAIN_CONVERSATION_ID,
      ['ready', 'error', 'cancelled'],
      5000
    )
    record(
      'in-flight-turn-finishes-naturally',
      runSettled.phase === 'ready' &&
        assistantReplied(runSettled) &&
        runSettled.messages.every((message) => message.status !== 'cancelled'),
      `phase=${runSettled.phase} replay=${runSettled.messages.filter((m) => m.role === 'assistant').map((m) => m.status).join(',')}`
    )
    record(
      'pending-still-blocks-after-turn-settled',
      Boolean(await rejectSend(stageA, MAIN_CONVERSATION_ID, '回合结束后再发')) &&
        !stageA.sendTexts.includes('回合结束后再发'),
      `sendTexts=${JSON.stringify(stageA.sendTexts)}`
    )

    /* -------- 2. 确认后同一条会话立即恢复 -------- */
    const applied = await stageA.proposals.confirm(mainPending!.id)
    await mainCall
    const afterConfirm = await sendAndWait(stageA, MAIN_CONVERSATION_ID, '确认后立即发送')
    record(
      'confirm-applies-then-unlocks-immediately',
      applied.status === 'applied' &&
        afterConfirm.phase === 'ready' &&
        assistantReplied(afterConfirm) &&
        pendingIn(stageA, MAIN_CONVERSATION_ID) === null,
      `proposalStatus=${applied.status} phase=${afterConfirm.phase}`
    )

    /* -------- 3. 只锁有卡的那条会话：应用开发有卡时 Main 照常 -------- */
    const appCall = stageA.proposals.propose(
      createBotPayload('门禁乙'),
      undefined,
      secondConversation
    )
    const appPending = pendingIn(stageA, secondConversation)
    const appBlocked = await rejectSend(stageA, secondConversation, '应用开发门禁消息')
    record(
      'pending-locks-its-own-conversation',
      appPending !== null &&
        Boolean(appBlocked) &&
        appBlocked!.includes(GATE_TEXT) &&
        !stageA.sendTexts.includes('应用开发门禁消息'),
      `pending=${JSON.stringify(appPending)} error=${appBlocked ?? '(none)'}`
    )
    const mainWhileAppLocked = await sendAndWait(stageA, MAIN_CONVERSATION_ID, 'Main 不受影响')
    record(
      'pending-does-not-lock-other-conversation',
      mainWhileAppLocked.phase === 'ready' &&
        assistantReplied(mainWhileAppLocked) &&
        pendingIn(stageA, MAIN_CONVERSATION_ID) === null,
      `phase=${mainWhileAppLocked.phase} appPending=${JSON.stringify(pendingIn(stageA, secondConversation))}`
    )

    /* -------- 4. 取消只解锁取消的那条，另一条的卡不受影响 -------- */
    const mainCall2 = stageA.proposals.propose(createBotPayload('门禁丙'), undefined, MAIN_CONVERSATION_ID)
    const mainPending2 = pendingIn(stageA, MAIN_CONVERSATION_ID)
    const rejected = await stageA.proposals.reject(appPending!.id)
    await appCall
    const appAfterReject = await sendAndWait(stageA, secondConversation, '取消后可发')
    record(
      'reject-unlocks-immediately-and-only-its-conversation',
      rejected.status === 'rejected' &&
        appAfterReject.phase === 'ready' &&
        assistantReplied(appAfterReject) &&
        pendingIn(stageA, secondConversation) === null &&
        mainPending2 !== null &&
        pendingIn(stageA, MAIN_CONVERSATION_ID) !== null,
      `appPhase=${appAfterReject.phase} mainPending=${JSON.stringify(pendingIn(stageA, MAIN_CONVERSATION_ID))}`
    )

    /* -------- 5. 归档只读原因优先，不被「待确认的变更」覆盖 -------- */
    const team = stageA.repo.createOrganization({
      name: '审批门禁验收团队',
      description: '回归：只读原因优先',
      newChief: { name: '门禁首席', title: '总指挥', responsibilities: '协调' },
      newMembers: [{ name: '门禁执行', title: '执行', responsibilities: '执行任务' }]
    })
    const member = team.bots.find((bot) => !bot.isChief)!
    const started = await stageA.manager.startUserTask({
      organizationId: team.id,
      executorBotId: member.id,
      title: '归档后仍锁的会话',
      instructions: ''
    })

    // 用户直达任务会话自己的卡归属自己：它必须被锁，且卡片就在这条窗口里（前端 isTask 也渲染）。
    const taskCall = stageA.proposals.propose(
      createBotPayload('门禁任务卡'),
      undefined,
      started.task.conversationId
    )
    const taskPending = pendingIn(stageA, started.task.conversationId)
    const taskBlocked = await rejectSend(stageA, started.task.conversationId, '任务卡期间的消息')
    record(
      'task-conversation-locks-with-its-own-card',
      taskPending !== null &&
        Boolean(taskBlocked) &&
        taskBlocked!.includes(GATE_TEXT) &&
        !stageA.sendTexts.includes('任务卡期间的消息'),
      `pending=${JSON.stringify(taskPending)} error=${taskBlocked ?? '(none)'}`
    )
    const taskRejected = await stageA.proposals.reject(taskPending!.id)
    await taskCall
    const taskAfterCancel = await sendAndWait(
      stageA,
      started.task.conversationId,
      '任务卡取消后可发'
    )
    record(
      'task-conversation-unlocks-after-cancel',
      taskRejected.status === 'rejected' &&
        taskAfterCancel.phase === 'ready' &&
        assistantReplied(taskAfterCancel) &&
        pendingIn(stageA, started.task.conversationId) === null,
      `proposalStatus=${taskRejected.status} phase=${taskAfterCancel.phase}`
    )

    stageA.tasks.markStatus(started.task.id, 'reported')
    await stageA.manager.archiveTaskByUser(started.task.id)
    const archivedBlocked = await rejectSend(stageA, started.task.conversationId, '归档后发消息')
    record(
      'archived-readonly-reason-wins',
      Boolean(archivedBlocked) &&
        archivedBlocked!.includes('任务已归档') &&
        !archivedBlocked!.includes('待确认的变更'),
      `error=${archivedBlocked ?? '(none)'}`
    )
    const blockedAgain = await rejectSend(stageA, MAIN_CONVERSATION_ID, 'Main 仍有卡')
    record(
      'pending-reason-stays-specific-to-its-conversation',
      Boolean(blockedAgain) &&
        blockedAgain!.includes('待确认的变更') &&
        !stageA.sendTexts.includes('Main 仍有卡'),
      `error=${blockedAgain ?? '(none)'} mainPending=${JSON.stringify(pendingIn(stageA, MAIN_CONVERSATION_ID))}`
    )

    evidence.beforeRestart = {
      mainPending: pendingIn(stageA, MAIN_CONVERSATION_ID),
      appPendingCount: stageA.proposals.getPendingViews().filter(
        (view) => view.conversationId === secondConversation
      ).length
    }
  } finally {
    await stageA.close()
  }

  /* -------- 6. 重启：卡片仍在 → 仍锁；确认后解锁 -------- */
  const stageB = await openStage('b')
  try {
    const restoredPending = pendingIn(stageB, MAIN_CONVERSATION_ID)
    record(
      'restart-restores-pending-card',
      restoredPending !== null,
      `pending=${JSON.stringify(restoredPending)}`
    )
    const blockedAfterRestart = await rejectSend(stageB, MAIN_CONVERSATION_ID, '重启后的消息')
    record(
      'restart-keeps-conversation-locked',
      Boolean(blockedAfterRestart) &&
        blockedAfterRestart!.includes(GATE_TEXT) &&
        !stageB.sendTexts.includes('重启后的消息'),
      `error=${blockedAfterRestart ?? '(none)'}`
    )
    const appFreeAfterRestart = await sendAndWait(stageB, secondConversation, '无卡会话重启后可发')
    record(
      'restart-leaves-cardless-conversation-free',
      appFreeAfterRestart.phase === 'ready' && assistantReplied(appFreeAfterRestart),
      `phase=${appFreeAfterRestart.phase}`
    )
    record(
      'restored-card-reports-pending-count',
      stageB.proposals.getPendingViews().filter((view) => view.status === 'pending').length === 1,
      `pendingViews=${stageB.proposals.getPendingViews().length}`
    )

    const appliedAfterRestart = await stageB.proposals.confirm(restoredPending!.id)
    const afterRestartSend = await sendAndWait(stageB, MAIN_CONVERSATION_ID, '重启确认后发送')
    record(
      'restored-card-confirms-then-unlocks',
      appliedAfterRestart.status === 'applied' &&
        afterRestartSend.phase === 'ready' &&
        assistantReplied(afterRestartSend) &&
        pendingIn(stageB, MAIN_CONVERSATION_ID) === null,
      `proposalStatus=${appliedAfterRestart.status} phase=${afterRestartSend.phase}`
    )
  } finally {
    await stageB.close()
  }

  /* -------- 7. 渲染层静态守卫：同一批代码路径与界面行为对齐 -------- */
  const chatPanel = await readFile(
    join(process.cwd(), 'src', 'renderer', 'src', 'components', 'ChatPanel.tsx'),
    'utf8'
  )
  record(
    'renderer-disables-composer-on-pending',
    chatPanel.includes('disabled={isReadOnly || pendingApproval}') &&
      chatPanel.includes('!pendingApproval'),
    'textarea disabled + canSend gate'
  )
  record(
    'renderer-shows-readable-gate-hint',
    chatPanel.includes('data-approval-gate-hint') &&
      chatPanel.includes('请先确认或取消下方的待确认变更'),
    'hint text present'
  )
  record(
    'renderer-gate-is-per-conversation',
    chatPanel.includes("proposal.status === 'pending' && proposal.conversationId === conversationId"),
    'filter by conversationId, not global pending'
  )
  record(
    'renderer-keeps-readonly-priority',
    chatPanel.includes('pendingApproval && !isReadOnly') &&
      chatPanel.includes('approvalLocked'),
    'approvalLocked requires !isReadOnly'
  )
  const cardGuard = await sidebarKeepsCardsInTheirConversation()
  record('renderer-does-not-hide-cards', cardGuard.ok, cardGuard.detail)
  record(
    'renderer-renders-cards-in-task-windows-too',
    chatPanel.includes('isSystem || isChief || isTask'),
    'task windows render their own proposal cards'
  )
  const sidebarGuard = await scanSidebarForApprovalEntries()
  record('sidebar-has-no-approval-entry', sidebarGuard.ok, `found=${sidebarGuard.found.join(',') || 'none'}`)

  const failed = checks.filter((check) => !check.ok)
  const summary = {
    total: checks.length,
    passed: checks.length - failed.length,
    failed: failed.length,
    checks,
    evidence
  }
  await writeFile(join(OUTPUT_DIR, 'verification.json'), `${JSON.stringify(summary, null, 2)}\n`, 'utf8')
  console.log(`SUMMARY total=${summary.total} passed=${summary.passed} failed=${summary.failed}`)
  if (failed.length > 0) process.exitCode = 1
}

main().catch((error: unknown) => {
  console.error('verify-approval-gate crashed:', error)
  process.exitCode = 1
})