/**
 * BUG-STAB-3 回归：生成中被强杀后，尾部孤立的用户消息要有可见的“上次生成被中断”提示。
 *
 * 场景（不启动 Electron、不调用真实模型）：
 * 1. 正常一轮（user + assistant）→ 加载时不得补提示（避免误判每条用户消息）；
 * 2. 模拟强杀：只落库用户消息 → 重启加载后补一条 system 提示，且落库；
 * 3. 再重启一次 → 不重复补（幂等）；
 * 4. 用户消息后面夹着系统回执再被强杀 → 仍然只补一次；
 * 5. 提示文本可读，且不影响后续继续发送。
 *
 * 运行：
 *   npx esbuild scripts/verify-interrupted-turn.ts --bundle --platform=node --format=esm \
 *     --outfile=tmp/verify-interrupted-turn/verify-interrupted-turn.mjs
 *   node tmp/verify-interrupted-turn/verify-interrupted-turn.mjs
 */
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createOrganizationRepository } from '../src/persistence/index.ts'
import { SystemActionService } from '../src/runtime/organization/actions.ts'
import { createTaskStoreService } from '../src/runtime/tasks/store.ts'
import { ConversationManager } from '../src/runtime/chat/manager.ts'
import { CustomAppService } from '../src/runtime/apps/custom.ts'
import {
  INTERRUPTED_TURN_NOTICE_ID_PREFIX,
  INTERRUPTED_TURN_NOTICE_TEXT
} from '../src/runtime/chat/interrupted.ts'
import { MAIN_CONVERSATION_ID, type ChatMessage } from '../src/shared/chat.ts'
import type { SessionBackend } from '../src/runtime/chat/backend.ts'

