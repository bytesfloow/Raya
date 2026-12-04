/**
 * 聊天错误分类回归（BUG-CHAT-2 / BUG-SET-2）：
 * - 凭证 / 认证失败单独成类（auth_failed），文案点名供应商并给出「设置 → 供应商」的恢复路径；
 * - 认证错误不会落进「模型返回了空回复」；
 * - 空回复保留自己的分类（empty_reply）；
 * - 文案不泄露密钥（sk-... / Bearer / 长 token 一律隐去）。
 *
 * 不启动 Electron、不调用真实模型、不读 AppData：
 * 使用项目内 tmp/verify-chat-errors/runtime-tmp 下的隔离 SQLite 与 workspace。
 *
 * 运行：
 *   npx esbuild scripts/verify-chat-errors.ts --bundle --platform=node --format=esm \
 *     --outfile=tmp/verify-chat-errors/verify-chat-errors.mjs
 *   node tmp/verify-chat-errors/verify-chat-errors.mjs
 */
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createOrganizationRepository } from '../src/persistence/index.ts'
import { SystemActionService } from '../src/runtime/organization/actions.ts'
import { createTaskStoreService } from '../src/runtime/tasks/store.ts'
import { ConversationManager } from '../src/runtime/chat/manager.ts'
import { CustomAppService } from '../src/runtime/apps/custom.ts'
import { ProviderFailure, classifySessionError, redactSensitive } from '../src/runtime/chat/errors.ts'
import { MAIN_CONVERSATION_ID, type ChatEvent, type ChatSessionState } from '../src/shared/chat.ts'
import type { SessionBackend, SessionBackendEvent } from '../src/runtime/chat/backend.ts'

