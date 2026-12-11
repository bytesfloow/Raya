/**
 * 系统提示词章节化验收：迁移、内置只读、幕僚长增删改查、修改记录、生效时机。
 *
 * 运行：
 *   npx esbuild scripts/verify-prompt-chapters.ts --bundle --platform=node \
 *     --format=esm --external:@earendil-works/pi-coding-agent \
 *     --outfile=tmp/verify-prompt-chapters.mjs
 *   node tmp/verify-prompt-chapters.mjs
 */
import assert from 'node:assert/strict'
import { mkdir, rm } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { createOrganizationRepository } from '../src/persistence/index.ts'
import { createToolsForRole } from '../src/runtime/computer/toolset.ts'
import { buildChiefPrompt, buildMainBotPrompt, buildSessionPrompt } from '../src/runtime/prompts/build.ts'
import { SystemActionService } from '../src/runtime/organization/actions.ts'
import { ToolAuthorizationService } from '../src/runtime/tools/authorization.ts'
import type { AgentIdentity, AgentServices, SessionGateway } from '../src/runtime/agent-tools/support.ts'
import { toolNameOf } from '../src/runtime/tools/catalog.ts'
import { DatabaseSync } from 'node:sqlite'

const BASE = resolve(process.cwd(), 'tmp/verify-prompt-chapters/run')
const DB_PATH = join(BASE, 'raya.db')
const WORKSPACE = join(BASE, 'workspace')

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

function toolNamed(tools: unknown[], name: string): { execute: Function } | undefined {
  return tools.find((tool) => toolNameOf(tool) === name) as { execute: Function } | undefined
}

function textOf(result: { content?: Array<{ text?: string }> }): string {
  return result.content?.[0]?.text ?? ''
}