const OUTPUT_DIR = join(process.cwd(), 'tmp', 'verify-interrupted-turn')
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
function record(name: string, ok: boolean, detail: string): void {
  checks.push({ name, ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}: ${detail}`)
}

function nowIso(): string {
  return new Date().toISOString()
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

  const makeManager = (): ConversationManager => {
    const actions = new SystemActionService(repo, () => undefined, () => undefined, undefined, customApps)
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
      tasks,
      backend,
      workspaceRoot: WORKSPACE_ROOT,
    appBinDir: join(APPS_ROOT, 'bin'),
      emitChat: () => undefined,
      customApps
    })
  }

  /** 模拟上一轮生成被强杀：用户消息已落库，助手那条永远没写。 */
  const persistUserOnly = (text: string): ChatMessage => {
    const message: ChatMessage = {
      id: `user-${text.length}-${Date.now()}`,
      role: 'user',
      text,
      status: 'complete',
      createdAt: nowIso()
    }
    repo.upsertConversation({ id: MAIN_CONVERSATION_ID, kind: 'main', organizationId: null })
    repo.upsertConversationMessage(MAIN_CONVERSATION_ID, message)
    return message
  }

  const notices = (messages: ChatMessage[]): ChatMessage[] =>
    messages.filter(
      (message) =>
        message.role === 'system' && message.id.startsWith(INTERRUPTED_TURN_NOTICE_ID_PREFIX)
    )

  try {
    /* ---------------- 1. 完整一轮：不得误判 ---------------- */
    repo.upsertConversation({ id: MAIN_CONVERSATION_ID, kind: 'main', organizationId: null })
    repo.upsertConversationMessage(MAIN_CONVERSATION_ID, {
      id: 'user-normal-1',
      role: 'user',
      text: '正常的第一轮提问',
      status: 'complete',
      createdAt: nowIso()
    })
    repo.upsertConversationMessage(MAIN_CONVERSATION_ID, {
      id: 'assistant-normal-1',
      role: 'assistant',
      text: '正常的回答',
      status: 'complete',
      createdAt: nowIso()
    })

    const afterNormal = await makeManager().getState(MAIN_CONVERSATION_ID)
    record(
      'complete-turn-gets-no-interruption-notice',
      notices(afterNormal.messages).length === 0 && afterNormal.messages.length === 2,
      `messages=${afterNormal.messages.map((message) => message.role).join('>')}`
    )

    /* ---------------- 2. 尾部孤立用户消息：补一条提示 ---------------- */
    const orphan = persistUserOnly('请用大约 800 字详细介绍你自己')
    const afterCrash = await makeManager().getState(MAIN_CONVERSATION_ID)
    const crashNotices = notices(afterCrash.messages)
    record(
      'orphan-user-message-gets-interruption-notice',
      crashNotices.length === 1 &&
        crashNotices[0]?.text === INTERRUPTED_TURN_NOTICE_TEXT &&
        afterCrash.messages[afterCrash.messages.length - 1]?.id === crashNotices[0]?.id,
      `notices=${crashNotices.length} tail=${afterCrash.messages[afterCrash.messages.length - 1]?.role} text=${crashNotices[0]?.text ?? '(none)'}`
    )
    record(
      'interruption-notice-is-visible-and-persisted',
      crashNotices.length === 1 &&
        crashNotices[0].text.includes('上次生成被中断') &&
        repo
          .listConversationMessages(MAIN_CONVERSATION_ID)
          .some((message) => message.id === crashNotices[0].id),
      `persisted=${repo
        .listConversationMessages(MAIN_CONVERSATION_ID)
        .filter((message) => message.role === 'system')
        .map((message) => message.id)
        .join(',')}`
    )
    record(
      'orphan-user-message-is-kept',
      afterCrash.messages.some((message) => message.id === orphan.id),
      `ids=${afterCrash.messages.map((message) => message.id).join(',')}`
    )

    /* ---------------- 3. 再重启：不重复 ---------------- */
    const afterSecondLoad = await makeManager().getState(MAIN_CONVERSATION_ID)
    record(
      'interruption-notice-is-idempotent',
      notices(afterSecondLoad.messages).length === 1,
      `notices=${notices(afterSecondLoad.messages).length}`
    )

    /* ---------------- 4. 用户消息后面夹着系统回执 ---------------- */
    const orphanAgain = persistUserOnly('第三轮提问')
    repo.upsertConversationMessage(MAIN_CONVERSATION_ID, {
      id: 'system-report-receipt',
      role: 'system',
      text: '【任务汇报】执行者已完成任务。',
      status: 'complete',
      createdAt: nowIso()
    })
    const afterMixed = await makeManager().getState(MAIN_CONVERSATION_ID)
    const mixedNotices = notices(afterMixed.messages)
    record(
      'interruption-notice-survives-trailing-system-message',
      mixedNotices.length === 2,
      `notices=${mixedNotices.length} tailIds=${afterMixed.messages.slice(-2).map((message) => message.id).join(',')}`
    )
    record(
      'second-orphan-is-marked-only-once',
      (() => {
        const ids = mixedNotices.map((message) => message.id)
        return new Set(ids).size === ids.length && ids.includes(`${INTERRUPTED_TURN_NOTICE_ID_PREFIX}${orphanAgain.id}`)
      })(),
      `ids=${mixedNotices.map((message) => message.id).join(',')}`
    )
    const afterThirdLoad = await makeManager().getState(MAIN_CONVERSATION_ID)
    record(
      'no-duplicate-after-more-restarts',
      notices(afterThirdLoad.messages).length === 2,
      `notices=${notices(afterThirdLoad.messages).length}`
    )

    /* ---------------- 5. 提示之后仍可继续发送 ---------------- */
    const manager = makeManager()
    await manager.send(MAIN_CONVERSATION_ID, '继续')
    const deadline = Date.now() + 3000
    let lastRoles = ''
    while (Date.now() < deadline) {
      const messages = repo.listConversationMessages(MAIN_CONVERSATION_ID)
      lastRoles = messages.slice(-2).map((message) => `${message.role}:${message.status}`).join('>')
      if (messages[messages.length - 1]?.role === 'assistant' && messages[messages.length - 1]?.status === 'complete') {
        break
      }
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
    record(
      'can-continue-after-interruption',
      lastRoles === 'user:complete>assistant:complete',
      `last=${lastRoles}`
    )
  } finally {
    await repo.close()
  }

  const passed = checks.filter((check) => check.ok).length
  const failed = checks.length - passed
  await writeFile(
    join(OUTPUT_DIR, 'verification.json'),
    JSON.stringify({ checks, noticeText: INTERRUPTED_TURN_NOTICE_TEXT }, null, 2),
    'utf8'
  )
  console.log(`\nSUMMARY total=${checks.length} passed=${passed} failed=${failed}`)
  if (failed > 0) process.exitCode = 1
}

await main()