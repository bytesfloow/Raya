/**
 * 确认卡片持久化的服务路径验证：
 * - 空库迁移到 user_version=5，proposals 表存在
 * - 待确认卡写入后重开库仍在，且不会自动 apply
 * - 重启后确认会真正生效；重启后取消不会生效
 * - 再重启后历史卡仍在，不能再次生效
 * - 新对话（clearConversationMessages / clearForConversation）会清掉该会话卡片
 * - 目标已不存在时确认会安全失败并给出中文提示
 * - 既有会话消息不被这次迁移破坏
 */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createOrganizationRepository } from '../src/persistence/index.ts'
import { ProposalService } from '../src/runtime/organization/proposals.ts'

interface CheckResult {
  name: string
  ok: boolean
  detail: string
}

const checks: CheckResult[] = []

function record(name: string, ok: boolean, detail: string): void {
  checks.push({ name, ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}  ${detail}`)
}

async function withRepo(dbPath: string, fn: (repo: ReturnType<typeof createOrganizationRepository>) => Promise<void>) {
  const repo = createOrganizationRepository(dbPath)
  await repo.open()
  try {
    await fn(repo)
  } finally {
    await repo.close()
  }
}

function createService(repo: ReturnType<typeof createOrganizationRepository>) {
  const applied: string[] = []
  const service = new ProposalService(
    repo,
    () => undefined,
    (_payload, affected) => {
      applied.push(affected.join(','))
    }
  )
  return { service, applied }
}

async function main(): Promise<void> {
  const workDir = await mkdtemp(join(tmpdir(), 'raya-proposal-persist-'))
  const dbPath = join(workDir, 'raya.db')
  const legacyPath = join(workDir, 'legacy-v4.db')

  try {
    await withRepo(dbPath, async (repo) => {
      const probe = new DatabaseSync(dbPath, { readOnly: true })
      const versionRow = probe.prepare('PRAGMA user_version').get() as { user_version: number }
      const tables = probe
        .prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")
        .all() as Array<{ name: string }>
      probe.close()
      const tableNames = tables.map((row) => row.name)
      record(
        'migrate-user-version-5',
        Number(versionRow.user_version) === 5,
        `user_version=${versionRow.user_version}`
      )
      record(
        'proposals-table-exists',
        tableNames.includes('proposals') &&
          tableNames.includes('conversations') &&
          tableNames.includes('conversation_messages'),
        `tables=${tableNames.join(',')}`
      )

      repo.upsertConversation({ id: 'main', kind: 'main', organizationId: null })
      repo.upsertConversationMessage('main', {
        id: 'msg-keep-1',
        role: 'user',
        text: 'PERS-KEEP-MAIN',
        status: 'complete',
        createdAt: new Date().toISOString()
      })
    })

    let pendingId = ''
    await withRepo(dbPath, async (repo) => {
      const { service } = createService(repo)
      const proposePromise = service.propose({
        kind: 'create_bot',
        input: {
          name: '验收持久化确认 bot',
          title: '验收',
          responsibilities: '仅用于确认卡片持久化验收，确认后创建。',
          organizationId: null
        }
      })
      const pending = service.getPendingViews()
      record(
        'propose-persists-pending',
        pending.length === 1 && pending[0]?.status === 'pending',
        `pending=${pending.length} title=${pending[0]?.title ?? 'none'}`
      )
      pendingId = pending[0]?.id ?? ''
      const stored = repo.getProposal(pendingId)
      const botsBefore = repo.getSnapshotBase().unassignedBots.filter((bot) => bot.name === '验收持久化确认 bot')
      record(
        'pending-not-applied-before-restart',
        stored?.status === 'pending' && botsBefore.length === 0,
        `dbStatus=${stored?.status ?? 'missing'} bots=${botsBefore.length}`
      )
      // Keep the promise parked; we will confirm after a new service instance.
      void proposePromise.catch(() => undefined)
    })

    await withRepo(dbPath, async (repo) => {
      const { service } = createService(repo)
      const pending = service.getPendingViews()
      const botsBefore = repo.getSnapshotBase().unassignedBots.filter((bot) => bot.name === '验收持久化确认 bot')
      record(
        'restore-pending-without-apply',
        pending.length === 1 &&
          pending[0]?.id === pendingId &&
          pending[0]?.status === 'pending' &&
          pending[0]?.title.includes('验收持久化确认 bot') &&
          botsBefore.length === 0,
        `id=${pending[0]?.id ?? 'none'} bots=${botsBefore.length}`
      )

      const confirmed = await service.confirm(pendingId)
      const botsAfter = repo.getSnapshotBase().unassignedBots.filter((bot) => bot.name === '验收持久化确认 bot')
      record(
        'confirm-after-restore-applies',
        confirmed.status === 'applied' && botsAfter.length === 1,
        `status=${confirmed.status} botId=${botsAfter[0]?.id ?? 'none'} text=${confirmed.resultText ?? ''}`
      )
    })

    let rejectId = ''
    const rejectName = '验收持久化取消 bot'
    await withRepo(dbPath, async (repo) => {
      const { service } = createService(repo)
      const proposePromise = service.propose({
        kind: 'create_bot',
        input: {
          name: rejectName,
          title: '验收',
          responsibilities: '仅用于确认卡片取消路径验收。',
          organizationId: null
        }
      })
      rejectId = service.getPendingViews()[0]?.id ?? ''
      void proposePromise.catch(() => undefined)
      record('second-pending-created', Boolean(rejectId), `id=${rejectId || 'none'}`)
    })

    await withRepo(dbPath, async (repo) => {
      const { service } = createService(repo)
      const pending = service.getPendingViews()
      record(
        'restore-second-pending',
        pending.length === 1 && pending[0]?.id === rejectId,
        `id=${pending[0]?.id ?? 'none'}`
      )
      const rejected = await service.reject(rejectId)
      const bots = repo.getSnapshotBase().unassignedBots.filter((bot) => bot.name === rejectName)
      record(
        'reject-after-restore-does-not-apply',
        rejected.status === 'rejected' && bots.length === 0,
        `status=${rejected.status} bots=${bots.length}`
      )
    })

    await withRepo(dbPath, async (repo) => {
      const { service } = createService(repo)
      const pending = service.getPendingViews()
      const recent = service.getRecentViews()
      const applied = recent.find((item) => item.id === pendingId)
      const rejected = recent.find((item) => item.id === rejectId)
      record(
        'history-survives-another-restart',
        pending.length === 0 &&
          applied?.status === 'applied' &&
          rejected?.status === 'rejected',
        `pending=${pending.length} applied=${applied?.status ?? 'missing'} rejected=${rejected?.status ?? 'missing'}`
      )

      let confirmAgainError = ''
      try {
        await service.confirm(pendingId)
      } catch (error) {
        confirmAgainError = error instanceof Error ? error.message : String(error)
      }
      const bots = repo.getSnapshotBase().unassignedBots.filter((bot) => bot.name === '验收持久化确认 bot')
      record(
        'history-cannot-reapply',
        confirmAgainError.includes('不存在') && bots.length === 1,
        `error=${confirmAgainError || 'none'} bots=${bots.length}`
      )

      const messages = repo.listConversationMessages('main')
      record(
        'conversation-messages-intact',
        messages.length === 1 && messages[0]?.text === 'PERS-KEEP-MAIN',
        `count=${messages.length} text=${messages[0]?.text ?? 'none'}`
      )
    })

    await withRepo(dbPath, async (repo) => {
      const { service } = createService(repo)
      const bot = repo.getSnapshotBase().unassignedBots.find((item) => item.name === '验收持久化确认 bot')
      if (!bot) throw new Error('验收确认 bot 丢失，无法测试过期确认')
      const proposePromise = service.propose({
        kind: 'delete_bot',
        input: { botId: bot.id, reason: '过期目标验收' }
      })
      const staleId = service.getPendingViews()[0]?.id ?? ''
      void proposePromise.catch(() => undefined)
      repo.deleteBot({ botId: bot.id })
      const failed = await service.confirm(staleId)
      record(
        'stale-target-fails-safely',
        failed.status === 'failed' &&
          Boolean(failed.resultText && /不存在|未生效|失败/.test(failed.resultText)) &&
          !repo.getBot(bot.id),
        `status=${failed.status} text=${failed.resultText ?? ''}`
      )
    })

    await withRepo(dbPath, async (repo) => {
      const { service } = createService(repo)
      const before = repo.listProposals('main')
      record('clear-has-cards-before', before.length > 0, `count=${before.length}`)
      service.clearForConversation('main')
      repo.clearConversationMessages('main')
      const afterCards = repo.listProposals('main')
      const afterMessages = repo.listConversationMessages('main')
      const pending = service.getPendingViews()
      const recent = service.getRecentViews().filter((item) => item.conversationId === 'main')
      record(
        'new-conversation-clears-cards-and-messages',
        afterCards.length === 0 && afterMessages.length === 0 && pending.length === 0 && recent.length === 0,
        `cards=${afterCards.length} messages=${afterMessages.length} pending=${pending.length} recent=${recent.length}`
      )
    })

    // v4 升级到 v5：保留会话消息，并补上 proposals 表。
    const legacy = new DatabaseSync(legacyPath)
    legacy.exec('PRAGMA user_version = 4;')
    legacy.close()
    const seed = createOrganizationRepository(legacyPath)
    await seed.open()
    seed.upsertConversation({ id: 'main', kind: 'main', organizationId: null })
    seed.upsertConversationMessage('main', {
      id: 'msg-legacy',
      role: 'user',
      text: 'LEGACY-MAIN-MESSAGE',
      status: 'complete',
      createdAt: new Date().toISOString()
    })
    await seed.close()

    const upgraded = createOrganizationRepository(legacyPath)
    await upgraded.open()
    const upgradedDb = new DatabaseSync(legacyPath, { readOnly: true })
    const upgradedVersion = upgradedDb.prepare('PRAGMA user_version').get() as { user_version: number }
    const hasProposals = upgradedDb
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='proposals'")
      .get() as { name: string } | undefined
    upgradedDb.close()
    const legacyMessages = upgraded.listConversationMessages('main')
    record(
      'upgrade-v4-to-v5-keeps-messages',
      Number(upgradedVersion.user_version) === 5 &&
        Boolean(hasProposals) &&
        legacyMessages.length === 1 &&
        legacyMessages[0]?.text === 'LEGACY-MAIN-MESSAGE',
      `user_version=${upgradedVersion.user_version} messages=${legacyMessages[0]?.text ?? 'none'}`
    )
    await upgraded.close()
  } finally {
    await rm(workDir, { recursive: true, force: true }).catch(() => undefined)
  }

  const failed = checks.filter((item) => !item.ok)
  console.log('')
  console.log(`${checks.length - failed.length}/${checks.length} passed`)
  if (failed.length > 0) {
    process.exitCode = 1
  }
}

void main().catch((error: unknown) => {
  console.error(error)
  process.exitCode = 1
})
