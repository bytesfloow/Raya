/**
 * B1 回归：成员会话「这一轮没结算」要在重启后被认出来，并折进幕僚长窗口。
 *
 * 场景（不启动 Electron、不调用真实模型）：
 * 1. 幕僚长已下发任务、成员一个字都没回（应用重启 / 被强杀）→ 启动对账补一条中断提示；
 * 2. 同一个断面重复对账：不重复补提示、不重复通知幕僚长；
 * 3. member_status 返回 status=aborted，而不是 busy=false / rounds=0 的哑谜；
 * 4. 正常结算的一轮返回 status=done，不被误判；
 * 5. open_session 的 inputs 会校验路径并整理成【必读输入】块，缺文件当场报错。
 *
 * 运行：
 *   npx esbuild scripts/verify-session-abort.ts --bundle --platform=node --format=esm \\
 *     --outfile=tmp/verify-session-abort/verify-session-abort.mjs
 *   node tmp/verify-session-abort/verify-session-abort.mjs
 */
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createOrganizationRepository } from '../src/persistence/index.ts'
import { SystemActionService } from '../src/runtime/organization/actions.ts'
import { createSessionStoreService } from '../src/runtime/sessions/store.ts'
import { ConversationManager } from '../src/runtime/chat/manager.ts'
import { SESSION_ABORTED_NOTICE_ID_PREFIX } from '../src/runtime/sessions/run-state.ts'
import { chiefConversationId, parseSessionNotice, type ChatMessage } from '../src/shared/chat.ts'
import type { SessionBackend } from '../src/runtime/chat/backend.ts'

const OUTPUT_DIR = join(process.cwd(), 'tmp', 'verify-session-abort')
const WORK_DIR = join(OUTPUT_DIR, 'runtime-tmp')
const DB_PATH = join(WORK_DIR, 'raya.db')
const DATA_DIR = join(WORK_DIR, 'data')
const WORKING_DIR = join(WORK_DIR, 'working')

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

function nowIso(): string {
  return new Date().toISOString()
}

