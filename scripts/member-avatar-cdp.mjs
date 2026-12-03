/**
 * NEW-B 回归：点任意团队成员头像必须进入该成员的草稿会话，消息不得落进 Main。
 *
 * 现场记录（tmp/fixes/regression-org.md NEW-B）里点击头像后 data-conversation-id 仍是 main。
 * 干净构建上复现不出：真实原因是测试时成员右键菜单还开着，菜单位于指针处、
 * 正好盖住头像，点击落在菜单上（菜单不关闭，也不导航）。脚本因此先在每一步前
 * 清掉右键菜单 / 弹窗，再用真实鼠标（Input.dispatchMouseEvent）点头像。
 *
 * 覆盖：
 *   1. 所有团队 × 所有成员：点击后 data-conversation-id = draft:*、data-uncreated=true；
 *   2. 已有直达会话的成员：再次点击头像仍开一个新草稿，而不是复用旧会话；
 *   3. 草稿里发出的第一条消息进入 task:*，Main 的消息数不变。
 *
 * 用法（实例由 tmp/e2e/launch.mjs 起，端口取实例的 CDP 端口）：
 *   node scripts/member-avatar-cdp.mjs --port 9451 [--report tmp/member-avatar.json] [--no-send]
 *
 * 说明：本脚本会真的发一条消息、创建一个任务会话（用于验证消息去向）。
 * 实例是一次性的；不读写用户 AppData。
 */

const args = process.argv.slice(2)
function argValue(name, fallback) {
  const index = args.indexOf(name)
  return index >= 0 ? args[index + 1] : fallback
}
const port = Number(argValue('--port', process.env.RAYA_CDP_PORT ?? 9222))
const reportPath = argValue('--report', '')
const sendEnabled = !args.includes('--no-send')

const failures = []
let checks = 0
function check(name, ok, detail) {
  checks += 1
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}  ${detail ?? ''}`)
  if (!ok) failures.push({ name, detail })
}

const targets = await fetch(`http://127.0.0.1:${port}/json/list`).then((r) => r.json())
const page = targets.find((t) => t.type === 'page')
if (!page) throw new Error(`没有找到 Raya renderer 页面（port ${port}）。`)

const socket = new WebSocket(page.webSocketDebuggerUrl)
await new Promise((resolve, reject) => {
  socket.addEventListener('open', resolve, { once: true })
  socket.addEventListener('error', reject, { once: true })
})

let nextId = 0
const pending = new Map()
socket.addEventListener('message', (event) => {
  const message = JSON.parse(String(event.data))
  if (!message.id) return
  const entry = pending.get(message.id)
  if (!entry) return
  pending.delete(message.id)
  if (message.error) entry.reject(new Error(message.error.message))
  else entry.resolve(message.result)
})

function cdp(method, params = {}) {
  return new Promise((resolve, reject) => {
    const id = ++nextId
    pending.set(id, { resolve, reject })
    socket.send(JSON.stringify({ id, method, params }))
  })
}

async function evaluate(expression) {
  const result = await cdp('Runtime.evaluate', {
    expression,
    awaitPromise: true,
    returnByValue: true
  })
  if (result.exceptionDetails) {
    throw new Error(result.exceptionDetails.exception?.description ?? '页面脚本执行失败')
  }
  return result.result.value
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function waitFor(expression, timeoutMs = 10000) {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    if (await evaluate(`Boolean(${expression})`)) return true
    await sleep(150)
  }
  return false
}

