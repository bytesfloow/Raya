/**
 * 角色模板与分层提示词验收：不启动 Electron、不调用真实模型。
 *
 * 覆盖：
 * - 旧库（user_version=10）迁移到角色模板表与 bots.prompt_profile_id；
 * - 模板 CRUD、名称唯一、适用角色守卫；
 * - 成员分配模板后，Chief / 任务提示词包含 profile section；
 * - 修改 / 删除模板会让使用它的成员进入重建集合。
 *
 * 运行：
 *   npx esbuild scripts/verify-prompt-profiles.ts --bundle --platform=node \
 *     --format=esm --external:node:sqlite \
 *     --outfile=tmp/verify-prompt-profiles.mjs
 *   node tmp/verify-prompt-profiles.mjs
 */
import assert from 'node:assert/strict'
import { mkdir, rm } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createOrganizationRepository } from '../src/persistence/index.ts'
import { initializeDatabase, SCHEMA_VERSION } from '../src/persistence/schema.ts'
import { buildChiefPrompt, buildTaskPrompt } from '../src/runtime/prompts/build.ts'
import { SystemActionService } from '../src/runtime/organization/actions.ts'
import type { TaskRecord } from '../src/shared/organization.ts'

const BASE = resolve(process.cwd(), 'tmp/verify-prompt-profiles/run')
const DB_PATH = join(BASE, 'raya.db')

let passed = 0
let failed = 0

function ok(name: string, condition: boolean, detail = ''): void {
  if (condition) {
    passed += 1
    console.log(`PASS ${name}${detail ? ` · ${detail}` : ''}`)
    return
  }
  failed += 1
  console.error(`FAIL ${name}${detail ? ` · ${detail}` : ''}`)
}

