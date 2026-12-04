/**
 * 上次活动会话的回归（BUG-NAV-3）：
 * - 系统管家会话与业务团队的 Chief 会话会被记住，重启（重开 SQLite）后仍解析出同一个会话 id；
 * - 只保存可验证的 id：任务会话（只读弹窗）不会被记录；
 * - 团队删除后快照回落到当前团队 Chief；团队也删光时回落到 null；
 * - 0 团队的库重启后仍然是 0 团队 / 当前团队 null，启动不抛异常。
 *
 * 不启动 Electron、不调用真实模型、不读 AppData：
 * 使用项目内 tmp/verify-active-conversation/runtime-tmp 下的隔离 SQLite。
 * 这里直接调用 runtime 构建快照时用的同一个解析函数。
 *
 * 运行：
 *   npx esbuild scripts/verify-active-conversation.ts --bundle --platform=node --format=esm \
 *     --outfile=tmp/verify-active-conversation/verify-active-conversation.mjs
 *   node tmp/verify-active-conversation/verify-active-conversation.mjs
 */
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createOrganizationRepository } from '../src/persistence/index.ts'
import {
  ACTIVE_CONVERSATION_KEY,
  recordActiveConversation,
  resolveActiveConversation
} from '../src/runtime/navigation/active-conversation.ts'
import { MAIN_CONVERSATION_ID } from '../src/shared/chat.ts'

const OUTPUT_DIR = join(process.cwd(), 'tmp', 'verify-active-conversation')
const WORK_DIR = join(OUTPUT_DIR, 'runtime-tmp')
const DB_PATH = join(WORK_DIR, 'raya.db')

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

  let repo = createOrganizationRepository(DB_PATH)
  await repo.open()

  try {
    const team = repo.createOrganization({
      name: '活动会话验收团队',
      description: '回归：重启恢复上次会话',
      newChief: { name: '会话首席', title: '总指挥', responsibilities: '协调' },
      newMembers: [{ name: '会话执行', title: '执行', responsibilities: '执行任务' }]
    })
    const chiefConversation = `chief:${team.id}`

    record(
      'task-conversations-are-ignored',
      recordActiveConversation(repo, 'task:task-does-not-exist') === false &&
        repo.getAppStateValue(ACTIVE_CONVERSATION_KEY) === null,
      `stored=${repo.getAppStateValue(ACTIVE_CONVERSATION_KEY) ?? '(none)'}`
    )

    // 系统管家会话永远存在：可以被记住，重启后回到它。
    const mainChanged = recordActiveConversation(repo, MAIN_CONVERSATION_ID)
    record(
      'main-conversation-is-persisted',
      mainChanged === true && resolveActiveConversation(repo) === MAIN_CONVERSATION_ID,
      `changed=${mainChanged} resolved=${String(resolveActiveConversation(repo))}`
    )

    const changed = recordActiveConversation(repo, chiefConversation)
    record(
      'chief-conversation-is-persisted',
      changed === true &&
        resolveActiveConversation(repo) === chiefConversation &&
        (repo.getAppStateValue(ACTIVE_CONVERSATION_KEY) ?? '').includes(chiefConversation),
      `resolved=${String(resolveActiveConversation(repo))} stored=${
        repo.getAppStateValue(ACTIVE_CONVERSATION_KEY) ?? '(none)'
      }`
    )

    // 重启：重开同一个数据库，快照字段应一致。
    await repo.close()
    repo = createOrganizationRepository(DB_PATH)
    await repo.open()
    record(
      'restart-restores-active-conversation',
      resolveActiveConversation(repo) === chiefConversation,
      `afterRestart=${String(resolveActiveConversation(repo))} expected=${chiefConversation}`
    )

    // 团队删除后回落到当前团队 Chief；当前团队也没了就回落成 null，并写回回落结果。
    repo.deleteOrganization({ organizationId: team.id })
    record(
      'deleted-team-falls-back-to-null',
      repo.listOrganizations().length === 0 && resolveActiveConversation(repo) === null,
      `teams=${repo.listOrganizations().length} resolved=${String(resolveActiveConversation(repo))}`
    )

    // 0 团队时系统管家会话仍然可记：重启后回到系统管家，而不是 null。
    recordActiveConversation(repo, MAIN_CONVERSATION_ID)
    await repo.close()
    repo = createOrganizationRepository(DB_PATH)
    await repo.open()
    const reopenedHealth = await repo.open()
    const reopened = repo.getSnapshotBase()
    record(
      'restart-with-zero-teams-restores-main',
      reopenedHealth.status === 'ready' &&
        reopened.organizations.length === 0 &&
        reopened.currentOrganizationId === null &&
        reopened.mainBot.isMain === true &&
        resolveActiveConversation(repo) === MAIN_CONVERSATION_ID,
      `status=${reopenedHealth.status} teams=${reopened.organizations.length} ` +
        `current=${String(reopened.currentOrganizationId)} ` +
        `resolved=${String(resolveActiveConversation(repo))}`
    )

    await writeFile(
      join(OUTPUT_DIR, 'verification.json'),
      JSON.stringify(
        {
          verdict: checks.every((check) => check.ok) ? 'pass' : 'fail',
          generatedAt: new Date().toISOString(),
          checks,
          evidence,
          isolation: { databasePath: DB_PATH }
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
    await repo.close()
  }
}

void main().catch((error: unknown) => {
  console.error(error)
  process.exitCode = 1
})
