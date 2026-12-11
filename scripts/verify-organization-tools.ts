/**
 * 系统管家团队 / 成员管理工具验收：不启动 Electron、不调用真实模型。
 *
 * 覆盖：
 * - read_organization / manage_team / manage_member 只装配给 system；
 * - 幕僚长拿到四个会话工具，团队成员拿不到任何会话工具；
 * - 创建团队、创建成员、编辑团队、编辑成员；
 * - 创建时写入自定义章节、工具精确替换、技能可见性；创建后不能改提示词；
 * - 非角色允许的工具、无效技能、非系统身份调用会被拒绝。
 *
 * 运行：
 *   npx esbuild scripts/verify-organization-tools.ts --bundle --platform=node \
 *     --format=esm --external:@earendil-works/pi-coding-agent \
 *     --outfile=tmp/verify-organization-tools.mjs
 *   node tmp/verify-organization-tools.mjs
 */
import assert from 'node:assert/strict'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { createOrganizationRepository } from '../src/persistence/index.ts'
import { createToolsForRole } from '../src/runtime/computer/toolset.ts'
import { createOrganizationTools } from '../src/runtime/agent-tools/organization.ts'
import { buildChiefPrompt } from '../src/runtime/prompts/build.ts'
import { SystemActionService } from '../src/runtime/organization/actions.ts'
import { SkillService } from '../src/runtime/skills/service.ts'
import { ToolAuthorizationService } from '../src/runtime/tools/authorization.ts'
import type {
  AgentIdentity,
  AgentServices,
  SessionGateway
} from '../src/runtime/agent-tools/support.ts'
import { toolNameOf } from '../src/runtime/tools/catalog.ts'

const BASE = resolve(process.cwd(), 'tmp/verify-organization-tools/run')
const DB_PATH = join(BASE, 'raya.db')
const WORKSPACE = join(BASE, 'workspace')
const USER_SKILLS = join(BASE, 'skills')
const BUILTIN_SKILLS = join(BASE, 'builtin-skills')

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
  return tools.find((tool) => toolNameOf(tool) === name) as
    | { execute: Function }
    | undefined
}

function textOf(result: { content?: Array<{ text?: string }> }): string {
  return result.content?.[0]?.text ?? ''
}

