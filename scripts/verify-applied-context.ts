/**
 * FIX-4 回归：变更 applied 的结果必须真正回到 Main 的模型上下文，不能只画在界面上。
 *
 * 旧路径只把「已删除…」追加成一条可见消息，没有写进 PI 会话上下文；下一轮模型
 * 看不到它，就会沿用旧的失败汇报说「没成功、数据没变」。
 *
 * 场景（不启动 Electron、不调用真实模型）：
 * 1. 组织管理员对成员 delete_member 出卡 → 用户确认 → 数据真的删除；
 * 2. Main 会话收到系统回执；此时 Main 还没有底层会话，回执先排队；
 * 3. Main 下一次发言创建会话后，回执被补进模型上下文（appendContext）；
 * 4. 回执同时保留在 Main 的可见消息里，重启后仍可读。
 *
 * 运行：
 *   npx esbuild scripts/verify-applied-context.ts --bundle --platform=node --format=esm \
 *     --external:@earendil-works/pi-coding-agent \
 *     --outfile=tmp/verify-applied-context/verify-applied-context.mjs
 *   node tmp/verify-applied-context/verify-applied-context.mjs
 */
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createOrganizationRepository } from '../src/persistence/index.ts'
import { ProposalService } from '../src/runtime/organization/proposals.ts'
import { createTaskStoreService } from '../src/runtime/tasks/store.ts'
import { ConversationManager } from '../src/runtime/chat/manager.ts'
import { CustomAppService } from '../src/runtime/apps/custom.ts'
import { MAIN_CONVERSATION_ID } from '../src/shared/chat.ts'
import type { SessionBackend, SessionCreateOptions } from '../src/runtime/chat/backend.ts'

const OUTPUT_DIR = join(process.cwd(), 'tmp', 'verify-applied-context')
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
async function waitFor<T>(read: () => T | null | undefined, timeoutMs = 3000): Promise<T | null> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const value = read()
    if (value) return value
    await sleep(10)
  }
  return read() ?? null
}

async function main(): Promise<void> {
  await rm(WORK_DIR, { recursive: true, force: true })
  await mkdir(WORKSPACE_ROOT, { recursive: true })
  await mkdir(APPS_ROOT, { recursive: true })
  process.env.RAYA_DB_PATH = DB_PATH
  process.env.RAYA_APPS_DIR = APPS_ROOT

  const repo = createOrganizationRepository(DB_PATH)
  await repo.open()
  const customApps = new CustomAppService(APPS_ROOT)
  await customApps.ensureRoot()

  const contexts: string[] = []
  const sends: string[] = []
  const backend: SessionBackend = {
    async create(_options: SessionCreateOptions) {
      return {
        id: 'fixture-main',
        modelLabel: 'fixture/model',
        sessionFile: null,
        async send(text: string) {
          sends.push(text)
          return '好的'
        },
        async cancel() {},
        async close() {},
        appendContext(text: string) {
          contexts.push(text)
        }
      }
    }
  }

  let manager: ConversationManager | null = null
  const proposals = new ProposalService(
    repo,
    () => undefined,
    (payload, applied) => manager?.handleProposalApplied(payload, applied),
    undefined,
    customApps
  )
  manager = new ConversationManager({
    repo,
    proposals,
    tasks: createTaskStoreService({
      repo,
      workspaceRoot: WORKSPACE_ROOT,
      onChanged: () => undefined
    }),
    backend,
    workspaceRoot: WORKSPACE_ROOT,
    appsRoot: APPS_ROOT,
    emitChat: () => undefined,
    customApps
  })

  try {
    const team = repo.createOrganization({
      name: '已生效回执验收团队',
      description: 'FIX-4',
      newChief: { name: '回执首席', title: '总指挥', responsibilities: '协调' },
      newMembers: [{ name: '待删成员', title: '执行', responsibilities: '执行' }]
    })
    const member = team.bots.find((bot) => bot.name === '待删成员')!

    /* ---------------- 1. 出卡 → 确认：数据真的删除 ---------------- */
    const pending = proposals.propose(
      { kind: 'delete_member', input: { botId: member.id, reason: 'FIX-4 回归' } },
      undefined,
      MAIN_CONVERSATION_ID
    )
    const view = await waitFor(() => proposals.getPendingViews()[0])
    record('delete-member-card-created', Boolean(view), `proposalId=${view?.id ?? '(none)'}`)
    const confirmed = await proposals.confirm(view!.id)
    record(
      'delete-member-really-applied',
      confirmed.status === 'applied' &&
        repo.getOrganization(team.id)?.bots.every((bot) => bot.id !== member.id) === true,
      `status=${confirmed.status} result=${confirmed.resultText ?? ''}`
    )
    // propose 的 Promise 由确认收口；不 await 的话这里吞掉即可。
    void pending.catch(() => undefined)

    /* ---------------- 2. 回执出现在 Main 可见消息里 ---------------- */
    let notice: { role: string; text: string } | null = null
    let visible = await manager.getState(MAIN_CONVERSATION_ID)
    const noticeDeadline = Date.now() + 3000
    while (Date.now() < noticeDeadline) {
      visible = await manager.getState(MAIN_CONVERSATION_ID)
      notice =
        visible.messages.find(
          (message) => message.role === 'system' && message.text.includes('删除成员')
        ) ?? null
      if (notice) break
      await sleep(10)
    }
    record(
      'applied-notice-is-visible-in-main',
      Boolean(notice),
      `last=${visible.messages.at(-1)?.role}:${visible.messages.at(-1)?.text ?? ''}`
    )

    /* ---------------- 3. 下一轮发言：回执进入模型上下文，且不额外生成 ---------------- */
    await manager.send(MAIN_CONVERSATION_ID, '刚才那次删除成功了吗？')
    const injected = await waitFor(() =>
      contexts.find((text) => text.includes('删除成员') && text.includes('已从'))
    )
    record(
      'applied-notice-is-injected-into-model-context',
      Boolean(injected),
      `contexts=${contexts.length} injected=${injected ?? '(none)'}`
    )
    record(
      'notice-does-not-trigger-an-extra-model-turn',
      sends.length === 1,
      `sends=${sends.length}`
    )
    const stateAfter = await manager.getState(MAIN_CONVERSATION_ID)
    record(
      'visible-history-keeps-the-applied-notice',
      stateAfter.messages.some(
        (message) =>
          message.role === 'system' &&
          message.text.includes('删除成员') &&
          message.text.includes('已从')
      ),
      `roles=${stateAfter.messages.map((message) => message.role).join(',')}`
    )
    record(
      'turn-finished-normally',
      stateAfter.phase === 'ready' && stateAfter.messages.at(-1)?.text === '好的',
      `phase=${stateAfter.phase} last=${stateAfter.messages.at(-1)?.role}:${stateAfter.messages.at(-1)?.status}`
    )
  } finally {
    // appendNotice 是 fire-and-forget：给其它会话的回执一点落地时间，再关库。
    await sleep(100)
    await manager.closeAll().catch(() => undefined)
    await repo.close()
  }

  const passed = checks.filter((check) => check.ok).length
  const failed = checks.length - passed
  await writeFile(
    join(OUTPUT_DIR, 'verification.json'),
    JSON.stringify({ checks, evidence, contexts, sends }, null, 2),
    'utf8'
  )
  console.log(`\nSUMMARY total=${checks.length} passed=${passed} failed=${failed}`)
  if (failed > 0) process.exitCode = 1
}

await main()