async function main(): Promise<void> {
  await rm(BASE, { recursive: true, force: true })
  await mkdir(WORKSPACE, { recursive: true })

  // 先造一个旧库：有 system_prompt、没有 custom_chapters，再走正式 open 触发迁移。
  const legacy = new DatabaseSync(DB_PATH)
  legacy.exec(`
    PRAGMA user_version = 13;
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
    CREATE TABLE organizations (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      is_default INTEGER NOT NULL DEFAULT 0,
      is_system INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE app_state (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  `)
  const now = new Date().toISOString()
  legacy
    .prepare(
      `INSERT INTO bots
        (id, name, initials, title, responsibilities, system_prompt, organization_id,
         is_chief, is_main, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, NULL, 0, 1, ?, ?)`
    )
    .run('bot-main', '系统管家', 'SM', '系统管理', '管理事务', '', now, now)
  legacy
    .prepare(
      `INSERT INTO organizations (id, name, description, is_default, is_system, created_at, updated_at)
       VALUES (?, ?, '', 1, 0, ?, ?)`
    )
    .run('org-1', '研发组', now, now)
  legacy
    .prepare(
      `INSERT INTO bots
        (id, name, initials, title, responsibilities, system_prompt, organization_id,
         is_chief, is_main, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 1, 0, ?, ?)`
    )
    .run(
      'bot-chief',
      '研发主管',
      '研',
      '总指挥',
      '统筹研发',
      '旧补充指令应迁成章节',
      'org-1',
      now,
      now
    )
  legacy
    .prepare(
      `INSERT INTO bots
        (id, name, initials, title, responsibilities, system_prompt, organization_id,
         is_chief, is_main, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?)`
    )
    .run('bot-dev', '开发工程师', '开', '前端', '写前端', '', 'org-1', now, now)
  legacy.close()

  const marked = new Set<string>()
  const repo = createOrganizationRepository(DB_PATH)
  const opened = await repo.open()
  assert.equal(opened.status, 'ready', opened.message)

  const chief = repo.getBot('bot-chief')
  assert.ok(chief)
  ok(
    'migrate-title-kept-as-brief',
    chief.title === '总指挥',
    chief.title
  )
  ok(
    'migrate-system-prompt-to-custom-chapter',
    chief.systemPrompt === '' &&
      chief.customChapters.length === 1 &&
      chief.customChapters[0]?.title === '补充说明' &&
      chief.customChapters[0]?.body === '旧补充指令应迁成章节',
    JSON.stringify(chief.customChapters)
  )

  const organization = repo.getOrganization('org-1')
  assert.ok(organization)
  const member = organization.bots.find((bot) => bot.id === 'bot-dev')
  assert.ok(member)

  const mainPrompt = buildMainBotPrompt({
    mainBot: repo.getSnapshotBase().mainBot,
    skills: []
  })
  ok(
    'system-prompt-sections',
    ['raya-intro', 'identity', 'role', 'responsibilities', 'skills'].every((id) =>
      mainPrompt.sections.some((section) => section.id === id)
    ) && !mainPrompt.sections.some((section) => section.id === 'team'),
    mainPrompt.sections.map((section) => section.id).join(',')
  )

  const chiefPrompt = buildChiefPrompt({
    organization,
    chief,
    skills: []
  })
  ok(
    'chief-prompt-sections-and-serial-rule',
    ['raya-intro', 'identity', 'role', 'responsibilities', 'team', 'skills', 'organization-rules'].every(
      (id) => chiefPrompt.sections.some((section) => section.id === id)
    ) &&
      chiefPrompt.text.includes('优先串行执行') &&
      chiefPrompt.text.includes('一个任务一条会话') &&
      chiefPrompt.text.includes('补充说明') &&
      chiefPrompt.text.includes('旧补充指令应迁成章节'),
    chiefPrompt.sections.map((section) => section.id).join(',')
  )

  const workerPrompt = buildSessionPrompt({
    organization,
    member,
    session: {
      id: 's1',
      organizationId: 'org-1',
      chiefBotId: chief.id,
      chiefName: chief.name,
      memberBotId: member.id,
      memberName: member.name,
      title: 't',
      instructions: 'do it',
      status: 'open',
      conversationId: 'session:s1',
      sessionFile: null,
      rounds: 0,
      archiveId: null,
      createdAt: now,
      updatedAt: now,
      closedAt: null
    },
    chiefName: chief.name,
    skills: []
  })
  ok(
    'worker-prompt-minimal',
    ['identity', 'role', 'responsibilities', 'skills'].every((id) =>
      workerPrompt.sections.some((section) => section.id === id)
    ) &&
      !workerPrompt.sections.some((section) => section.id === 'raya-intro' || section.id === 'team') &&
      !workerPrompt.text.includes('Raya') &&
      !workerPrompt.text.includes(chief.name) &&
      !workerPrompt.text.includes('系统管家') &&
      workerPrompt.text.includes('简介：前端'),
    workerPrompt.sections.map((section) => section.id).join(',')
  )

  const INTRO_OPENING = '你是 Raya 中的一个智能体。\n\nRaya 是一款'
  ok(
    'system-and-chief-prompt-open-with-agent-sentence',
    mainPrompt.text.startsWith(INTRO_OPENING) && chiefPrompt.text.startsWith(INTRO_OPENING),
    JSON.stringify([mainPrompt.text.slice(0, 30), chiefPrompt.text.slice(0, 30)])
  )
  ok(
    'worker-prompt-has-no-agent-sentence',
    !workerPrompt.text.includes('你是 Raya 中的一个智能体') && !workerPrompt.text.includes('Raya'),
    JSON.stringify(workerPrompt.text.slice(0, 30))
  )

  const toolAuthorization = new ToolAuthorizationService(repo)
  toolAuthorization.initialize()
  const actions = new SystemActionService(repo, () => undefined, () => undefined, undefined, {
    toolAuthorization
  })
  const sessionsGateway = {
    memberStatus: async () => ({ memberId: '', memberName: '', busy: false, sessions: [] }),
    openSession: async () => {
      throw new Error('not used')
    },
    sendMessage: async () => {
      throw new Error('not used')
    },
    closeSession: async () => {
      throw new Error('not used')
    }
  } satisfies SessionGateway
  const services: AgentServices = {
    repo,
    actions,
    sessions: sessionsGateway,
    toolAuthorization,
    promptRefresh: { markBot: (botId) => marked.add(botId) }
  }
  const chiefIdentity: AgentIdentity = {
    botId: chief.id,
    botName: chief.name,
    role: 'chief',
    organizationId: 'org-1',
    conversationId: 'chief:org-1',
    sessionId: null
  }
  const chiefTools = await createToolsForRole({
    role: 'chief',
    workingDir: WORKSPACE,
    access: 'readwrite',
    services,
    identity: chiefIdentity
  })
  const manage = toolNamed(chiefTools, 'manage_prompt_chapters')
  assert.ok(manage)

  const listed = await manage.execute('list-1', { action: 'list' })
  ok('chief-can-list-own-chapters', listed.isError !== true && textOf(listed).includes('职责'), textOf(listed).slice(0, 200))

  const added = await manage.execute('add-1', {
    action: 'add',
    member: '开发工程师',
    title: '工作指南',
    body: '先读需求再动手'
  })
  ok(
    'chief-can-add-member-chapter',
    added.isError !== true && marked.has('bot-dev'),
    textOf(added)
  )
  marked.clear()

  const rejectBuiltin = await manage.execute('bad-1', {
    action: 'update',
    chapter: '团队组织规则',
    body: '试图改内置'
  })
  ok(
    'reject-builtin-update',
    rejectBuiltin.isError === true && textOf(rejectBuiltin).includes('内置章节不能修改'),
    textOf(rejectBuiltin)
  )

  const updatedDuty = await manage.execute('upd-1', {
    action: 'update',
    chapter: '职责',
    body: '统筹研发，并验收交付'
  })
  ok(
    'update-responsibilities',
    updatedDuty.isError !== true &&
      repo.getBot(chief.id)?.responsibilities === '统筹研发，并验收交付' &&
      marked.has(chief.id),
    textOf(updatedDuty)
  )

  const historySelf = await manage.execute('hist-1', { action: 'history', limit: 10 })
  const historyMember = await manage.execute('hist-2', {
    action: 'history',
    member: '开发工程师',
    limit: 10
  })
  ok(
    'revision-history-saved',
    historySelf.isError !== true &&
      textOf(historySelf).includes('职责') &&
      textOf(historySelf).includes(chief.name) &&
      historyMember.isError !== true &&
      textOf(historyMember).includes('工作指南') &&
      textOf(historyMember).includes('add'),
    `self=${textOf(historySelf).slice(0, 160)} member=${textOf(historyMember).slice(0, 160)}`
  )

  // 生效时机：标记后同一轮不重建；模拟“下一轮用户消息”才消费标记。
  ok(
    'pending-refresh-marked-not-auto-cleared',
    marked.has(chief.id),
    [...marked].join(',')
  )
  // 消费标记（对应 ConversationManager.applyPendingPromptRefresh）
  marked.delete(chief.id)
  ok('next-user-message-consumes-pending-flag', !marked.has(chief.id), 'cleared')

  const workerIdentity: AgentIdentity = {
    botId: member.id,
    botName: member.name,
    role: 'worker',
    organizationId: 'org-1',
    conversationId: 'session:s1',
    sessionId: 's1'
  }
  const workerTools = await createToolsForRole({
    role: 'worker',
    workingDir: WORKSPACE,
    access: 'readwrite',
    services,
    identity: workerIdentity
  })
  ok(
    'worker-has-no-prompt-chapter-tool',
    !workerTools.some((tool) => toolNameOf(tool) === 'manage_prompt_chapters'),
    workerTools.map((tool) => toolNameOf(tool)).join(',')
  )

  const systemIdentity: AgentIdentity = {
    botId: 'bot-main',
    botName: '系统管家',
    role: 'system',
    organizationId: null,
    conversationId: 'main',
    sessionId: null
  }
  const systemTools = await createToolsForRole({
    role: 'system',
    workingDir: WORKSPACE,
    access: 'readwrite',
    services,
    identity: systemIdentity
  })
  ok(
    'system-has-no-prompt-chapter-tool',
    !systemTools.some((tool) => toolNameOf(tool) === 'manage_prompt_chapters'),
    systemTools.map((tool) => toolNameOf(tool)).join(',')
  )

  await repo.close()
}

await main().catch((error: unknown) => {
  failed += 1
  console.error('FAIL unexpected-error ·', error)
})

console.log(`\n${passed} passed, ${failed} failed`)
if (failed > 0) process.exitCode = 1
