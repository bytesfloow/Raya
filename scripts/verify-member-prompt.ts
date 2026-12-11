/**
 * 成员提示词回归：系统提示词里不得出现任务信息（标题 / 说明）与会话段。
 *
 * 运行：
 *   npx esbuild scripts/verify-member-prompt.ts --bundle --platform=node --format=esm \\
 *     --outfile=tmp/verify-member-prompt/verify-member-prompt.mjs
 *   node tmp/verify-member-prompt/verify-member-prompt.mjs
 */
import { buildSessionPrompt } from '../src/runtime/prompts/build.ts'
import type { BotRecord, OrganizationView, SessionRecord } from '../src/shared/organization.ts'

const checks: Array<{ name: string; ok: boolean; detail: string }> = []
function record(name: string, ok: boolean, detail: string): void {
  checks.push({ name, ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}: ${detail}`)
}

const now = new Date().toISOString()
const chief: BotRecord = {
  id: 'bot-chief',
  name: '研发主管',
  initials: '研',
  title: '总指挥',
  responsibilities: '统筹与分派',
  systemPrompt: '',
  customChapters: [],
  organizationId: 'org-1',
  isChief: true,
  isMain: false,
  createdAt: now,
  updatedAt: now
}
const member: BotRecord = {
  id: 'bot-dev',
  name: '开发工程师',
  initials: '开',
  title: '开发',
  responsibilities: '实现 Web 前端',
  systemPrompt: '',
  customChapters: [],
  organizationId: 'org-1',
  isChief: false,
  isMain: false,
  createdAt: now,
  updatedAt: now
}
const organization: OrganizationView = {
  id: 'org-1',
  name: '研发中心',
  description: '',
  isSystem: false,
  isDefault: false,
  createdAt: now,
  updatedAt: now,
  bots: [chief, member]
}
const TASK_TITLE = '任务标题不应出现在提示词里'
const TASK_BODY = '## 目标\n在桌面新建一个文件夹，写一幅 SVG 动画。'
const session: SessionRecord = {
  id: 'session-1',
  organizationId: 'org-1',
  chiefBotId: chief.id,
  chiefName: chief.name,
  memberBotId: member.id,
  memberName: member.name,
  title: TASK_TITLE,
  instructions: TASK_BODY,
  status: 'open',
  conversationId: 'session:session-1',
  sessionFile: null,
  rounds: 0,
  archiveId: null,
  createdAt: now,
  updatedAt: now,
  closedAt: null
}

const built = buildSessionPrompt({
  organization,
  member,
  session,
  chiefName: chief.name,
  skills: []
})

record(
  'no-task-title-in-prompt',
  !built.text.includes(TASK_TITLE),
  `found=${built.text.includes(TASK_TITLE)}`
)
record(
  'no-task-body-in-prompt',
  !built.text.includes('在桌面新建一个文件夹') && !built.text.includes(TASK_BODY),
  `found=${built.text.includes('在桌面新建一个文件夹')}`
)
record(
  'no-session-section',
  !built.sections.some((section) => section.id === 'session') && !built.text.includes('当前会话'),
  `sections=${built.sections.map((section) => section.id).join(',')}`
)
record(
  'no-team-section',
  !built.sections.some((section) => section.id === 'team' || section.id === 'members') &&
    !built.text.includes('团队成员：') &&
    !built.text.includes('团队介绍：'),
  `sections=${built.sections.map((section) => section.id).join(',')}`
)
record(
  'no-raya-or-chief-in-worker-prompt',
  !built.text.includes('Raya') && !built.text.includes(chief.name) && !built.text.includes('系统管家'),
  'worker prompt stays isolated'
)
record(
  'identity-still-present',
  built.text.includes(member.name) && built.text.includes(member.responsibilities),
  `chars=${built.text.length}`
)
record('prompt-version-bumped', built.version === 'session@3', built.version)

const failed = checks.filter((check) => !check.ok)
console.log(`\\n${checks.length - failed.length}/${checks.length} passed`)
if (failed.length > 0) process.exitCode = 1