function verifyMigration(): void {
  const db = new DatabaseSync(':memory:')
  db.exec(`
    CREATE TABLE bots (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      initials TEXT NOT NULL,
      title TEXT NOT NULL DEFAULT '',
      responsibilities TEXT NOT NULL DEFAULT '',
      system_prompt TEXT NOT NULL DEFAULT '',
      organization_id TEXT,
      is_chief INTEGER NOT NULL DEFAULT 0,
      is_main INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    PRAGMA user_version = 10;
  `)
  initializeDatabase(db, ':memory:')

  const version = (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version
  const columns = db.prepare('PRAGMA table_info(bots)').all() as Array<{ name: string }>
  const tables = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
    .all() as Array<{ name: string }>
  const main = db.prepare('SELECT * FROM bots WHERE is_main = 1').get() as {
    prompt_profile_id: string | null
  }

  ok('migration-version', version === SCHEMA_VERSION, `${version}`)
  ok(
    'migration-column',
    columns.some((column) => column.name === 'prompt_profile_id')
  )
  ok(
    'migration-table',
    tables.some((table) => table.name === 'prompt_profiles')
  )
  ok('migration-main-default', main.prompt_profile_id === null)
  db.close()
}

async function main(): Promise<void> {
  await rm(BASE, { recursive: true, force: true })
  await mkdir(BASE, { recursive: true })
  verifyMigration()

  const repo = createOrganizationRepository(DB_PATH)
  const opened = await repo.open()
  assert.equal(opened.status, 'ready', opened.message)

  const actions = new SystemActionService(repo, () => undefined, () => undefined)
  const profile = repo.createPromptProfile({
    name: '数据分析师',
    description: '负责数据清洗、分析与报告',
    appliesTo: 'worker',
    responsibilities: ['清洗与校验数据', '输出分析结论']
  })

  assert.throws(
    () => repo.createPromptProfile({ name: '数据分析师', description: '重复模板' }),
    /同名角色模板/
  )

  const org = repo.createOrganization({
    name: '数据组',
    description: '数据分析团队',
    newChief: {
      name: '小林',
      title: '负责人',
      responsibilities: '统筹任务与交付',
      systemPrompt: '回答尽量简短。'
    },
    newMembers: [
      {
        name: '小周',
        title: '分析师',
        responsibilities: '清洗数据并输出报告',
        promptProfileId: profile.id,
        systemPrompt: '报表用简体中文。'
      }
    ]
  })
  const chief = org.bots.find((bot) => bot.isChief)!
  const worker = org.bots.find((bot) => !bot.isChief)!
  ok('member-profile-assigned', worker.promptProfileId === profile.id)

  const task: TaskRecord = {
    id: 'task-1',
    organizationId: org.id,
    parentTaskId: null,
    dispatcherKind: 'bot',
    dispatcherBotId: chief.id,
    dispatcherName: chief.name,
    executorBotId: worker.id,
    executorName: worker.name,
    title: '做一份周报',
    instructions: '汇总本周数据',
    status: 'dispatched',
    conversationId: 'task:task-1',
    sessionFile: null,
    archiveId: null,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    reportedAt: null,
    archivedAt: null
  }

  const workerPrompt = buildTaskPrompt({
    organization: org,
    executor: worker,
    task,
    dispatcherName: chief.name,
    skills: [],
    profile,
    customInstructions: worker.systemPrompt
  })
  ok(
    'worker-prompt-role-info',
    workerPrompt.text.includes('岗位：分析师') &&
      workerPrompt.text.includes('简介：负责数据清洗、分析与报告') &&
      workerPrompt.text.includes('清洗与校验数据') &&
      workerPrompt.text.includes('报表用简体中文。') &&
      workerPrompt.text.includes('团队成员：') &&
      workerPrompt.text.includes('技能：暂无。')
  )
  ok(
    'worker-prompt-has-no-system-rules',
    !workerPrompt.text.includes('保险库') && !workerPrompt.text.includes('工具发现')
  )

  const chiefPrompt = buildChiefPrompt({
    organization: org,
    chief,
    skills: [],
    profile: null,
    customInstructions: chief.systemPrompt
  })
  ok(
    'chief-prompt-fixed-rules',
    chiefPrompt.text.includes('团队组织规则') &&
      chiefPrompt.text.includes('不亲自执行') &&
      chiefPrompt.text.includes('一个上下文能完成') &&
      chiefPrompt.text.includes('清空上下文') &&
      chiefPrompt.text.includes('回答尽量简短。')
  )

  const updateOutcome = await actions.execute({
    kind: 'update_prompt_profile',
    input: { profileId: profile.id, description: '只做数据报表' }
  })
  ok(
    'profile-update-rebuilds-users',
    updateOutcome.status === 'applied' &&
      repo.getPromptProfile(profile.id)?.description === '只做数据报表',
    updateOutcome.message
  )

  assert.throws(
    () => repo.updatePromptProfile({ profileId: profile.id, appliesTo: 'chief' }),
    /不适用该角色/
  )
  ok('profile-applies-to-guard', true)

  assert.throws(
    () => repo.updateOrganization({ organizationId: org.id, chiefBotId: worker.id }),
    /只适用于成员/
  )
  const unassigned = repo.createBot({
    name: '待升 Chief',
    responsibilities: '等待成为 Chief',
    promptProfileId: profile.id,
    organizationId: null
  })
  assert.throws(
    () =>
      repo.createOrganization({
        name: '另一组',
        existingChiefBotId: unassigned.id
      }),
    /只适用于成员/
  )
  ok('role-change-profile-guard', true)

  const deleteOutcome = await actions.execute({
    kind: 'delete_prompt_profile',
    input: { profileId: profile.id }
  })
  ok(
    'profile-delete-clears-members',
    deleteOutcome.status === 'applied' && repo.getBot(worker.id)?.promptProfileId === null,
    deleteOutcome.message
  )

  await repo.close()
}

await main().catch((error: unknown) => {
  failed += 1
  console.error('FAIL unexpected-error ·', error)
})

console.log(`\n${passed} passed, ${failed} failed`)
if (failed > 0) process.exitCode = 1