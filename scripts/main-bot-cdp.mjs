/**
 * Main bot / 组织管理验收辅助脚本（仅开发/验收使用）。
 *
 * 通过 Electron 的远程调试端口（electron-vite --remoteDebuggingPort）操作 renderer：
 * - 读取当前主区域、组织列表、bot 列表、待确认面板；
 * - 切换 Main bot / 组织 Chief；
 * - 发送消息、等待生成结束、确认或拒绝变更；
 * - 导出界面状态 JSON。
 *
 * 用法：
 *   npm run dev -- --remoteDebuggingPort 9222
 *   node scripts/main-bot-cdp.mjs state
 *   node scripts/main-bot-cdp.mjs main
 *   node scripts/main-bot-cdp.mjs send "列出当前组织和 bot"
 *   node scripts/main-bot-cdp.mjs wait 180
 *   node scripts/main-bot-cdp.mjs confirm
 *   node scripts/main-bot-cdp.mjs org org-xxxx
 *   node scripts/main-bot-cdp.mjs dump _accept/main-bot/transcript.raw.json
 */
import { writeFile } from 'node:fs/promises'

const port = Number(process.env.RAYA_CDP_PORT ?? 9222)
const command = process.argv[2] ?? 'state'
const arg = process.argv[3]

const targets = await fetch(`http://127.0.0.1:${port}/json/list`).then((response) => response.json())
const page = targets.find((target) => target.type === 'page' && target.url.includes('localhost'))
if (!page) {
  throw new Error(`没有找到 Raya renderer 页面（port ${port}）。`)
}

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