async function main(): Promise<void> {
  await rm(BASE, { recursive: true, force: true })
  await mkdir(BASE, { recursive: true })
  await mkdir(join(USER_SKILLS, 'data-analysis'), { recursive: true })
  await writeFile(
    join(USER_SKILLS, 'data-analysis', 'SKILL.md'),
    [
      '---',
      'name: data-analysis',
      'description: Analyze data and produce tables',
      '---',
      '',
      '# Data analysis',
      '',
      'Use tables when analyzing data.'
    ].join('\n'),
    'utf8'
  )

  const repo = createOrganizationRepository(DB_PATH)
  const opened = await repo.open()
  assert.equal(opened.status, 'ready', opened.message)

  const skills = new SkillService({
    repo,
    userRoot: USER_SKILLS,
    builtinRoot: BUILTIN_SKILLS
  })
  await skills.initialize()
  const skillList = await skills.list()
  const analysisSkill = skillList.skills.find((skill) => skill.name === 'data-analysis')
  assert.ok(analysisSkill, 'fixture skill should load')

  const toolAuthorization = new ToolAuthorizationService(repo)
  toolAuthorization.initialize()
  const actions = new SystemActionService(repo, () => undefined, () => undefined, undefined, {
    toolAuthorization,
    skills
  })
  // 幕僚长装配会话工具需要会话网关；本脚本只验证工具装配，不真正开会话。
  const sessionsGateway = {
    memberStatus: async () => ({ memberId: '', memberName: '', busy: false, sessions: [] }),
    openSession: async () => {
      throw new Error('verify-organization-tools 不调用会话服务。')
    },
    sendMessage: async () => {
      throw new Error('verify-organization-tools 不调用会话服务。')
    },
    closeSession: async () => {
      throw new Error('verify-organization-tools 不调用会话服务。')
    }
  } satisfies SessionGateway
  const services: AgentServices = {
    repo,
    actions,
    sessions: sessionsGateway,
    toolAuthorization,
    skills
  }
  const mainBot = repo.getSnapshotBase().mainBot
  const systemIdentity: AgentIdentity = {
    botId: mainBot.id,
    botName: mainBot.name,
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
  const readOrganization = toolNamed(systemTools, 'read_organization')
  const manageTeam = toolNamed(systemTools, 'manage_team')
  const manageMember = toolNamed(systemTools, 'manage_member')
  ok(
    'system-tools-present',
    Boolean(readOrganization && manageTeam && manageMember) &&
      !systemTools.some((tool) => toolNameOf(tool) === 'manage_prompt_profile'),
    systemTools.map((tool) => toolNameOf(tool)).join(', ')
  )
  assert.ok(readOrganization && manageTeam && manageMember)

  const initialRead = await readOrganization.execute('read-1', {})
  ok(
    'read-includes-tool-and-skill-catalogs',
    initialRead.isError !== true &&
      textOf(initialRead).includes('availableTools') &&
      textOf(initialRead).includes('data-analysis') &&
      textOf(initialRead).includes('read_file'),
    textOf(initialRead).slice(0, 180)
  )

  const createdTeam = await manageTeam.execute('team-create', {
    action: 'create',
    name: '数据组',
    description: '数据与分析',
    newChief: {
      name: '小林',
      brief: '团队负责人',
      responsibilities: '统筹数据工作',
      customChapters: [{ title: '回复风格', body: '回答时先给结论。' }]
    }
  })
  const dataOrg = repo.listOrganizations().find((organization) => organization.name === '数据组')
  ok(
    'create-team-applied',
    createdTeam.isError !== true &&
      dataOrg?.bots.some((bot) => bot.isChief && bot.name === '小林') === true,
    textOf(createdTeam)
  )
  assert.ok(dataOrg)

  const createdMember = await manageMember.execute('member-create', {
    action: 'create',
    team: '数据组',
    name: '小周',
    brief: '分析师',
    responsibilities: '数据分析',
    customChapters: [{ title: '交付要求', body: '只输出表格。' }],
    tools: ['read_file', 'write_file'],
    skills: [analysisSkill.id]
  })
  const member = repo
    .getOrganization(dataOrg.id)
    ?.bots.find((bot) => !bot.isChief && bot.name === '小周')
  const skillsAfterCreate = await skills.list()
  ok(
    'create-member-applied-with-resources',
    createdMember.isError !== true &&
      member?.customChapters.some((chapter) => chapter.title === '交付要求' && chapter.body === '只输出表格。') ===
        true &&
      toolAuthorization.effectiveGrantedToolIds(member!.id, 'worker').size === 2 &&
      toolAuthorization.effectiveGrantedToolIds(member!.id, 'worker').has('read_file') &&
      toolAuthorization.effectiveGrantedToolIds(member!.id, 'worker').has('write_file') &&
      skillsAfterCreate.skills
        .find((skill) => skill.id === analysisSkill.id)
        ?.visibleBotIds.includes(member!.id) !== false,
    textOf(createdMember)
  )
  assert.ok(member)

  const readTeam = await readOrganization.execute('read-2', { team: '数据组' })
  const readTeamView = JSON.parse(textOf(readTeam)) as {
    organizations: Array<{
      members: Array<{
        name: string
        tools: Array<{ id: string }>
        skills: Array<{ id: string }>
      }>
    }>
  }
  const readMember = readTeamView.organizations[0]?.members.find((item) => item.name === '小周')
  ok(
    'read-team-shows-prompt-tools-skills',
    readTeam.isError !== true &&
      textOf(readTeam).includes('只输出表格。') &&
      readMember?.tools.map((tool) => tool.id).join(',') === 'read_file,write_file' &&
      readMember?.skills.some((skill) => skill.id === analysisSkill.id) === true,
    readMember ? JSON.stringify(readMember) : textOf(readTeam).slice(0, 220)
  )

  const rejectPromptUpdate = await manageMember.execute('member-update-prompt', {
    action: 'update',
    member: '小周',
    responsibilities: '试图改职责'
  })
  ok(
    'update-member-rejects-prompt-changes',
    rejectPromptUpdate.isError === true &&
      textOf(rejectPromptUpdate).includes('不能再改职责或自定义章节'),
    textOf(rejectPromptUpdate)
  )

  const updatedMember = await manageMember.execute('member-update', {
    action: 'update',
    member: '小周',
    tools: ['read_file'],
    skills: []
  })
  const memberAfter = repo.getBot(member!.id)
  const skillAfter = await skills.list()
  ok(
    'update-member-applied-with-resources',
    updatedMember.isError !== true &&
      memberAfter?.customChapters.some((chapter) => chapter.title === '交付要求') === true &&
      toolAuthorization.effectiveGrantedToolIds(member!.id, 'worker').size === 1 &&
      toolAuthorization.effectiveGrantedToolIds(member!.id, 'worker').has('read_file') &&
      skillAfter.skills
        .find((skill) => skill.id === analysisSkill.id)
        ?.visibleBotIds.includes(member!.id) === false,
    textOf(updatedMember)
  )

  const resourceOnly = await manageMember.execute('member-resource-only', {
    action: 'update',
    member: '小周',
    tools: ['shell']
  })
  ok(
    'update-member-tools-only',
    resourceOnly.isError !== true &&
      toolAuthorization.effectiveGrantedToolIds(member.id, 'worker').size === 1 &&
      toolAuthorization.effectiveGrantedToolIds(member.id, 'worker').has('shell'),
    textOf(resourceOnly)
  )

  const unassigned = repo.createBot({
    name: '待入组',
    responsibilities: '等待加入团队',
    organizationId: null
  })
  const updatedTeam = await manageTeam.execute('team-update', {
    action: 'update',
    team: '数据组',
    name: '数据平台组',
    description: '更新后的说明',
    addMembers: [unassigned.name]
  })
  ok(
    'update-team-renames-and-adds-member',
    updatedTeam.isError !== true &&
      repo.listOrganizations().some((organization) => organization.name === '数据平台组') &&
      repo.getOrganization(dataOrg.id)?.bots.some((bot) => bot.id === unassigned.id) === true,
    textOf(updatedTeam)
  )

  const removed = await manageTeam.execute('team-remove', {
    action: 'update',
    team: '数据平台组',
    removeMembers: ['待入组']
  })
  ok(
    'update-team-removes-member-without-delete',
    removed.isError !== true &&
      repo.getOrganization(dataOrg.id)?.bots.some((bot) => bot.id === unassigned.id) === false &&
      repo.getSnapshotBase().unassignedBots.some((bot) => bot.id === unassigned.id) === true,
    textOf(removed)
  )

  const forbiddenTool = await manageMember.execute('member-bad-tool', {
    action: 'create',
    team: '数据平台组',
    name: '越权成员',
    responsibilities: '不应创建',
    tools: ['open_session']
  })
  ok(
    'role-forbidden-tool-rejected',
    forbiddenTool.isError === true && textOf(forbiddenTool).includes('不能授权给这个角色'),
    textOf(forbiddenTool)
  )

  const badSkill = await manageMember.execute('member-bad-skill', {
    action: 'create',
    team: '数据平台组',
    name: '坏技能成员',
    responsibilities: '不应创建',
    skills: ['user:does-not-exist']
  })
  ok(
    'unknown-skill-rejected',
    badSkill.isError === true && textOf(badSkill).includes('技能不存在'),
    textOf(badSkill)
  )

  const organization = repo.getOrganization(dataOrg.id)
  assert.ok(organization)
  const chief = organization.bots.find((bot) => bot.isChief)
  assert.ok(chief)

  const chiefPrompt = buildChiefPrompt({
    organization,
    chief,
    skills: []
  })
  ok(
    'chief-prompt-renders-own-duties-and-rules',
    chiefPrompt.text.includes('职责：') &&
      chiefPrompt.text.includes('统筹数据工作') &&
      chiefPrompt.text.includes('回答时先给结论。') &&
      chiefPrompt.text.includes('团队组织规则') &&
      chiefPrompt.text.includes('优先串行执行') &&
      chiefPrompt.sections.some((section) => section.id === 'raya-intro') &&
      chiefPrompt.sections.some((section) => section.title === '回复风格'),
    'chief prompt contains own responsibilities, rules and custom chapters'
  )

  const chiefIdentity: AgentIdentity = {
    ...systemIdentity,
    botId: chief.id,
    botName: chief.name,
    role: 'chief',
    organizationId: dataOrg.id,
    conversationId: 'chief-check'
  }
  const chiefTools = await createToolsForRole({
    role: 'chief',
    workingDir: WORKSPACE,
    access: 'readwrite',
    services,
    identity: chiefIdentity
  })
  ok(
    'chief-does-not-get-organization-tools',
    !chiefTools.some((tool) => toolNameOf(tool) === 'read_organization') &&
      !chiefTools.some((tool) => toolNameOf(tool) === 'manage_team') &&
      !chiefTools.some((tool) => toolNameOf(tool) === 'manage_member'),
    chiefTools.map((tool) => toolNameOf(tool)).join(', ')
  )
  const chiefToolNames = chiefTools.map((tool) => toolNameOf(tool))
  ok(
    'chief-gets-session-tools',
    ['member_status', 'open_session', 'send_message', 'close_session', 'manage_prompt_chapters'].every(
      (name) => chiefToolNames.includes(name)
    ),
    chiefToolNames.join(', ')
  )

  // 团队成员只干活：文件五件套 + shell，没有会话工具。
  const workerIdentity: AgentIdentity = {
    ...chiefIdentity,
    botId: member.id,
    botName: member.name,
    role: 'worker',
    conversationId: 'session:worker-check',
    sessionId: 'session-worker-check'
  }
  const workerTools = await createToolsForRole({
    role: 'worker',
    workingDir: WORKSPACE,
    access: 'readwrite',
    services,
    identity: workerIdentity
  })
  const workerToolNames = workerTools.map((tool) => toolNameOf(tool))
  ok(
    'worker-only-gets-file-tools-and-shell',
    workerToolNames.join(',') ===
      'read_file,write_file,edit_file,find_files,read_image,shell',
    workerToolNames.join(', ')
  )

  const directAttempt = await createOrganizationTools({
    identity: chiefIdentity,
    services
  })
    .map((tool) => tool as { name: string; execute: Function })
    .find((tool) => tool.name === 'manage_member')!
    .execute('member-forbidden', {
      action: 'update',
      member: member.id,
      name: '越权改名'
    })
  ok(
    'non-system-identity-rejected',
    directAttempt.isError === true && textOf(directAttempt).includes('只有系统管家'),
    textOf(directAttempt)
  )

  await repo.close()
}

await main().catch((error: unknown) => {
  failed += 1
  console.error('FAIL unexpected-error ·', error)
})

console.log(`\n${passed} passed, ${failed} failed`)
if (failed > 0) process.exitCode = 1