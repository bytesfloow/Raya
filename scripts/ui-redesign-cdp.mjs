/**
 * UI 改版验收：通过 CDP 切换画面并触发确认卡片。
 * 用法: node scripts/ui-redesign-cdp.mjs <command> [arg]
 */
const port = Number(process.env.RAYA_CDP_PORT ?? 9222)
const command = process.argv[2] ?? 'state'
const arg = process.argv[3]
const arg2 = process.argv[4]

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

async function waitFor(expression, timeoutMs = 8000) {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    const value = await evaluate(`Boolean(${expression})`)
    if (value) return value
    await new Promise((r) => setTimeout(r, 200))
  }
  throw new Error(`等待超时：${expression}`)
}

const commands = {
  async state() {
    return evaluate(`(() => {
      const root = document.querySelector('[data-conversation-id],[data-archive-id],.workspace-loading')
      return {
        title: document.title,
        kind: document.querySelector('[data-agent-kind]')?.getAttribute('data-agent-kind') ?? null,
        conversationId: document.querySelector('[data-conversation-id]')?.getAttribute('data-conversation-id') ?? null,
        messageCount: Number(document.querySelector('[data-message-count]')?.getAttribute('data-message-count') ?? 0),
        pendingProposals: Number(document.querySelector('[data-pending-proposals]')?.getAttribute('data-pending-proposals') ?? 0),
        taskMenu: Boolean(document.querySelector('[data-team-menu]')),
        newTaskMenu: Boolean(document.querySelector('[data-new-task-menu]')),
        drawer: Boolean(document.querySelector('[data-task-drawer]')),
        archiveId: document.querySelector('[data-archive-id]')?.getAttribute('data-archive-id') ?? null,
        proposal: document.querySelector('[data-proposal-id]') ? {
          id: document.querySelector('[data-proposal-id]').getAttribute('data-proposal-id'),
          kind: document.querySelector('[data-proposal-id]').getAttribute('data-proposal-kind'),
          status: document.querySelector('[data-proposal-id]').getAttribute('data-proposal-status'),
          text: document.querySelector('[data-proposal-card],.card')?.innerText ?? ''
        } : null,
        head: document.querySelector('.chat-head h1')?.innerText ?? document.querySelector('.doc h1')?.innerText ?? null,
        team: document.querySelector('.team-name')?.innerText ?? null,
        hasArchiveButton: Boolean(document.querySelector('[data-user-archive]')),
        hasReadReport: Boolean(document.querySelector('[data-read-report]')),
        reportArchiveButtons: [...document.querySelectorAll('.report button')].map((el) => el.innerText)
      }
    })()`)
  },
  async click(selector) {
    const ok = await evaluate(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)})
      if (!el) return false
      el.click()
      return true
    })()`)
    if (!ok) throw new Error(`找不到元素：${selector}`)
    return { clicked: selector }
  },
  async main() {
    await evaluate(`document.querySelector('[data-main-bot-entry]')?.click()`)
    await waitFor(`document.querySelector('[data-agent-kind="main"]')`)
    return commands.state()
  },
  async chief() {
    await evaluate(`document.querySelector('[data-nav="chief"]')?.click()`)
    await waitFor(`document.querySelector('[data-agent-kind="chief"]')`)
    return commands.state()
  },
  async task() {
    await evaluate(`document.querySelector('[data-nav="task"]')?.click()`)
    await waitFor(`document.querySelector('[data-agent-kind="task"]')`)
    return commands.state()
  },
  async teamMenu() {
    // 改版后没有「团队下拉菜单」：侧栏的团队卡片就是切换入口，用 switchOrg <id> 或直接点卡片。
    const hasMenu = await evaluate(`Boolean(document.querySelector('[data-team-menu]'))`)
    if (!hasMenu) {
      const cardIds = await evaluate(
        `[...document.querySelectorAll('[data-team-card]')].map((el) => el.dataset.orgId)`
      )
      throw new Error(
        `团队下拉菜单已随改版删除，没有 [data-team-menu] 可点；请改用 switchOrg <团队 id> 或点侧栏团队卡片。` +
          `当前团队卡片：${cardIds.join('、') || '（侧栏还没有团队）'}。`
      )
    }
    return commands.state()
  },
  async newTaskMenu() {
    await evaluate(`document.querySelector('[data-new-task-menu]') || document.querySelector('[data-new-task-btn]')?.click()`)
    await waitFor(`document.querySelector('[data-new-task-menu]')`)
    return commands.state()
  },
  async closeMenus() {
    await evaluate(`(() => {
      if (document.querySelector('[data-new-task-menu]')) {
        document.querySelector('[data-new-task-btn]')?.click()
      }
      if (document.querySelector('[data-team-menu]')) {
        document.querySelector('[data-team-switch]')?.click()
      }
      return true
    })()`)
    await new Promise((r) => setTimeout(r, 250))
    return commands.state()
  },
  async drawer() {
    const open = await evaluate(`Boolean(document.querySelector('[data-task-drawer]'))`)
    if (!open) {
      await evaluate(`document.querySelector('[data-task-toggle]')?.click()`)
      await waitFor(`document.querySelector('[data-task-drawer]')`)
    }
    return commands.state()
  },
  async closeDrawer() {
    const open = await evaluate(`Boolean(document.querySelector('[data-task-drawer]'))`)
    if (open) await evaluate(`document.querySelector('[data-task-toggle]')?.click()`)
    return commands.state()
  },
  async confirm() {
    await evaluate(`document.querySelector('[data-action="confirm"]')?.click()`)
    await waitFor(`document.querySelector('[data-proposal-status="applied"]')`, 12000)
    return commands.state()
  },
  async reject() {
    await evaluate(`document.querySelector('[data-action="reject"]')?.click()`)
    await waitFor(`document.querySelector('[data-proposal-status="rejected"],[data-proposal-status="cancelled"]')`, 12000)
    return commands.state()
  },
  async openArchive() {
    const id = arg
    if (!id) throw new Error('需要 archive id')
    const ok = await evaluate(`(() => {
      if (!window.rayaUi?.openArchive) return false
      window.rayaUi.openArchive(${JSON.stringify(id)})
      return true
    })()`)
    if (!ok) throw new Error('rayaUi.openArchive 不可用')
    await waitFor(`document.querySelector('[data-archive-id="${id}"]')`, 8000)
    return commands.state()
  },
  async closeArchive() {
    await evaluate(`window.rayaUi?.closeArchive?.() || document.querySelector('[data-archive-back]')?.click()`)
    await new Promise((r) => setTimeout(r, 300))
    return commands.state()
  },
  async switchOrg() {
    const orgId = arg
    if (!orgId) throw new Error('需要 organization id')
    // 改版后没有「团队下拉菜单」：侧栏的团队卡片本身就是切换入口。
    const cardIds = await evaluate(
      `[...document.querySelectorAll('[data-team-card]')].map((el) => el.dataset.orgId)`
    )
    if (cardIds.length === 0) {
      const emptyText = await evaluate(
        `document.querySelector('[data-team-empty]')?.innerText ?? null`
      )
      throw new Error(
        `侧栏还没有任何团队，无法切换（0 团队时侧栏提示：${emptyText ?? '（缺少空文案）'}）：请先建一个团队。`
      )
    }
    if (!cardIds.includes(orgId)) {
      throw new Error(`找不到团队 ${orgId}：侧栏现有 ${cardIds.join('、')}。`)
    }
    const clicked = await evaluate(`(() => {
      const card = [...document.querySelectorAll('[data-team-card]')].find(
        (el) => el.dataset.orgId === ${JSON.stringify(orgId)}
      )
      if (!card) return false
      card.click()
      return true
    })()`)
    if (!clicked) throw new Error(`找不到团队卡片 ${orgId}`)
    await new Promise((r) => setTimeout(r, 500))
    return commands.state()
  },
  async snapshot() {
    return evaluate(`window.raya.org.getSnapshot().then((s) => ({
      current: s.currentOrganizationId,
      orgs: s.organizations.map((o) => ({ id: o.id, name: o.name })),
      pending: s.pendingProposals.map((p) => ({ id: p.id, kind: p.kind, title: p.title, status: p.status })),
      recent: s.recentProposals.slice(0, 5).map((p) => ({ id: p.id, kind: p.kind, title: p.title, status: p.status })),
      tasks: s.tasks.map((t) => ({ id: t.id, title: t.title, status: t.status, dispatcherKind: t.dispatcherKind, canOpen: t.canOpen, canArchiveByUser: t.canArchiveByUser })),
      archives: s.archives.map((a) => ({ id: a.id, title: a.title, taskId: a.taskId }))
    }))`)
  },
  async scroll() {
    const where = arg ?? 'bottom'
    return evaluate(`(() => {
      const scroller = document.querySelector('.messages')
      if (!scroller) return false
      if (${JSON.stringify(where)} === 'top') scroller.scrollTop = 0
      else if (${JSON.stringify(where)} === 'report') {
        const el = document.querySelector('.report')
        if (el) el.scrollIntoView({ block: 'center' })
      } else scroller.scrollTop = scroller.scrollHeight
      return true
    })()`)
  }
}

if (!commands[command]) {
  throw new Error(`未知命令：${command}`)
}
const result = await commands[command]()
console.log(JSON.stringify(result, null, 2))
socket.close()
