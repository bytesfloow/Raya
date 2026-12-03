/**
 * 确认卡片与会话归属的回归验收。
 *
 * 覆盖仍然成立的产品语义：
 *   - 每条会话最多 1 张待确认卡，不同会话可以同时各有一张；
 *   - 卡片只渲染在它所属的会话窗口里；
 *   - 同一会话再提案立即被拒，文案点名本会话与旧卡标题，且不影响别的会话；
 *   - 取消生成只释放本会话的卡；
 *   - 任务会话里发起的变更挂回派发者会话（Chief → Chief 会话；用户 → 该任务会话）；
 *   - 重启后待确认卡仍在、仍能确认。
 *
 * 不启动 Electron、不调用真实模型、不读 AppData；隔离 SQLite。
 *
 * 运行：
 *   node_modules/.bin/esbuild scripts/verify-proposals.ts --bundle --platform=node \
 *     --format=esm --outfile=tmp/verify-proposals/run.mjs
 *   node tmp/verify-proposals/run.mjs
 */
import { mkdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { createOrganizationRepository } from '../src/persistence/index.ts'
import { ProposalConflictError, ProposalService } from '../src/runtime/organization/proposals.ts'
import { MAIN_CONVERSATION_ID, chiefConversationId, taskConversationId } from '../src/shared/chat.ts'
import type { ProposalView } from '../src/shared/organization.ts'
import { proposalsForConversation } from '../src/renderer/src/lib/timeline-order.ts'

const OUTPUT_DIR = join(process.cwd(), 'tmp', 'verify-proposals')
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

async function pendingIn(proposals: ProposalService, conversationId: string): Promise<ProposalView | null> {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    const view = proposals
      .getPendingViews()
      .find((item) => item.conversationId === conversationId)
    if (view) return view
    await sleep(20)
  }
  return null
}

function createService(repo: ReturnType<typeof createOrganizationRepository>): ProposalService {
  return new ProposalService(repo, () => undefined, () => undefined)
}

await mkdir(WORK_DIR, { recursive: true })
await rm(DB_PATH, { force: true })

let repo = createOrganizationRepository(DB_PATH)
await repo.open()
let proposals = createService(repo)

