/**
 * 聊天消息顺序回归验收：
 * - 模拟一轮完整对话（用户发送 → 助手回复完成），断言落库后 user 在前、assistant 在后；
 * - 断言两条消息的 created_at 不相等且 assistant 更晚（占位时间在完成时被更新）；
 * - 断言渲染层 timeline 排序：同一时间戳的消息 / 任务事件保持推入顺序。
 *
 * 不启动 Electron、不调用真实模型、不读 AppData：
 * 使用项目内 tmp/verify-chat-order/runtime-tmp 下的隔离 SQLite 与 workspace。
 *
 * 运行：
 *   npx esbuild scripts/verify-chat-order.ts --bundle --platform=node --format=esm \
 *     --outfile=tmp/verify-chat-order/verify-chat-order.mjs
 *   node tmp/verify-chat-order/verify-chat-order.mjs
 */
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createOrganizationRepository } from '../src/persistence/index.ts'
import { SystemActionService } from '../src/runtime/organization/actions.ts'
import { createTaskStoreService } from '../src/runtime/tasks/store.ts'
import { ConversationManager } from '../src/runtime/chat/manager.ts'
import { CustomAppService } from '../src/runtime/apps/custom.ts'
import { MAIN_CONVERSATION_ID } from '../src/shared/chat.ts'
import { sortTimeline } from '../src/renderer/src/lib/timeline-order.ts'
import type { SessionBackend } from '../src/runtime/chat/backend.ts'

const OUTPUT_DIR = join(process.cwd(), 'tmp', 'verify-chat-order')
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
  const actions = new SystemActionService(repo, () => undefined, () => undefined, undefined, customApps)
  const tasks = createTaskStoreService({
    repo,
    workspaceRoot: WORKSPACE_ROOT,
    onChanged: () => undefined
  })
  // 只回一条固定文本；send 内同步推一个增量，模拟真实后端的事件时序。
  const backend: SessionBackend = {
    async create(options) {
      return {
        id: 'fixture-session',
        modelLabel: 'fixture/model',
        sessionFile: null,
        async send() {
          options.onEvent({ type: 'delta', delta: '你好，我是管家。' })
          return '你好，我是管家。'
        },
        async cancel() {},
        async close() {}
      }
    }
  }
  const manager = new ConversationManager({
    repo,
    actions,
    tasks,
    backend,
    workspaceRoot: WORKSPACE_ROOT,
    appBinDir: join(APPS_ROOT, 'bin'),
    emitChat: () => undefined,
    customApps
  })

  try {
    // 真实数据里出问题的那一轮：用户发一句，助手立即回复。
    await manager.send(MAIN_CONVERSATION_ID, '你好')

    let messages = repo.listConversationMessages(MAIN_CONVERSATION_ID)
    const deadline = Date.now() + 3000
    while (
      Date.now() < deadline &&
      !(messages.length === 2 && messages[1]?.status === 'complete')
    ) {
      await new Promise((resolve) => setTimeout(resolve, 20))
      messages = repo.listConversationMessages(MAIN_CONVERSATION_ID)
    }

    record(
      'round-trip-persisted-two-messages',
      messages.length === 2 &&
        messages[0]?.role === 'user' &&
        messages[0]?.text === '你好' &&
        messages[1]?.role === 'assistant',
      `roles=${messages.map((item) => item.role).join(',')} statuses=${messages
        .map((item) => item.status)
        .join(',')}`,
      messages
    )
    record(
      'user-before-assistant',
      messages.length === 2 && messages[0]?.role === 'user' && messages[1]?.role === 'assistant',
      `order=${messages.map((item) => item.role).join(' -> ')}`
    )

    const userAt = messages[0]?.createdAt ?? ''
    const assistantAt = messages[1]?.createdAt ?? ''
    record(
      'assistant-created-at-is-completion-time',
      userAt !== '' &&
        assistantAt !== '' &&
        userAt !== assistantAt &&
        new Date(assistantAt).getTime() > new Date(userAt).getTime(),
      `user=${userAt} assistant=${assistantAt}`,
      { userAt, assistantAt }
    )

    // 渲染层：同一时间戳下按推入顺序稳定排列。
    type Entry = { key: string; at: string; kind: 'message' | 'task' }
    const sameAt = '2026-12-01T12:31:33.114Z'
    const pushed: Entry[] = [
      { key: 'msg:user-1', at: sameAt, kind: 'message' },
      { key: 'msg:assistant-1', at: sameAt, kind: 'message' },
      { key: 'task-event:1', at: sameAt, kind: 'task' },
      { key: 'msg:user-2', at: '2026-12-01T12:31:34.114Z', kind: 'message' }
    ]
    const ordered = sortTimeline(pushed)
    record(
      'timeline-keeps-push-order-on-tied-timestamps',
      ordered.map((item) => item.key).join('|') === pushed.map((item) => item.key).join('|'),
      `sorted=${ordered.map((item) => item.key).join(',')}`,
      { pushed: pushed.map((item) => item.key), sorted: ordered.map((item) => item.key) }
    )
    record(
      'timeline-still-sorts-by-time',
      ordered[ordered.length - 1]?.key === 'msg:user-2',
      `last=${ordered[ordered.length - 1]?.key ?? '(none)'}`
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
    await manager.closeAll().catch(() => undefined)
    await repo.close()
  }
}

void main().catch((error: unknown) => {
  console.error(error)
  process.exitCode = 1
})