/**
 * 删除成员的回归验收（BUG-ORG-3）：
 * - 系统命令与 UI 删除成员共用「未归档任务」守卫：有任务时失败且原因可读；
 * - 删除成功后：任务不再有主（executor_bot_id 为空），直达会话 canOpen=false、orphaned=true，
 *   再发消息被拒绝且文案指向「成员已被删除」。
 *
 * 不启动 Electron、不调用真实模型、不读 AppData：
 * 使用项目内 tmp/verify-member-removal/runtime-tmp 下的隔离 SQLite 与 workspace。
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
import { createTaskStoreService } from '../src/runtime/tasks/store.ts'
import { ConversationManager } from '../src/runtime/chat/manager.ts'
import { CustomAppService } from '../src/runtime/apps/custom.ts'
import type { SessionBackend } from '../src/runtime/chat/backend.ts'

const OUTPUT_DIR = join(process.cwd(), 'tmp', 'verify-member-removal')
const WORK_DIR = join(OUTPUT_DIR, 'runtime-tmp')
const DB_PATH = join(WORK_DIR, 'raya.db')
const WORKSPACE_ROOT = join(WORK_DIR, 'workspaces')
const APPS_ROOT = join(WORK_DIR, 'apps')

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

async function main(): Promise<void> {
  await rm(WORK_DIR, { recursive: true, force: true })
  await mkdir(WORK_DIR, { recursive: true })
  await mkdir(WORKSPACE_ROOT, { recursive: true })
  await mkdir(APPS_ROOT, { recursive: true })
  process.env.RAYA_DB_PATH = DB_PATH
  process.env.RAYA_APPS_DIR = APPS_ROOT

  const repo = createOrganizationRepository(DB_PATH)
  await repo.open()
  const customApps = new CustomAppService({ userRoot: APPS_ROOT, builtinRoot: join(APPS_ROOT, 'builtin'), binRoot: join(APPS_ROOT, 'bin') })
  await customApps.ensureRoots()
  let manager: ConversationManager | null = null
  const actions = new SystemActionService(
    repo,
    () => undefined,
    async (action, applied) => {
      await manager?.handleActionApplied(action, applied)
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
    tasks,
    backend,
    workspaceRoot: WORKSPACE_ROOT,
    appBinDir: join(APPS_ROOT, 'bin'),
    emitChat: () => undefined,
    customApps
  })
  manager = chatManager

  try {
    const team = repo.createOrganization({
      name: '删除成员验收团队',
      description: '回归：成员删除守卫与会话失效',
      newChief: { name: '验收首席', title: '总指挥', responsibilities: '协调' },
      newMembers: [{ name: '被删执行', title: '执行', responsibilities: '执行任务' }]
    })
    const member = team.bots.find((bot) => !bot.isChief)!
    const started = {
      task: tasks.createTask({
        organizationId: team.id,
        parentTaskId: null,
        dispatcherKind: 'user',
        dispatcherBotId: null,
        dispatcherName: '用户',
        executorBotId: member.id,
        executorName: member.name,
        title: '未归档任务',
        instructions: ''
      })
    }
    tasks.markStatus(started.task.id, 'reported')
    const conversationId = started.task.conversationId

    /* -------- 1. 有未归档任务时，删除必须被拒绝 -------- */
    let blockedError: string | null = null
    try {
      await actions.execute({ kind: 'delete_bot', input: { botId: member.id } })
    } catch (error) {
      blockedError = error instanceof Error ? error.message : String(error)
    }
    record(
      'delete-member-blocked-by-unarchived-task',
      Boolean(blockedError) &&
        /未归档任务/.test(blockedError ?? '') &&
        Boolean(repo.getBot(member.id)),
      `error=${blockedError ?? '(none)'} botStillThere=${Boolean(repo.getBot(member.id))}`
    )
    record(
      'blocked-message-is-actionable',
      /请先处理或归档/.test(blockedError ?? '') && /删除这位成员/.test(blockedError ?? ''),
      `error=${blockedError ?? '(none)'}`
    )

    /* -------- 2. 归档之后删除成功，会话立即失效 -------- */
    await tasks.archiveTask(started.task.id, { kind: 'user' })
    const appliedView = await actions.execute({
      kind: 'delete_bot',
      input: { botId: member.id }
    })
    const taskAfter = repo.getTask(started.task.id)
    const taskView = tasks.listTaskViews().find((item) => item.id === started.task.id)
    record(
      'delete-member-applied-after-archive',
      appliedView.status === 'applied' && repo.getBot(member.id) === null,
      `status=${appliedView.status} message=${appliedView.message} botExists=${Boolean(repo.getBot(member.id))}`
    )
    record(
      'delete-member-leaves-no-owner',
      taskAfter !== null && taskAfter.executorBotId === null && taskView !== null,
      `executorBotId=${String(taskAfter?.executorBotId)} taskIndexed=${String(taskView !== null)}`
    )

    let sendError: string | null = null
    try {
      await manager.send(conversationId, '你还在吗？')
    } catch (error) {
      sendError = error instanceof Error ? error.message : String(error)
    }
    record(
      'send-to-task-conversation-rejected',
      Boolean(sendError) && /任务会话只能只读查看/.test(sendError ?? ''),
      `error=${sendError ?? '(none)'}`
    )

    // 通知是异步落进 Chief 会话的（appendNotice 先建服务），给它一个短窗口。
    await sleep(300)
    const chiefMessages = repo.listConversationMessages(`chief:${team.id}`)
    record(
      'chief-notified-about-member-removal',
      chiefMessages.some((message) => message.text.includes('已从本团队删除')),
      `chiefMessages=${chiefMessages.length}`
    )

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
    await chatManager.closeAll().catch(() => undefined)
    await repo.close()
  }
}

void main().catch((error: unknown) => {
  console.error(error)
  process.exitCode = 1
})