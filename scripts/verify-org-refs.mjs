/**
 * default 别名解析回归（apps/builtin/_shared/refs.js）。
 *
 * `raya-org ... default` 只能表示「当前团队」，回落顺序严格 current → 第一个业务团队；
 * 库里的 is_default 历史标记（旧库可能有 is_default=1）不得影响解析结果。
 *
 * 三条断言：
 *   1. 旧库 is_default=1 但 current 指向另一个团队 → default 解析到 current；
 *   2. 没有 current（null）但有团队 → 落到第一个业务团队；
 *   3. 一个团队都没有 → 抛可读错误，不是空指针崩溃。
 *
 * 运行：node scripts/verify-org-refs.mjs（失败 exit 1）
 */
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const { resolveTeam } = require('../apps/builtin/_shared/refs.js')

const checks = []
function record(name, ok, detail) {
  checks.push({ name, ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}: ${detail}`)
}

function team(id, name, extra = {}) {
  return { id, name, description: '', isSystem: false, isDefault: false, bots: [], ...extra }
}

// 1. 旧库：团队「老默认」is_default=1，但当前团队是「当前团队」。
const legacySnapshot = {
  currentOrganizationId: 'org-current',
  organizations: [
    team('org-legacy', '老默认', { isDefault: true }),
    team('org-current', '当前团队')
  ]
}
const resolvedCurrent = resolveTeam(legacySnapshot, 'default')
record(
  'default-follows-current-team-not-legacy-is-default',
  resolvedCurrent.id === 'org-current',
  `resolved=${resolvedCurrent.name}(${resolvedCurrent.id}) expected=当前团队(org-current)`
)

// 2. 没有 current 时有团队：落到第一个业务团队（系统团队不参与）。
const noCurrentSnapshot = {
  currentOrganizationId: null,
  organizations: [
    team('org-system', '系统团队', { isSystem: true }),
    team('org-first', '第一个团队'),
    team('org-second', '第二个团队')
  ]
}
const resolvedFirst = resolveTeam(noCurrentSnapshot, 'default')
record(
  'default-without-current-falls-back-to-first-business-team',
  resolvedFirst.id === 'org-first',
  `resolved=${resolvedFirst.name}(${resolvedFirst.id}) expected=第一个团队(org-first)`
)

// 3. 一个团队都没有：可读错误，而不是崩溃 / 假团队。
const emptySnapshot = { currentOrganizationId: null, organizations: [] }
let emptyError = null
let emptyCrashed = false
try {
  resolveTeam(emptySnapshot, 'default')
} catch (error) {
  if (error instanceof Error) emptyError = error
  else emptyCrashed = true
}
record(
  'default-without-teams-errors-readably',
  !emptyCrashed && emptyError !== null && emptyError.message.includes('还没有任何团队'),
  emptyCrashed ? '抛出非 Error 对象' : (emptyError?.message ?? '<没有抛错>')
)

const passed = checks.filter((check) => check.ok).length
const failed = checks.length - passed
console.log(`\nSUMMARY total=${checks.length} passed=${passed} failed=${failed}`)
if (failed > 0) process.exitCode = 1