/**
 * 删除成员的回归验收（BUG-ORG-3）：
 * - 系统命令与 UI 删除成员共用「未关闭会话」守卫：还有未关闭会话时失败且原因可读；
 * - 会话关闭即归档；删除成功后：会话不再有主（member_bot_id 为空），会话记录仍留档，
 *   再往成员会话发消息被拒绝且文案指向「成员会话只能只读查看」。
 *
 * 不启动 Electron、不调用真实模型、不读 AppData：
 * 使用项目内 tmp/verify-member-removal/runtime-tmp 下的隔离 SQLite、数据目录与工作目录。
 *
 * 运行：
 *   npx esbuild scripts/verify-member-removal.ts --bundle --platform=node --format=esm \
 *     --outfile=tmp/verify-member-removal/verify-member-removal.mjs
 *   node tmp/verify-member-removal/verify-member-removal.mjs
 */
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createOrganizationRepository } from '../src/persistence/index.ts'
import { SystemActionService } from '../src/runtime/organization/actions.ts'
import { createSessionStoreService } from '../src/runtime/sessions/store.ts'
import { ConversationManager } from '../src/runtime/chat/manager.ts'
import type { SessionBackend } from '../src/runtime/chat/backend.ts'
import type { ChatMessage } from '../src/shared/chat.ts'

const OUTPUT_DIR = join(process.cwd(), 'tmp', 'verify-member-removal')
const WORK_DIR = join(OUTPUT_DIR, 'runtime-tmp')
const DB_PATH = join(WORK_DIR, 'raya.db')
/** 应用数据目录：归档 Markdown 写在 <dataDir>/archives/<团队 id>/ 下。 */
const DATA_DIR = join(WORK_DIR, 'data')
/** 全局工作目录：文件工具与 shell 的基准目录。 */
const WORKING_DIR = join(WORK_DIR, 'working')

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

/** 轮询等待某条通知落库；通知是异步写的（appendNotice 要先建服务）。 */
async function waitForNotice(
  read: () => ChatMessage[],
  needle: string,
  timeoutMs = 3000
): Promise<ChatMessage[]> {
  const deadline = Date.now() + timeoutMs
  let found: ChatMessage[] = []
  while (Date.now() < deadline) {
    found = read().filter((message) => message.text.includes(needle))
    if (found.length > 0) return found
    await sleep(10)
  }
  return found
}