const OUTPUT_DIR = join(process.cwd(), 'tmp', 'verify-chat-errors')
const WORK_DIR = join(OUTPUT_DIR, 'runtime-tmp')
const DB_PATH = join(WORK_DIR, 'raya.db')
const WORKSPACE_ROOT = join(WORK_DIR, 'workspaces')
const APPS_ROOT = join(WORK_DIR, 'apps')
const PROVIDER_LABEL = 'opencode-go/deepseek-v4.1-flash'
const LEAKY_KEY = 'sk-live-abcdefghijklmnopqrstuvwx'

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
  const actions = new SystemActionService(repo, () => undefined, () => undefined, undefined, customApps)
  const tasks = createTaskStoreService({
    repo,
    workspaceRoot: WORKSPACE_ROOT,
    onChanged: () => undefined
  })

  type ReplyMode = 'auth' | 'empty' | 'rate' | 'ok'
  let mode: ReplyMode = 'auth'
  const backend: SessionBackend = {
    async create() {
      return {
        id: 'fixture-session',
        modelLabel: PROVIDER_LABEL,
        sessionFile: null,
        async send(_text: string) {
          if (mode === 'auth') {
            // 真实 SDK 的表现：prompt() 正常返回，但没有文字，只留下 provider 错误。
            throw new ProviderFailure(
              `401 Unauthorized: invalid api key ${LEAKY_KEY}`,
              PROVIDER_LABEL
            )
          }
          if (mode === 'empty') return ''
          if (mode === 'rate') throw new Error('429 Too Many Requests')
          return '收到。'
        },
        async cancel() {},
        async close() {}
      }
    }
  }

  const states: ChatSessionState[] = []
  const chatEvents: ChatEvent[] = []
  const manager = new ConversationManager({
    repo,
    actions,
    tasks,
    backend,
    workspaceRoot: WORKSPACE_ROOT,
    appBinDir: join(APPS_ROOT, 'bin'),
    emitChat: (event) => {
      chatEvents.push(event)
      if (event.type === 'state' && event.state.conversationId === MAIN_CONVERSATION_ID) {
        states.push(event.state)
      }
    },
    customApps
  })

  async function sendAndSettle(conversationId: string, nextMode: ReplyMode): Promise<ChatSessionState> {
    mode = nextMode
    const startedAt = states.length
    await manager.send(conversationId, '只回复两个字：收到')
    const deadline = Date.now() + 3000
    while (Date.now() < deadline) {
      const latest = states[states.length - 1]
      if (
        latest &&
        states.length > startedAt &&
        latest.phase !== 'streaming' &&
        latest.phase !== 'starting' &&
        latest.phase !== 'cancelling'
      ) {
        return latest
      }
      await sleep(20)
    }
    throw new Error('会话没有在预期时间内结束。')
  }

  try {
    /* -------- 1. 错误密钥：认证类错误，点名供应商，不泄露密钥 -------- */
    const auth = await sendAndSettle(MAIN_CONVERSATION_ID, 'auth')
    record(
      'auth-failure-has-its-own-code',
      auth.phase === 'error' && auth.errorCode === 'auth_failed',
      `phase=${auth.phase} errorCode=${String(auth.errorCode)}`
    )
    record(
      'auth-failure-names-provider-and-recovery',
      Boolean(auth.error) &&
        (auth.error ?? '').includes('opencode-go') &&
        /密钥|认证/.test(auth.error ?? '') &&
        (auth.error ?? '').includes('设置 → 供应商'),
      `error=${auth.error ?? '(none)'}`
    )
    record(
      'auth-failure-is-not-empty-reply',
      !(auth.error ?? '').includes('空回复'),
      `error=${auth.error ?? '(none)'}`
    )
    record(
      'auth-failure-does-not-leak-key',
      !(auth.error ?? '').includes(LEAKY_KEY) &&
        (auth.error ?? '').includes('[已隐去]') &&
        !JSON.stringify(chatEvents).includes(LEAKY_KEY),
      `error=${auth.error ?? '(none)'}`
    )
    const persistedError = repo
      .listConversationMessages(MAIN_CONVERSATION_ID)
      .filter((message) => message.status === 'error')
      .map((message) => message.text)
      .join(' | ')
    record(
      'auth-failure-persisted-without-key',
      persistedError.includes('密钥或认证不可用') && !persistedError.includes(LEAKY_KEY),
      `persisted=${persistedError}`
    )

    /* -------- 2. 空回复：保留原分类，不抢占认证 -------- */
    const empty = await sendAndSettle(MAIN_CONVERSATION_ID, 'empty')
    record(
      'empty-reply-keeps-its-own-code',
      empty.phase === 'error' &&
        empty.errorCode === 'empty_reply' &&
        (empty.error ?? '').startsWith('模型返回了空回复'),
      `phase=${empty.phase} errorCode=${String(empty.errorCode)}`
    )

    /* -------- 3. 限流单独成类 -------- */
    const rate = await sendAndSettle(MAIN_CONVERSATION_ID, 'rate')
    record(
      'rate-limit-has-its-own-code',
      rate.errorCode === 'rate_limited' && /429/.test(rate.error ?? ''),
      `errorCode=${String(rate.errorCode)} error=${rate.error ?? '(none)'}`
    )

    /* -------- 4. 恢复正常：错误码清空 -------- */
    const ok = await sendAndSettle(MAIN_CONVERSATION_ID, 'ok')
    record(
      'success-clears-error-code',
      ok.phase === 'ready' && ok.error === null && ok.errorCode === null,
      `phase=${ok.phase} error=${String(ok.error)} errorCode=${String(ok.errorCode)}`
    )

    /* -------- 5. 纯分类函数的边界 -------- */
    const noProvider = classifySessionError(new Error('forbidden'))
    record(
      'permission-error-classified-as-auth',
      noProvider.code === 'auth_failed' && /权限|认证/.test(noProvider.message),
      `code=${noProvider.code} message=${noProvider.message}`
    )
    const redacted = redactSensitive(`invalid api key ${LEAKY_KEY} Bearer abcdefghijklmnopqrstuvwxyz012345`)
    record(
      'redact-hides-keys-and-tokens',
      !redacted.includes(LEAKY_KEY) && !redacted.includes('abcdefghijklmnopqrstuvwxyz012345'),
      `redacted=${redacted}`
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