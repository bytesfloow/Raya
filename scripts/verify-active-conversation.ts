/**
 * 上次活动会话的回归（BUG-NAV-3）：
 * - 选中任务会话后写入 app_state，重启（重开 SQLite）后仍解析出同一个会话 id；
 * - 只保存可验证的 id：main / 不存在的任务不会被记录；
 * - 任务或成员删除后快照回落到当前团队 Chief；团队也删光时回落到 null；
 * - 0 团队的库重启后仍然是 0 团队 / 当前团队 null / 活动会话 null，启动不抛异常。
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
    const member = team.bots.find((bot) => !bot.isChief)!
    const taskId = 'task-verify-active'
    const conversationId = `task:${taskId}`
    repo.createTask({
      id: taskId,
      organizationId: team.id,
      parentTaskId: null,
      dispatcherKind: 'user',
      dispatcherBotId: null,
      dispatcherName: '用户',
      executorBotId: member.id,
      executorName: member.name,
      title: '被记住的任务会话',
      instructions: '',
      conversationId
    })

    record(
      'unverifiable-conversations-are-ignored',
      recordActiveConversation(repo, 'main') === false &&
        recordActiveConversation(repo, 'task:task-does-not-exist') === false &&
        repo.getAppStateValue(ACTIVE_CONVERSATION_KEY) === null,
      `stored=${repo.getAppStateValue(ACTIVE_CONVERSATION_KEY) ?? '(none)'}`
    )

    const changed = recordActiveConversation(repo, conversationId)
    record(
      'task-conversation-is-persisted',
      changed === true &&
        resolveActiveConversation(repo) === conversationId &&
        (repo.getAppStateValue(ACTIVE_CONVERSATION_KEY) ?? '').includes(taskId),
      `resolved=${resolveActiveConversation(repo)} stored=${repo.getAppStateValue(ACTIVE_CONVERSATION_KEY) ?? '(none)'}`
    )

    // 重启：重开同一个数据库，快照字段应一致。
    await repo.close()
    repo = createOrganizationRepository(DB_PATH)
    await repo.open()
    record(
      'restart-restores-active-conversation',
      resolveActiveConversation(repo) === conversationId,
      `afterRestart=${resolveActiveConversation(repo)} expected=${conversationId}`
    )

    // 会话删除后回落到当前团队 Chief，并写回回落结果。
    repo.deleteTask(taskId)
    const afterTaskDelete = resolveActiveConversation(repo)
    record(
      'deleted-task-falls-back-to-chief',
      afterTaskDelete === `chief:${team.id}` &&
        (repo.getAppStateValue(ACTIVE_CONVERSATION_KEY) ?? '').includes(`chief:${team.id}`),
      `fallback=${String(afterTaskDelete)} stored=${repo.getAppStateValue(ACTIVE_CONVERSATION_KEY) ?? '(none)'}`
    )

    // 成员删除（任务执行者被置空）同样视为会话失效。
    const secondTaskId = 'task-verify-active-second'
    const secondConversation = `task:${secondTaskId}`
    repo.createTask({
      id: secondTaskId,
      organizationId: team.id,
      parentTaskId: null,
      dispatcherKind: 'user',
      dispatcherBotId: null,
      dispatcherName: '用户',
      executorBotId: member.id,
      executorName: member.name,
      title: '成员删除后失效',
      instructions: '',
      conversationId: secondConversation
    })
    recordActiveConversation(repo, secondConversation)
    repo.updateTask(secondTaskId, { status: 'archived' })
    repo.deleteMember({ botId: member.id })
    record(
      'deleted-member-conversation-falls-back',
      resolveActiveConversation(repo) === `chief:${team.id}`,
      `resolved=${String(resolveActiveConversation(repo))}`
    )

    // 团队也删光（含脚本自建的探针团队）：0 团队时当前团队与活动会话都必须是 null，
    // 不能报错，也不能留一个指向已删团队的假 id。
    for (const organization of repo.listOrganizations()) {
      repo.deleteOrganization({ organizationId: organization.id })
    }
    record(
      'no-business-team-falls-back-to-null',
      repo.listOrganizations().length === 0 &&
        repo.getCurrentOrganizationId() === null &&
        resolveActiveConversation(repo) === null,
      `teams=${repo.listOrganizations().length} current=${String(
        repo.getCurrentOrganizationId()
      )} resolved=${String(resolveActiveConversation(repo))}`
    )

    // 强化：0 团队的库重启后依然 0 团队、当前团队 null、活动会话 null，启动不报错。
    await repo.close()
    repo = createOrganizationRepository(DB_PATH)
    const reopenedHealth = await repo.open()
    const reopened = repo.getSnapshotBase()
    record(
      'restart-with-zero-teams-keeps-everything-null',
      reopenedHealth.status === 'ready' &&
        reopened.organizations.length === 0 &&
        reopened.currentOrganizationId === null &&
        reopened.mainBot.isMain === true &&
        resolveActiveConversation(repo) === null,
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