async function readState() {
  return evaluate(`(() => {
    const root = document.querySelector('[data-chat-phase]')
    const messages = [...document.querySelectorAll('.chat-message')].map((el) => ({
      id: el.dataset.messageId,
      role: el.dataset.role,
      status: el.dataset.status,
      text: el.querySelector('.message-bubble p:not(.message-placeholder)')?.innerText ?? ''
    }))
    const notices = [...document.querySelectorAll('.system-notice[data-role="system"]')].map((el) => ({
      role: 'system',
      status: el.dataset.status,
      text: el.innerText.replace(/^[!i]\\s*/, '')
    }))
    const proposalEl = document.querySelector('.proposal-modal')
    const proposal = proposalEl ? {
      id: proposalEl.dataset.proposalId,
      kind: proposalEl.dataset.proposalKind,
      title: proposalEl.querySelector('h2')?.innerText ?? null,
      summary: proposalEl.querySelector('.proposal-header p')?.innerText ?? null,
      changes: [...proposalEl.querySelectorAll('.proposal-change')].map((el) => ({
        label: el.querySelector('.proposal-change-label')?.innerText ?? '',
        before: el.querySelector('.proposal-before')?.innerText ?? null,
        after: el.querySelector('.proposal-after')?.innerText ?? null
      })),
      warnings: [...proposalEl.querySelectorAll('.proposal-warnings li')].map((el) => el.innerText),
      error: proposalEl.querySelector('.proposal-error')?.innerText?.replace(/^[!i]\\s*/, '') ?? null
    } : null
    const organizations = [...document.querySelectorAll('[data-org-id]')].map((el) => ({
      id: el.dataset.orgId,
      name: el.dataset.orgName,
      current: el.dataset.current === 'true',
      active: el.classList.contains('is-active')
    }))
    const bots = [...document.querySelectorAll('[data-bot-id]')].map((el) => ({
      id: el.dataset.botId,
      name: el.dataset.botName,
      chief: el.dataset.botChief === 'true',
      active: el.classList.contains('is-active')
    }))
    const mainEntry = document.querySelector('[data-main-bot-entry]')
    const activeOrg = organizations.find((org) => org.active) ?? null
    const tasks = [...document.querySelectorAll('[data-task-panel] [data-task-id]')].map((el) => ({
      id: el.dataset.taskId,
      status: el.dataset.taskStatus,
      dispatcher: el.dataset.taskDispatcher,
      executor: el.dataset.taskExecutor,
      title: el.querySelector('.task-row-title > span')?.innerText ?? '',
      reminder: el.querySelector('.task-row-reminder')?.innerText ?? null,
      canOpen: Boolean(el.querySelector('button')),
      archived: Boolean(el.querySelector('[data-action="view-archive"]'))
    }))
    const taskFeed = [...document.querySelectorAll('[data-task-feed] [data-task-id]')].map((el) => ({
      id: el.dataset.taskId,
      status: el.dataset.taskStatus,
      title: el.querySelector('.task-feed-title')?.innerText ?? '',
      meta: el.querySelector('.task-feed-meta')?.innerText ?? '',
      event: el.querySelector('.task-feed-event')?.innerText ?? null
    }))
    const archives = [...document.querySelectorAll('[data-archive-panel] button[data-archive-id]')].map((el) => ({
      id: el.dataset.archiveId,
      taskId: el.dataset.archiveTaskId,
      title: el.querySelector('.archive-index-title')?.innerText ?? '',
      meta: el.querySelector('.archive-index-meta')?.innerText ?? ''
    }))
    const archiveOverlay = document.querySelector('[data-archive-overlay]')
    const archiveModal = archiveOverlay ? {
      id: archiveOverlay.querySelector('[data-archive-id]')?.dataset.archiveId ?? null,
      taskId: archiveOverlay.querySelector('[data-archive-id]')?.dataset.archiveTaskId ?? null,
      title: archiveOverlay.querySelector('h2')?.innerText ?? null,
      content: archiveOverlay.querySelector('[data-archive-content]')?.innerText ?? ''
    } : null
    const taskModal = document.querySelector('[data-new-task-overlay]')
    return {
      title: document.title,
      health: document.querySelector('.runtime-pill.status-ready .runtime-pill-label')?.innerText ?? null,
      conversation: {
        id: root?.dataset.conversationId ?? null,
        kind: root?.dataset.agentKind ?? null,
        phase: root?.dataset.chatPhase ?? 'unknown',
        sending: root?.dataset.chatSending === 'true',
        taskId: root?.dataset.taskId || null,
        taskStatus: root?.dataset.taskStatus || null,
        pendingProposals: Number(root?.dataset.pendingProposals ?? 0)
      },
      heading: document.querySelector('.chief-heading h1')?.innerText ?? null,
      subheading: document.querySelector('.chief-heading p')?.innerText ?? null,
      phasePill: document.querySelector('.session-pill .runtime-pill-label')?.innerText ?? null,
      statusText: document.querySelector('.session-pill')?.title ?? null,
      sendButton: document.querySelector('.send-button')?.innerText?.trim() ?? null,
      messages,
      notices,
      proposal,
      organizations,
      bots,
      mainBot: mainEntry ? {
        name: mainEntry.querySelector('.role-name')?.innerText ?? null,
        active: mainEntry.classList.contains('is-active')
      } : null,
      activeOrg,
      currentOrg: organizations.find((org) => org.current) ?? null,
      sidebarPending: document.querySelector('[data-pending-count]')?.innerText ?? null,
      tasks,
      taskFeed,
      archives,
      archiveModal,
      taskModal: taskModal ? {
        botId: taskModal.querySelector('[data-new-task-bot]')?.dataset.newTaskBot ?? null,
        title: taskModal.querySelector('h2')?.innerText ?? null,
        error: taskModal.querySelector('.system-notice.is-error')?.innerText ?? null
      } : null
    }
  })()`)
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function waitFor(label, predicate, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  let last = null
  while (Date.now() < deadline) {
    last = await readState()
    if (predicate(last)) return last
    await sleep(350)
  }
  throw new Error(`等待「${label}」超时。最后状态：${JSON.stringify(last)}`)
}

function print(value) {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`)
}

async function fillAndSend(text) {
  const before = await readState()
  if (before.conversation.phase === 'streaming' || before.conversation.phase === 'cancelling') {
    throw new Error(`当前正在生成（${before.conversation.phase}），不能发送新消息。`)
  }
  if (before.conversation.phase === 'starting') {
    await waitFor('会话创建完成', (state) => state.conversation.phase !== 'starting', 90_000)
  }

  const payload = JSON.stringify(text)
  const filled = await evaluate(`(() => {
    const input = document.querySelector('.composer-input')
    if (!input) return false
    const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set
    setter.call(input, ${payload})
    input.dispatchEvent(new Event('input', { bubbles: true }))
    return true
  })()`)
  if (!filled) throw new Error('找不到输入框。')

  await sleep(150)
  const clicked = await evaluate(`(() => {
    const button = [...document.querySelectorAll('.send-button')].find((item) => item.innerText.includes('发送'))
    if (!button || button.disabled) return false
    button.click()
    return true
  })()`)
  if (!clicked) throw new Error('发送按钮不可用。')

  return waitFor(
    '进入生成中',
    (state) =>
      state.conversation.phase === 'streaming' ||
      state.conversation.phase === 'error' ||
      (state.conversation.phase === 'ready' &&
        !state.conversation.sending &&
        state.messages.length >= before.messages.length + 2),
    40_000
  )
}

try {
  switch (command) {
    case 'state': {
      print(await readState())
      break
    }

    case 'main': {
      const clicked = await evaluate(`(() => {
        const el = document.querySelector('[data-main-bot-entry]')
        if (!el) return false
        el.click()
        return true
      })()`)
      if (!clicked) throw new Error('找不到 Main bot 入口。')
      print(await waitFor('进入 Main bot 会话', (value) => value.conversation.kind === 'main', 15_000))
      break
    }

    case 'org': {
      if (!arg) throw new Error('org 需要一个组织 id 或名称参数。')
      const payload = JSON.stringify(arg)
      const clicked = await evaluate(`(() => {
        const target = ${payload}
        const el = [...document.querySelectorAll('[data-org-id]')].find(
          (item) => item.dataset.orgId === target || item.dataset.orgName === target
        )
        if (!el) return false
        el.click()
        return true
      })()`)
      if (!clicked) throw new Error(`找不到组织「${arg}」。`)
      print(
        await waitFor(
          '进入组织 Chief 会话',
          (value) => value.conversation.kind === 'chief' && value.activeOrg?.name === arg,
          20_000
        )
      )
      break
    }

    case 'send': {
      if (!arg) throw new Error('send 需要一段文本参数。')
      print(await fillAndSend(arg))
      break
    }

    case 'wait': {
      const timeoutMs = Number(arg ?? 180) * 1000
      print(
        await waitFor(
          '生成结束',
          (value) =>
            value.conversation.phase !== 'starting' &&
            value.conversation.phase !== 'streaming' &&
            value.conversation.phase !== 'cancelling' &&
            !value.conversation.sending,
          timeoutMs
        )
      )
      break
    }

    case 'wait-proposal': {
      const timeoutMs = Number(arg ?? 120) * 1000
      print(await waitFor('出现待确认面板', (value) => value.proposal !== null, timeoutMs))
      break
    }

    case 'confirm': {
      const clicked = await evaluate(`(() => {
        const button = document.querySelector('.proposal-modal [data-action="confirm"]')
        if (!button || button.disabled) return false
        button.click()
        return true
      })()`)
      if (!clicked) throw new Error('确认按钮不可用。')
      await waitFor('确认完成', (value) => value.proposal === null, 30_000)
      print(
        await waitFor(
          '生成结束',
          (value) => value.conversation.phase !== 'streaming' && !value.conversation.sending,
          180_000
        )
      )
      break
    }

    case 'reject': {
      const clicked = await evaluate(`(() => {
        const button = document.querySelector('.proposal-modal [data-action="reject"]')
        if (!button || button.disabled) return false
        button.click()
        return true
      })()`)
      if (!clicked) throw new Error('拒绝按钮不可用。')
      await waitFor('拒绝完成', (value) => value.proposal === null, 30_000)
      print(
        await waitFor(
          '生成结束',
          (value) => value.conversation.phase !== 'streaming' && !value.conversation.sending,
          180_000
        )
      )
      break
    }

    case 'dump': {
      if (!arg) throw new Error('dump 需要一个输出路径参数。')
      const state = await readState()
      await writeFile(arg, JSON.stringify(state, null, 2), 'utf8')
      process.stdout.write(`已导出：${arg}\n`)
      break
    }

    case 'new': {
      const clicked = await evaluate(`(() => {
        const button = [...document.querySelectorAll('.session-button')].find((item) => item.innerText.includes('新对话'))
        if (!button || button.disabled) return false
        button.click()
        return true
      })()`)
      if (!clicked) throw new Error('新对话按钮不可用。')
      print(
        await waitFor(
          '新会话就绪',
          (value) => value.conversation.phase !== 'starting' && value.messages.length === 0,
          90_000
        )
      )
      break
    }

    case 'start-task': {
      // 参数：bot 名称/id、任务说明；标题可选地用第 4 个参数传入。
      const botRef = process.argv[3]
      const instructions = process.argv[4]
      const title = process.argv[5] ?? ''
      if (!botRef || !instructions) {
        throw new Error('start-task 需要 <bot 名称或 id> <任务说明> [标题] 参数。')
      }
      const botPayload = JSON.stringify(botRef)
      const clicked = await evaluate(`(() => {
        const target = ${botPayload}
        const card = [...document.querySelectorAll('[data-bot-id]')].find(
          (item) => item.dataset.botId === target || item.dataset.botName === target
        )
        const button = card?.querySelector('[data-start-task-bot]')
        if (!button) return false
        button.click()
        return true
      })()`)
      if (!clicked) throw new Error(`找不到 bot「${botRef}」的新任务入口。`)
      await waitFor('任务弹窗出现', (value) => value.taskModal !== null, 15_000)

      const titlePayload = JSON.stringify(title)
      const instructionsPayload = JSON.stringify(instructions)
      const filled = await evaluate(`(() => {
        const overlay = document.querySelector('[data-new-task-overlay]')
        if (!overlay) return false
        const title = overlay.querySelector('.task-input')
        const textarea = overlay.querySelector('.task-textarea')
        const setValue = (el, value) => {
          const proto = el instanceof HTMLTextAreaElement
            ? window.HTMLTextAreaElement.prototype
            : window.HTMLInputElement.prototype
          const setter = Object.getOwnPropertyDescriptor(proto, 'value').set
          setter.call(el, value)
          el.dispatchEvent(new Event('input', { bubbles: true }))
        }
        setValue(title, ${titlePayload})
        setValue(textarea, ${instructionsPayload})
        return true
      })()`)
      if (!filled) throw new Error('无法填写任务弹窗。')
      await sleep(150)
      const submitted = await evaluate(`(() => {
        const button = document.querySelector('[data-new-task-overlay] [data-action="start-task"]')
        if (!button || button.disabled) return false
        button.click()
        return true
      })()`)
      if (!submitted) throw new Error('任务提交按钮不可用。')
      print(
        await waitFor(
          '进入用户任务会话',
          (value) =>
            value.conversation.kind === 'task' &&
            value.taskModal === null &&
            Boolean(value.conversation.taskId),
          120_000
        )
      )
      break
    }

    case 'task': {
      if (!arg) throw new Error('task 需要一个 taskId 参数。')
      const payload = JSON.stringify(arg)
      const clicked = await evaluate(`(() => {
        const target = ${payload}
        const row = document.querySelector('[data-task-panel] [data-task-id="' + target + '"]')
        const button = [...(row?.querySelectorAll('button') ?? [])].find(
          (item) => item.innerText.includes('打开任务')
        )
        if (!button) return false
        button.click()
        return true
      })()`)
      if (!clicked) throw new Error(`找不到可打开的任务「${arg}」。`)
      print(
        await waitFor(
          '进入任务会话',
          (value) => value.conversation.kind === 'task' && value.conversation.taskId === arg,
          30_000
        )
      )
      break
    }

    case 'archive-task': {
      if (!arg) throw new Error('archive-task 需要一个 taskId 参数。')
      const payload = JSON.stringify(arg)
      const clicked = await evaluate(`(() => {
        const target = ${payload}
        const row = document.querySelector('[data-task-panel] [data-task-id="' + target + '"]')
        const button = row?.querySelector('[data-action="archive-task"]')
        if (!button || button.disabled) return false
        button.click()
        return true
      })()`)
      if (!clicked) throw new Error(`任务「${arg}」没有可用的归档按钮。`)
      print(
        await waitFor(
          '归档正文打开',
          (value) => value.archiveModal !== null && value.archiveModal.content.length > 0,
          60_000
        )
      )
      break
    }

    case 'view-archive': {
      if (!arg) throw new Error('view-archive 需要一个 archiveId 参数。')
      const payload = JSON.stringify(arg)
      const clicked = await evaluate(`(() => {
        const target = ${payload}
        const button = document.querySelector(
          '[data-archive-panel] button[data-archive-id="' + target + '"]'
        )
        if (!button || button.disabled) return false
        button.click()
        return true
      })()`)
      if (!clicked) throw new Error(`找不到归档「${arg}」。`)
      print(
        await waitFor(
          '归档正文打开',
          (value) => value.archiveModal !== null && value.archiveModal.content.length > 0,
          30_000
        )
      )
      break
    }

    case 'close-archive': {
      const clicked = await evaluate(`(() => {
        const button = [...document.querySelectorAll('[data-archive-overlay] button')].find(
          (item) => item.innerText.includes('关闭')
        )
        if (!button) return false
        button.click()
        return true
      })()`)
      if (!clicked) throw new Error('没有可关闭的归档弹窗。')
      await waitFor('归档弹窗关闭', (value) => value.archiveModal === null, 15_000)
      print(await readState())
      break
    }

    case 'eval': {
      if (!arg) throw new Error('eval 需要一段 JavaScript 表达式。')
      print(await evaluate(arg))
      break
    }

    default:
      throw new Error(`未知命令：${command}`)
  }
} finally {
  socket.close()
}
