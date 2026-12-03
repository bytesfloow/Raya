/**
 * 成员 / 团队管理验收辅助：通过 CDP 驱动界面与读取结构化状态。
 * 用法: node scripts/member-team-cdp.mjs <command> [arg] [arg2]
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

const port = Number(process.env.RAYA_CDP_PORT ?? 9222)
const command = process.argv[2] ?? 'state'
const arg = process.argv[3]
const arg2 = process.argv[4]
const fixturePath =
  process.env.RAYA_ACCEPT_PROPOSE_PATH ??
  join(process.cwd(), 'tmp', 'member-team-mgmt', 'accept-propose.json')

async function writeFixture(payload) {
  await mkdir(dirname(fixturePath), { recursive: true })
  await writeFile(fixturePath, JSON.stringify(payload), 'utf8')
}

const targets = await fetch(`http://127.0.0.1:${port}/json/list`).then((r) => r.json())
const page = targets.find((t) => t.type === 'page' && /localhost|127\.0\.0\.1/.test(t.url))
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

async function waitFor(expression, timeoutMs = 10000) {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    if (await evaluate(`Boolean(${expression})`)) return true
    await new Promise((r) => setTimeout(r, 200))
  }
  throw new Error(`等待超时：${expression}`)
}

const commands = {
  async state() {
    return evaluate(`({
      title: document.title,
      conversationId: document.querySelector('[data-conversation-id]')?.getAttribute('data-conversation-id') ?? null,
      agentKind: document.querySelector('[data-agent-kind]')?.getAttribute('data-agent-kind') ?? null,
      head: document.querySelector('.chat-head h1')?.innerText ?? null,
      team: document.querySelector('.team-name')?.innerText ?? null,
      members: [...document.querySelectorAll('.member-item .label > span')].map((el) => el.innerText),
      sessions: [...document.querySelectorAll('[data-session-id]')].map((el) => el.getAttribute('data-session-id')),
      hasEllipsis: Boolean(document.querySelector('.more')),
      teamMenu: Boolean(document.querySelector('[data-team-menu]')),
      memberMenu: Boolean(document.querySelector('[data-member-menu]')),
      sessionMenu: Boolean(document.querySelector('[data-session-menu]')),
      modal: document.querySelector('[data-mgmt-modal]')?.getAttribute('data-mgmt-kind') ?? null,
      modalText: document.querySelector('[data-mgmt-modal]')?.innerText ?? null,
      notices: [...document.querySelectorAll('[data-system-notice]')].map((el) => el.innerText),
      teamCards: [...document.querySelectorAll('[data-team-card]')].map(
        (el) => el.getAttribute('data-org-name')
      ),
      // 0 团队时侧栏团队区只剩一行空文案（旧的 data-no-teams 标记已删）。
      teamEmptyText: document.querySelector('[data-team-empty]')?.innerText ?? null,
      pendingCards: document.querySelectorAll('[data-proposal-status="pending"]').length
    })`)
  },
  async snapshot() {
    return evaluate(`window.raya.org.getSnapshot().then((s) => ({
      current: s.currentOrganizationId,
      orgs: s.organizations.map((o) => ({ id: o.id, name: o.name, bots: o.bots.map((b) => ({ id: b.id, name: b.name, chief: b.isChief })) })),
      pending: s.pendingProposals.map((p) => ({ id: p.id, kind: p.kind, title: p.title })),
      recent: s.recentProposals.slice(0, 6).map((p) => ({ id: p.id, kind: p.kind, title: p.title, status: p.status })),
      tasks: s.tasks.length,
      unarchivedByBot: Object.fromEntries(s.organizations.flatMap((o) => o.bots).map((b) => [b.name, s.tasks.filter((t) => t.executorBotId === b.id && t.status !== 'archived').length]))
    }))`)
  },
  async click() {
    const ok = await evaluate(`(() => {
      const el = document.querySelector(${JSON.stringify(arg)})
      if (!el) return false
      el.click()
      return true
    })()`)
    if (!ok) throw new Error(`找不到元素：${arg}`)
    await new Promise((r) => setTimeout(r, 250))
    return commands.state()
  },
  async context() {
    const side = arg2 ?? 'right'
    const ok = await evaluate(`(() => {
      const el = document.querySelector(${JSON.stringify(arg)})
      if (!el) return false
      const r = el.getBoundingClientRect()
      const x = ${JSON.stringify(side)} === 'right' ? r.right + 6 : r.left + 12
      el.dispatchEvent(new MouseEvent('contextmenu', {
        bubbles: true, cancelable: true, clientX: x, clientY: r.top + 8
      }))
      return true
    })()`)
    if (!ok) throw new Error(`找不到元素：${arg}`)
    await new Promise((r) => setTimeout(r, 200))
    return commands.state()
  },
  async set() {
    const ok = await evaluate(`(() => {
      const el = document.querySelector(${JSON.stringify(arg)})
      if (!el) return false
      const setter = Object.getOwnPropertyDescriptor(
        el.tagName === 'SELECT' ? HTMLSelectElement.prototype : HTMLInputElement.prototype,
        'value'
      ).set
      setter.call(el, ${JSON.stringify(arg2 ?? '')})
      el.dispatchEvent(new Event(el.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }))
      return true
    })()`)
    if (!ok) throw new Error(`找不到元素：${arg}`)
    return { value: await evaluate(`document.querySelector(${JSON.stringify(arg)}).value`) }
  },
  async chat() {
    const text = arg2 ?? arg
    const conversationId = arg2 ? arg : 'main'
    return evaluate(`window.raya.chat.send(${JSON.stringify(conversationId)}, ${JSON.stringify(text)}).then((s) => ({ phase: s.phase, messages: s.messages.length }))`)
  },
  async fixture() {
    const raw = arg.startsWith('@') ? await readFile(arg.slice(1), 'utf8') : arg
    const payload = JSON.parse(raw)
    await writeFixture(payload)
    await waitFor(`document.querySelector('[data-proposal-status="pending"]')`, 12000)
    return commands.state()
  },
  async uiConfirm() {
    await evaluate(`document.querySelector('[data-mgmt-confirm]')?.click()`)
    await waitFor(`!document.querySelector('[data-mgmt-modal]')`, 15000)
    return commands.state()
  },
  async uiCancel() {
    await evaluate(`(document.querySelector('[data-mgmt-cancel]') || document.querySelector('[data-mgmt-know]'))?.click()`)
    await new Promise((r) => setTimeout(r, 200))
    return commands.state()
  },
  async cardConfirm() {
    await evaluate(`document.querySelector('[data-action="confirm"]')?.click()`)
    await waitFor(`!document.querySelector('[data-proposal-status="pending"]')`, 15000)
    return commands.state()
  },
  async wait() {
    await waitFor(arg, Number(arg2 ?? 10000))
    return commands.state()
  },
  async eval() {
    return evaluate(arg)
  }
}

if (!commands[command]) throw new Error(`未知命令：${command}`)
const result = await commands[command]()
console.log(JSON.stringify(result, null, 2))
socket.close()