async function main(): Promise<void> {
  await rm(WORK_DIR, { recursive: true, force: true })
  await mkdir(WORK_DIR, { recursive: true })
  await mkdir(DATA_DIR, { recursive: true })
  await mkdir(WORKING_DIR, { recursive: true })
  process.env.RAYA_DB_PATH = DB_PATH

  const repo = createOrganizationRepository(DB_PATH)
  await repo.open()
  let manager: ConversationManager | null = null
  const actions = new SystemActionService(
    repo,
    () => undefined,
    async (action, applied) => {
      await manager?.handleActionApplied(action, applied)
    },
    undefined,
  )
  const sessions = createSessionStoreService({
    repo,
    dataDir: DATA_DIR,
    onChanged: () => undefined
  })
  const backend: SessionBackend = {
    async create() {
      return {
        id: 'fixture-session',
        modelLabel: 'fixture/model',
        sessionFile: null,
        async send() {
          return '收到。'
        },
        async cancel() {},
        async close() {}
      }
    }
  }
  const chatManager = new ConversationManager({
    repo,
    actions,
    backend,
    sessions,
    dataDir: DATA_DIR,
    workingDirectory: WORKING_DIR,
    emitChat: () => undefined,
  })
  manager = chatManager

  try {
    const team = repo.createOrganization({
      name: '删除成员验收团队',
      description: '回归：成员删除守卫与会话失效',
      newChief: { name: '验收首席', title: '总指挥', responsibilities: '协调' },
      newMembers: [{ name: '被删执行', title: '执行', responsibilities: '执行任务' }]
    })
    const chief = team.bots.find((bot) => bot.isChief)!
    const member = team.bots.find((bot) => !bot.isChief)!
    // 幕僚长与成员之间的一条未关闭会话：删除成员前必须先把它关掉。
    const session = sessions.createSession({
      organizationId: team.id,
      chiefBotId: chief.id,
      chiefName: chief.name,
      memberBotId: member.id,
      memberName: member.name,
      title: '未关闭会话',
      instructions: '回归用：一条还没关闭的成员会话。'
    })
    const conversationId = session.conversationId

    /* -------- 1. 有未关闭会话时，删除必须被拒绝 -------- */
    let blockedError: string | null = null
    try {
      await actions.execute({ kind: 'delete_bot', input: { botId: member.id } })
    } catch (error) {
      blockedError = error instanceof Error ? error.message : String(error)
    }
    record(
      'delete-member-blocked-by-open-session',
      Boolean(blockedError) &&
        /未关闭的会话/.test(blockedError ?? '') &&
        Boolean(repo.getBot(member.id)),
      `error=${blockedError ?? '(none)'} botStillThere=${Boolean(repo.getBot(member.id))}`
    )
    record(
      'blocked-message-is-actionable',
      /请先让幕僚长关闭这些会话/.test(blockedError ?? '') &&
        /删除这位成员/.test(blockedError ?? ''),
      `error=${blockedError ?? '(none)'}`
    )

    /* -------- 2. 关闭会话后删除成功，会话立即失效 -------- */
    const closed = await chatManager.closeSessionByUser(team.id, session.id)
    record(
      'closing-the-session-archives-it',
      closed.session.status === 'closed' &&
        closed.archive.sessionId === session.id &&
        sessions.findArchive(session.id) !== null,
      `status=${closed.session.status} archive=${closed.archive.id}`
    )
    const appliedView = await actions.execute({
      kind: 'delete_bot',
      input: { botId: member.id }
    })
    const sessionAfter = repo.getSession(session.id)
    const sessionView = sessions.getSessionView(session.id)
    record(
      'delete-member-applied-after-session-closed',
      appliedView.status === 'applied' && repo.getBot(member.id) === null,
      `status=${appliedView.status} message=${appliedView.message} botExists=${Boolean(repo.getBot(member.id))}`
    )
    record(
      'delete-member-leaves-no-owner',
      sessionAfter !== null && sessionAfter.memberBotId === null && sessionView !== null,
      `memberBotId=${String(sessionAfter?.memberBotId)} sessionIndexed=${String(sessionView !== null)}`
    )

    let sendError: string | null = null
    try {
      await chatManager.send(conversationId, '你还在吗？')
    } catch (error) {
      sendError = error instanceof Error ? error.message : String(error)
    }
    record(
      'send-to-member-session-conversation-rejected',
      Boolean(sendError) && /成员会话只能只读查看/.test(sendError ?? ''),
      `error=${sendError ?? '(none)'}`
    )

    // 通知是异步落进 Chief 会话的（appendNotice 先建服务），轮询等它落地。
    const chiefNotices = await waitForNotice(
      () => repo.listConversationMessages(`chief:${team.id}`),
      '已从本团队删除'
    )
    record(
      'chief-notified-about-member-removal',
      chiefNotices.length > 0,
      `chiefNotices=${chiefNotices.length}`
    )

    await writeFile(
      join(OUTPUT_DIR, 'verification.json'),
      JSON.stringify(
        {
          verdict: checks.every((check) => check.ok) ? 'pass' : 'fail',
          generatedAt: new Date().toISOString(),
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
    console.log(
      `\nSUMMARY total=${checks.length} passed=${checks.length - failed.length} failed=${failed.length}`
    )
    if (failed.length > 0) process.exitCode = 1
  } finally {
    await chatManager.closeAll().catch(() => undefined)
    await repo.close()
  }
}

void main().catch((error: unknown) => {
  console.error(error)
  process.exitCode = 1
})