try {
  const team = repo.createOrganization({
    name: '卡片验收团队',
    description: '按会话各自一张卡',
    newChief: { name: '卡片首席', title: '总指挥', responsibilities: '协调' },
    newMembers: [{ name: '卡片执行', title: '执行', responsibilities: '执行任务' }]
  })
  const chief = team.bots.find((bot) => bot.isChief)!
  const member = team.bots.find((bot) => !bot.isChief)!
  const otherTeam = repo.createOrganization({
    name: '卡片旁路团队',
    description: '第二个用户可见会话',
    newChief: { name: '旁路首席', title: '总指挥', responsibilities: '协调' }
  })
  const chiefConversation = chiefConversationId(team.id)
  const otherConversation = chiefConversationId(otherTeam.id)

  /* ---------------- 1. 不同会话各一张卡，互不阻塞 ---------------- */
  const mainCall = proposals.propose(
    {
      kind: 'create_bot',
      input: { name: '主会话成员', responsibilities: '主会话的卡', organizationId: team.id }
    },
    undefined,
    MAIN_CONVERSATION_ID
  )
  const mainCard = await pendingIn(proposals, MAIN_CONVERSATION_ID)
  const otherCall = proposals.propose(
    {
      kind: 'create_bot',
      input: { name: '旁路会话成员', responsibilities: '旁路会话的卡', organizationId: otherTeam.id }
    },
    undefined,
    otherConversation
  )
  const otherCard = await pendingIn(proposals, otherConversation)
  const pending = proposals.getPendingViews()
  record(
    'two-conversations-one-card-each',
    Boolean(mainCard && otherCard && mainCard.id !== otherCard.id) && pending.length === 2,
    `main=${mainCard?.id ?? 'none'} other=${otherCard?.id ?? 'none'} pending=${pending.length}`
  )
  record(
    'cards-bound-to-their-conversation',
    proposalsForConversation(pending, MAIN_CONVERSATION_ID).length === 1 &&
      proposalsForConversation(pending, otherConversation).length === 1 &&
      proposalsForConversation(pending, chiefConversation).length === 0,
    pending.map((view) => view.conversationId).join(', ')
  )

  /* ---------------- 2. 同会话再提案：立即被拒，且不影响别的会话 ---------------- */
  let conflict: unknown = null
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
    conflict = error
  }
  const conflictError = conflict as ProposalConflictError | null
  record(
    'same-conversation-conflict',
    conflictError?.code === 'proposal_pending_conflict' &&
      conflictError.pending?.id === mainCard!.id &&
      conflictError.message.includes(mainCard!.title) &&
      conflictError.message.includes('本会话已有待确认变更'),
    `code=${conflictError?.code ?? 'none'} message=${(conflictError?.message ?? '').slice(0, 80)}`
  )
  record(
    'other-conversation-untouched',
    proposals.getPendingViews().length === 2 && repo.getProposal(otherCard!.id)?.status === 'pending',
    `pending=${proposals.getPendingViews().length}`
  )

  /* ---------------- 3. 确认生效、拒绝不改数据 ---------------- */
  await proposals.confirm(mainCard!.id)
  const mainOutcome = await mainCall
  record(
    'confirm-applies',
    mainOutcome.status === 'applied' && repo.getBot(
      repo.listOrganizations().find((item) => item.id === team.id)!.bots.find((bot) => bot.name === '主会话成员')!.id
    ) !== null,
    `status=${mainOutcome.status}`
  )
  await proposals.reject(otherCard!.id)
  const otherOutcome = await otherCall
  record(
    'reject-keeps-data',
    otherOutcome.status === 'rejected' &&
      !repo
        .listOrganizations()
        .find((item) => item.id === otherTeam.id)!
        .bots.some((bot) => bot.name === '旁路会话成员'),
    `status=${otherOutcome.status}`
  )

  /* ---------------- 4. 取消生成只释放本会话 ---------------- */
  const cancelCall = proposals.propose(
    {
      kind: 'create_bot',
      input: { name: '被取消的卡', responsibilities: '验证会话级取消', organizationId: team.id }
    },
    undefined,
    MAIN_CONVERSATION_ID
  )
  const cancelCard = await pendingIn(proposals, MAIN_CONVERSATION_ID)
  const keepCall = proposals.propose(
    {
      kind: 'create_bot',
      input: { name: '保留的卡', responsibilities: '别的会话继续待确认', organizationId: otherTeam.id }
    },
    undefined,
    otherConversation
  )
  const keepCard = await pendingIn(proposals, otherConversation)
  proposals.cancelForConversation(MAIN_CONVERSATION_ID, '用户取消了系统管家的生成，变更未生效。')
  const cancelOutcome = await cancelCall
  record(
    'cancel-releases-only-its-conversation',
    cancelOutcome.status === 'cancelled' &&
      repo.getProposal(cancelCard!.id)?.status === 'cancelled' &&
      repo.getProposal(keepCard!.id)?.status === 'pending',
    `cancelled=${cancelOutcome.status} other=${repo.getProposal(keepCard!.id)?.status ?? 'missing'}`
  )
  await proposals.reject(keepCard!.id)
  await keepCall

  /* ---------------- 5. 任务会话的提案挂回派发者会话 ---------------- */
  const chiefTask = repo.createTask({
    organizationId: team.id,
    parentTaskId: null,
    dispatcherKind: 'bot',
    dispatcherBotId: chief.id,
    dispatcherName: chief.name,
    executorBotId: member.id,
    executorName: member.name,
    title: '首席派发的任务',
    instructions: '在任务会话里提案',
    conversationId: taskConversationId('task-chief-proposal')
  })
  const chiefTaskCall = proposals.propose(
    {
      kind: 'create_bot',
      input: { name: '任务里提的成员', responsibilities: '挂回首席会话', organizationId: team.id }
    },
    undefined,
    chiefTask.conversationId
  )
  const chiefTaskCard = await pendingIn(proposals, chiefConversation)
  record(
    'chief-task-proposal-presented-in-chief-conversation',
    chiefTaskCard !== null &&
      repo.getProposal(chiefTaskCard.id)?.conversationId === chiefTask.conversationId,
    `presented=${chiefTaskCard?.conversationId ?? 'none'} stored=${
      repo.getProposal(chiefTaskCard?.id ?? '')?.conversationId ?? 'none'
    }`
  )
  await proposals.reject(chiefTaskCard!.id)
  await chiefTaskCall

  const userTask = repo.createTask({
    organizationId: team.id,
    parentTaskId: null,
    dispatcherKind: 'user',
    dispatcherBotId: null,
    dispatcherName: '用户',
    executorBotId: member.id,
    executorName: member.name,
    title: '用户直达的任务',
    instructions: '在任务会话里提案',
    conversationId: taskConversationId('task-user-proposal')
  })
  const userTaskCall = proposals.propose(
    {
      kind: 'create_bot',
      input: { name: '用户任务里的成员', responsibilities: '留在任务会话', organizationId: team.id }
    },
    undefined,
    userTask.conversationId
  )
  const userTaskCard = await pendingIn(proposals, userTask.conversationId)
  record(
    'user-task-proposal-stays-in-task-conversation',
    userTaskCard !== null && userTaskCard.conversationId === userTask.conversationId,
    `presented=${userTaskCard?.conversationId ?? 'none'}`
  )
  await proposals.reject(userTaskCard!.id)
  await userTaskCall

  /* ---------------- 6. 重启后待确认卡仍在、仍能确认 ---------------- */
  const restartCall = proposals.propose(
    {
      kind: 'create_bot',
      input: { name: '重启后的卡', responsibilities: '重启后仍可确认', organizationId: team.id }
    },
    undefined,
    MAIN_CONVERSATION_ID
  )
  const restartCard = await pendingIn(proposals, MAIN_CONVERSATION_ID)

  await repo.close()
  repo = createOrganizationRepository(DB_PATH)
  await repo.open()
  proposals = createService(repo)

  const restored = proposals.getPendingViews()
  record(
    'restart-restores-pending',
    restored.length === 1 &&
      restored[0].id === restartCard!.id &&
      restored[0].conversationId === MAIN_CONVERSATION_ID,
    `pending=${restored.length} conversation=${restored[0]?.conversationId ?? 'none'}`
  )
  await proposals.confirm(restartCard!.id)
  // 重启前的 Promise 已经随旧服务一起失效，不再等待它。
  void restartCall.catch(() => undefined)
  record(
    'restored-card-can-be-confirmed',
    repo.getProposal(restartCard!.id)?.status === 'applied' &&
      repo
        .listOrganizations()
        .find((item) => item.id === team.id)!
        .bots.some((bot) => bot.name === '重启后的卡'),
    `status=${repo.getProposal(restartCard!.id)?.status ?? 'missing'}`
  )
} finally {
  await repo.close()
}

const failed = checks.filter((check) => !check.ok)
console.log(`\n${checks.length - failed.length}/${checks.length} passed`)
if (failed.length > 0) {
  console.error(`failed: ${failed.map((check) => check.name).join(', ')}`)
  process.exitCode = 1
} else {
  await rm(WORK_DIR, { recursive: true, force: true }).catch(() => undefined)
}