/** 真鼠标点击选择器中心；先 scrollIntoView，再取 box。 */
async function clickSelector(selector) {
  const box = await evaluate(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)})
    if (!el) return null
    el.scrollIntoView({ block: 'center', inline: 'center' })
    const r = el.getBoundingClientRect()
    if (r.width === 0 || r.height === 0) return null
    return { x: r.x + r.width / 2, y: r.y + r.height / 2, tag: el.tagName }
  })()`)
  if (!box) throw new Error(`找不到可见元素：${selector}`)
  await cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', x: box.x, y: box.y })
  await cdp('Input.dispatchMouseEvent', {
    type: 'mousePressed',
    x: box.x,
    y: box.y,
    button: 'left',
    clickCount: 1
  })
  await cdp('Input.dispatchMouseEvent', {
    type: 'mouseReleased',
    x: box.x,
    y: box.y,
    button: 'left',
    clickCount: 1
  })
  await sleep(250)
  return box
}

async function pressKey(key) {
  await cdp('Input.dispatchKeyEvent', {
    type: 'rawKeyDown',
    key,
    windowsVirtualKeyCode: key === 'Escape' ? 27 : 13
  })
  await cdp('Input.dispatchKeyEvent', {
    type: 'keyUp',
    key,
    windowsVirtualKeyCode: key === 'Escape' ? 27 : 13
  })
  await sleep(150)
}

async function typeInto(selector, text) {
  await evaluate(`document.querySelector(${JSON.stringify(selector)})?.focus()`)
  await cdp('Input.insertText', { text })
  await sleep(150)
}

async function clearLeftovers() {
  // 右键菜单 / 管理弹窗都可能盖住头像：先把它们关掉，避免复现测试台的假失败。
  for (let i = 0; i < 3; i += 1) {
    const open = await evaluate(
      `Boolean(document.querySelector('[data-member-menu],[data-team-menu],[data-session-menu],[data-mgmt-modal]'))`
    )
    if (!open) break
    await pressKey('Escape')
  }
}

/** 侧栏团队卡片 + 卡片里的成员（团队为空时返回空数组，不是 TypeError）。 */
async function readSidebarTeams() {
  return evaluate(`(() => [...document.querySelectorAll('[data-team-card]')].map((card) => ({
  id: card.dataset.orgId,
  name: card.dataset.orgName,
  current: card.classList.contains('is-current'),
  members: [...card.querySelectorAll('[data-member-bot]')].map((bot) => bot.dataset.memberBot)
})))()`)
}

async function waitForCurrentOrganization(organizationId, timeoutMs = 5000) {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    const current = await evaluate(
      `(async () => (await window.raya.org.getSnapshot()).currentOrganizationId)()`
    )
    if (current === organizationId) return true
    await sleep(50)
  }
  return false
}

async function currentSessionOrganizationId(conversationId) {
  return evaluate(`(async () => {
    const snapshot = await window.raya.org.getSnapshot()
    const taskId = ${JSON.stringify(String(conversationId))}.replace(/^task:/, '')
    return (snapshot.tasks || []).find((task) => task.id === taskId)?.organizationId ?? null
  })()`)
}

function uiState() {
  return evaluate(`(() => {
    const el = document.querySelector('[data-chat-phase]')
    return {
      conversationId: el?.dataset.conversationId ?? null,
      uncreated: el?.dataset.uncreated ?? null,
      agentKind: el?.dataset.agentKind ?? null,
      messageCount: Number(el?.dataset.messageCount ?? 0),
      title: document.querySelector('.chat-head h1')?.innerText ?? null,
      menus: document.querySelectorAll('[role=menu]').length
    }
  })()`)
}

/**
 * 空库不再种任何团队：脚本用界面的确认流程自建一个探针团队（含一个成员）。
 * 建不出来时不抛 TypeError，而是把原因带到断言里，让人一眼看出是前置条件缺了。
 */
async function ensureTeamWithMember() {
  const present = await readSidebarTeams()
  if (present.some((team) => team.members.length > 0)) return { teams: present, created: null, error: null }
  const name = `头像回归团队-${Date.now().toString().slice(-6)}`
  let proposal
  try {
    proposal = await evaluate(`window.raya.org.proposeUi({
      kind: 'create_organization',
      input: {
        name: ${JSON.stringify(name)},
        description: 'NEW-B 头像回归：脚本自建的探针团队',
        newChief: { name: '头像首席', responsibilities: '统筹团队工作' },
        newMembers: [{ name: '头像成员', responsibilities: '接任务执行' }]
      }
    })`)
    if (!proposal?.id) throw new Error('proposeUi 没有返回提案 id')
    await evaluate(`window.raya.org.confirmProposal(${JSON.stringify(proposal.id)})`)
  } catch (error) {
    return {
      teams: await readSidebarTeams(),
      created: null,
      error: `自建探针团队失败：${error instanceof Error ? error.message : String(error)}`
    }
  }
  const deadline = Date.now() + 8000
  while (Date.now() < deadline) {
    const after = await readSidebarTeams()
    if (after.some((team) => team.members.length > 0)) return { teams: after, created: name, error: null }
    await sleep(150)
  }
  const settled = await readSidebarTeams()
  return {
    teams: settled,
    created: name,
    error: settled.some((team) => team.members.length > 0)
      ? null
      : '自建探针团队后侧栏仍然没有带成员的团队卡片'
  }
}

const ensured = await ensureTeamWithMember()
const readyTeams = ensured.teams
const totalMembers = readyTeams.reduce((sum, team) => sum + team.members.length, 0)
const readiness = `${ensured.created ? `脚本自建「${ensured.created}」` : '侧栏已有团队'}；` +
  `teams=${readyTeams.map((team) => team.name).join('、') || '(none)'} members=${totalMembers}` +
  (ensured.error ? `；前置条件不满足：${ensured.error}` : '')
check('sidebar-has-team-with-member', readyTeams.length >= 1 && totalMembers >= 1, readiness)

const report = { port, teams: readyTeams, createdTeam: ensured.created, steps: [], draftIds: [], failures }

/* ------------------ 1. 每个团队 × 每个成员：点头像进草稿 ------------------ */
for (const team of readyTeams) {
  for (const member of team.members) {
    await clearLeftovers()
    const selector = `[data-team-card][data-org-name=${JSON.stringify(team.name)}] [data-member-bot=${JSON.stringify(member)}]`
    const box = await clickSelector(selector)
    const state = await uiState()
    const switched = await waitForCurrentOrganization(team.id)
    const currentTeamName = await evaluate(
      `document.querySelector('[data-team-card][aria-current=true]')?.dataset.orgName ?? null`
    )
    const step = { team: team.name, teamId: team.id, member, click: box, state, switched, currentTeamName }
    report.steps.push(step)
    check(
      `avatar-switches-to-team:${team.name}/${member}`,
      switched && currentTeamName === team.name,
      `expected=${team.name} current=${currentTeamName}`
    )
    check(
      `avatar-opens-draft:${team.name}/${member}`,
      state.uncreated === 'true' &&
        typeof state.conversationId === 'string' &&
        state.conversationId.startsWith('draft:') &&
        (state.title ?? '').includes(member),
      `cid=${state.conversationId} uncreated=${state.uncreated} title=${state.title}`
    )
    if (state.conversationId) report.draftIds.push(state.conversationId)
  }
}

/* ------------------ 2/3. 消息去向 + 已有会话仍开新草稿 ------------------ */
if (sendEnabled) {
  const firstTeam = readyTeams.find((team) => team.members.length > 0)
  const firstMember = firstTeam?.members[0]
  if (!firstTeam || !firstMember) {
    check(
      'draft-send-needs-a-member',
      false,
      `没有带成员的团队可点：teams=${readyTeams.map((team) => team.name).join('、') || '(none)'}`
    )
  } else {
    await clearLeftovers()
    await clickSelector('[data-main-bot-entry]')
    const mainBefore = await uiState()
    check('main-before-is-main', mainBefore.conversationId === 'main', `cid=${mainBefore.conversationId}`)

    await clearLeftovers()
    await clickSelector(
      `[data-team-card][data-org-name=${JSON.stringify(firstTeam.name)}] [data-member-bot=${JSON.stringify(firstMember)}]`
    )
    const draftBeforeSend = await uiState()
    await typeInto('.composer textarea', 'NEW-B 回归：这条消息必须进成员会话，不能进 Main。')
    await pressKey('Enter')
    await waitFor(
      `document.querySelector('[data-chat-phase]')?.dataset.conversationId?.startsWith('task:')`,
      20000
    )
    const afterSend = await uiState()
    report.send = { draftBeforeSend, afterSend, mainBefore }
    check(
      'draft-send-creates-a-task-conversation',
      typeof afterSend.conversationId === 'string' &&
        afterSend.conversationId.startsWith('task:'),
      `cid=${afterSend.conversationId}`
    )
    check(
      'draft-send-does-not-touch-main',
      afterSend.conversationId !== 'main' && afterSend.messageCount > 0,
      `cid=${afterSend.conversationId} msgs=${afterSend.messageCount}`
    )
    const taskOrganizationId = await currentSessionOrganizationId(afterSend.conversationId)
    report.send.taskOrganizationId = taskOrganizationId
    check(
      'draft-send-belongs-to-the-avatar-team',
      taskOrganizationId === firstTeam.id,
      `taskOrg=${taskOrganizationId} team=${firstTeam.id}`
    )

    await clearLeftovers()
    await clickSelector('[data-main-bot-entry]')
    const mainAfter = await uiState()
    check(
      'main-message-count-unchanged',
      mainAfter.conversationId === 'main' && mainAfter.messageCount === mainBefore.messageCount,
      `before=${mainBefore.messageCount} after=${mainAfter.messageCount}`
    )

    // 该成员已经有直达会话：再点头像仍应开新草稿，而不是复用旧会话。
    await clearLeftovers()
    await clickSelector(
      `[data-team-card][data-org-name=${JSON.stringify(firstTeam.name)}] [data-member-bot=${JSON.stringify(firstMember)}]`
    )
    const secondDraft = await uiState()
    report.secondDraft = secondDraft
    check(
      'existing-history-still-opens-a-new-draft',
      secondDraft.uncreated === 'true' &&
        secondDraft.conversationId !== draftBeforeSend.conversationId &&
        String(secondDraft.conversationId).startsWith('draft:'),
      `first=${draftBeforeSend.conversationId} second=${secondDraft.conversationId}`
    )

    // 收尾：取消刚才那条任务会话的生成（不删除任务，避免改动用户数据形态）。
    if (typeof afterSend.conversationId === 'string' && afterSend.conversationId.startsWith('task:')) {
      await evaluate(
        `window.raya.chat.cancel(${JSON.stringify(afterSend.conversationId)}).catch(() => undefined)`
      )
    }
  }
}

if (reportPath) {
  const { writeFile } = await import('node:fs/promises')
  await writeFile(reportPath, JSON.stringify(report, null, 2), 'utf8')
}

console.log(`\nSUMMARY checks=${checks} passed=${checks - failures.length} failed=${failures.length}`)
socket.close()
if (failures.length > 0) process.exitCode = 1