async function main(): Promise<void> {
  await rm(WORK_DIR, { recursive: true, force: true })
  await mkdir(DATA_DIR, { recursive: true })
  await mkdir(WORKING_DIR, { recursive: true })
  process.env.RAYA_DB_PATH = DB_PATH

  const repo = createOrganizationRepository(DB_PATH)
  await repo.open()

  const organization = repo.createOrganization({
    name: '研发中心',
    newChief: { name: '研发主管', title: '团队 Chief', responsibilities: '统筹与分派' },
    newMembers: [{ name: '测试工程师', title: '测试', responsibilities: '独立复核' }]
  })
  const chief = organization.bots.find((bot) => bot.isChief)
  const member = organization.bots.find((bot) => !bot.isChief)
  if (!chief || !member) throw new Error('fixture 团队没建起来')

  const store = createSessionStoreService({
    repo,
    dataDir: DATA_DIR,
    onChanged: () => undefined
  })

  const makeManager = (): ConversationManager => {
    const actions = new SystemActionService(repo, () => undefined, () => undefined, undefined)
    const backend: SessionBackend = {
      async create() {
        return {
          id: 'fixture-session',
          modelLabel: 'fixture/model',
          sessionFile: null,
          async send() {
            return '收到'
          },
          async cancel() {},
          async close() {}
        }
      }
    }
    return new ConversationManager({
      repo,
      actions,
      backend,
      sessions: store,
      dataDir: DATA_DIR,
      workingDirectory: WORKING_DIR,
      emitChat: () => undefined
    })
  }

  /** 建一条已开启的会话；withReply 决定「这一轮有没有结算」。 */
  const seedSession = (input: {
    title: string
    withReply: boolean
  }): { sessionId: string; userMessageId: string; startedAt: string } => {
    // 会话 id 由 store 生成；消息 id 从它推导，模拟「用户消息已落库、助手那条永远没写」。
    const session = store.createSession({
      organizationId: organization.id,
      chiefBotId: chief.id,
      chiefName: chief.name,
      memberBotId: member.id,
      memberName: member.name,
      title: input.title,
      instructions: '写一份测试报告'
    })
    const userMessageId = `user-${session.id}`
    const startedAt = nowIso()
    repo.upsertSessionMessage(session.id, {
      id: userMessageId,
      role: 'user',
      text: '写一份测试报告',
      status: 'complete',
      createdAt: startedAt
    })
    if (input.withReply) {
      repo.upsertSessionMessage(session.id, {
        id: `assistant-${session.id}`,
        role: 'assistant',
        text: '报告已写入 docs/TEST-REPORT.md',
        status: 'complete',
        createdAt: nowIso()
      })
    }
    return { sessionId: session.id, userMessageId, startedAt }
  }

  const noticesOf = (messages: ChatMessage[]): ChatMessage[] =>
    messages.filter(
      (message) =>
        message.role === 'system' &&
        message.id.startsWith(SESSION_ABORTED_NOTICE_ID_PREFIX)
    )

  const chiefNotices = (orgId: string): ChatMessage[] =>
    repo
      .listConversationMessages(chiefConversationId(orgId))
      .filter((message) => message.text.includes('上一轮没有结算'))

  try {
    const crashed = seedSession({ title: '测试工程师报告', withReply: false })
    const healthy = seedSession({ title: '正常结算的一轮', withReply: true })

    /* ---------------- 1. 启动对账：补提示 + 通知幕僚长 ---------------- */
    const recovered = await makeManager().reconcileAbortedSessions()
    const crashedNotices = noticesOf(repo.listSessionMessages(crashed.sessionId))
    record(
      'boot-reconcile-writes-one-notice',
      recovered === 1 && crashedNotices.length === 1,
      `recovered=${recovered} notices=${crashedNotices.length} id=${crashedNotices[0]?.id ?? '(none)'}`
    )
    const expectedNoticeId = `${SESSION_ABORTED_NOTICE_ID_PREFIX}${crashed.userMessageId}`
    record(
      'notice-anchored-to-interrupted-turn',
      crashedNotices[0]?.id === expectedNoticeId,
      `id=${crashedNotices[0]?.id ?? '(none)'} expected=${expectedNoticeId}`
    )
    record(
      'chief-window-gets-passive-notice',
      chiefNotices(organization.id).length === 1,
      `chiefNotices=${chiefNotices(organization.id).length} text=${chiefNotices(organization.id)[0]?.text.split('\\n')[0] ?? '(none)'}`
    )
    record(
      'healthy-session-untouched',
      noticesOf(repo.listSessionMessages(healthy.sessionId)).length === 0,
      `notices=${noticesOf(repo.listSessionMessages(healthy.sessionId)).length}`
    )

    /* ---------------- 2. 幂等：再启动一次不重复 ---------------- */
    const secondRun = await makeManager().reconcileAbortedSessions()
    record(
      'reconcile-is-idempotent',
      secondRun === 0 &&
        noticesOf(repo.listSessionMessages(crashed.sessionId)).length === 1 &&
        chiefNotices(organization.id).length === 1,
      `recovered=${secondRun} sessionNotices=${noticesOf(repo.listSessionMessages(crashed.sessionId)).length} chiefNotices=${chiefNotices(organization.id).length}`
    )

    /* ---------------- 3. member_status 说清楚状态 ---------------- */
    const status = await makeManager().memberStatus(
      {
        conversationId: chiefConversationId(organization.id),
        organizationId: organization.id,
        botId: chief.id,
        isChief: true,
        currentSessionId: null
      },
      { member: member.name }
    )
    const crashedItem = status.sessions.find((item) => item.sessionId === crashed.sessionId)
    const healthyItem = status.sessions.find((item) => item.sessionId === healthy.sessionId)
    record(
      'crashed-session-reports-aborted',
      crashedItem?.status === 'aborted' &&
        crashedItem.busy === false &&
        crashedItem.rounds === 0 &&
        crashedItem.runStartedAt === crashed.startedAt,
      `status=${crashedItem?.status} busy=${crashedItem?.busy} rounds=${crashedItem?.rounds} startedAt=${crashedItem?.runStartedAt}`
    )
    record(
      'settled-session-reports-done',
      healthyItem?.status === 'done' && healthyItem.busy === false,
      `status=${healthyItem?.status} tools=${healthyItem?.lastReplyTools.join(',')}`
    )
    record(
      'member-level-busy-is-false',
      status.busy === false,
      `busy=${status.busy} sessions=${status.sessions.length}`
    )

    /* ---------------- 4. inputs：校验路径并拼【必读输入】 ---------------- */
    const prdPath = join(WORKING_DIR, 'PRD.md')
    await writeFile(prdPath, '# PRD\n', 'utf8')
    const manager = makeManager()
    let missingRejected = false
    try {
      await manager.openSession(
        {
          conversationId: chiefConversationId(organization.id),
          organizationId: organization.id,
          botId: chief.id,
          isChief: true,
          currentSessionId: null
        },
        {
          member: member.name,
          title: '缺文件的会话',
          instructions: '按输入写报告',
          inputs: [join(WORKING_DIR, 'NOT-EXIST.md')]
        }
      )
    } catch (error) {
      missingRejected = error instanceof Error && error.message.includes('NOT-EXIST.md')
    }
    record('missing-input-is-rejected', missingRejected, `rejected=${missingRejected}`)

    const opened = await manager.openSession(
      {
        conversationId: chiefConversationId(organization.id),
        organizationId: organization.id,
        botId: chief.id,
        isChief: true,
        currentSessionId: null
      },
      {
        member: member.name,
        title: '带输入的会话',
        instructions: '按输入写报告',
        inputs: ['PRD.md']
      }
    )
    const openedSession = repo.getSession(opened.session.id)
    record(
      'input-block-is-appended',
      opened.inputs.length === 1 &&
        opened.inputs[0] === prdPath &&
        (openedSession?.instructions.includes('【必读输入】') ?? false) &&
        (openedSession?.instructions.includes(prdPath) ?? false),
      `inputs=${opened.inputs.join(',')} instructions=${openedSession?.instructions.replace(/\\n/g, ' | ') ?? '(none)'}`
    )
    // 开启会话会在后台起一轮（fixture 立刻返回），等它结算完再关库，避免关库后还在写。
    await new Promise((resolve) => setTimeout(resolve, 300))

    /* ---------------- 5. 成员回复在幕僚长窗口里只留一行摘要 ---------------- */
    const replyLabels = repo
      .listConversationMessages(chiefConversationId(organization.id))
      .map((message) => parseSessionNotice(message.text)?.label ?? null)
      .filter((label): label is string => label !== null)
      .filter((label) => label.startsWith('成员「测试工程师」完成第'))
    const replyLabel = replyLabels[0] ?? ''
    record(
      'member-reply-notice-is-one-line',
      replyLabels.length === 1 && !replyLabel.includes('\n') && replyLabel.length <= 80,
      `labels=${replyLabels.length} text=${replyLabel}`
    )
  } finally {
    await repo.close()
  }

  const failed = checks.filter((check) => !check.ok)
  console.log(`\\n${checks.length - failed.length}/${checks.length} passed`)
  if (failed.length > 0) {
    console.log(`FAILED: ${failed.map((check) => check.name).join(', ')}`)
    process.exitCode = 1
  }
}

void main().catch((error: unknown) => {
  console.error(error)
  process.exitCode = 1
})
