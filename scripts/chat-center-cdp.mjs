/**
 * 对话区居中验收辅助：通过 CDP 读取 renderer 的布局几何、切换画面。
 * 用法: node scripts/chat-center-cdp.mjs <command> [arg]
 * 设置 RAYA_MEASURE_OUT=<路径> 时把结果以 UTF-8 直接写入文件（不经 PowerShell 管道）。
 */
import { writeFileSync } from 'node:fs'

const port = Number(process.env.RAYA_CDP_PORT ?? 9222)
const command = process.argv[2] ?? 'measure'
const arg = process.argv[3]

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
    await new Promise((r) => setTimeout(r, 150))
  }
  throw new Error(`等待超时：${expression}`)
}

const box = (selector) => `(() => {
  const el = document.querySelector(${JSON.stringify(selector)})
  if (!el) return null
  const r = el.getBoundingClientRect()
  const cs = getComputedStyle(el)
  return {
    selector: ${JSON.stringify(selector)},
    x: Math.round(r.x * 10) / 10,
    width: Math.round(r.width * 10) / 10,
    left: Math.round(r.left * 10) / 10,
    right: Math.round(r.right * 10) / 10,
    paddingLeft: cs.paddingLeft,
    paddingRight: cs.paddingRight,
    text: (el.innerText || '').slice(0, 60)
  }
})()`

const stateExpression = `(() => ({
  title: document.title,
  kind: document.querySelector('[data-agent-kind]')?.getAttribute('data-agent-kind') ?? null,
  conversationId: document.querySelector('[data-conversation-id]')?.getAttribute('data-conversation-id') ?? null,
  messageCount: Number(document.querySelector('[data-message-count]')?.getAttribute('data-message-count') ?? 0),
  head: document.querySelector('.chat-head h1')?.innerText ?? null,
  modal: Boolean(document.querySelector('[data-task-conversation-modal]')),
  settings: Boolean(document.querySelector('[data-settings-shell]')),
  sessions: [...document.querySelectorAll('.session-item')].map((el) => el.innerText.split('\\n')[0]),
  // 团队区：卡片名 + 0 团队时的空文案（旧的 .team-menu 已随改版删掉）。
  teams: [...document.querySelectorAll('[data-team-card] .team-name')].map((el) => el.innerText),
  teamCards: document.querySelectorAll('[data-team-card]').length,
  teamEmptyText: document.querySelector('[data-team-empty]')?.innerText ?? null
}))()`

const measureExpression = `(() => {
  const root = document.querySelector('.conversation') ?? document.querySelector('.conversation-sheet')
  if (!root) return { error: '没有对话容器' }
  const rect = (el) => {
    if (!el) return null
    const r = el.getBoundingClientRect()
    return { left: Math.round(r.left * 10) / 10, right: Math.round(r.right * 10) / 10, width: Math.round(r.width * 10) / 10, center: Math.round((r.left + r.width / 2) * 10) / 10 }
  }
  const m = document.querySelector('.messages')
  const cs = m ? getComputedStyle(m) : null
  return {
    title: document.title,
    kind: document.querySelector('[data-agent-kind]')?.getAttribute('data-agent-kind') ?? null,
    modal: Boolean(document.querySelector('[data-task-conversation-modal]')),
    conversation: rect(root),
    messages: rect(m),
    messagesPadding: cs ? { left: cs.paddingLeft, right: cs.paddingRight } : null,
    dayRules: [...document.querySelectorAll('.day-rule')].map(rect),
    notices: [...document.querySelectorAll('.system-notice,.system-task-line')].map(rect),
    userBubbles: [...document.querySelectorAll('.msg.you .bubble')].map(rect),
    otherBubbles: [...document.querySelectorAll('.msg:not(.you) .bubble')].map(rect),
    composerBox: rect(document.querySelector('.composer .box')),
    composerPlaceholder: document.querySelector('.composer textarea')?.placeholder ?? null,
    proposals: [...document.querySelectorAll('[data-proposal-id]')].map(rect)
  }
})()`

const measureModalExpression = `(() => {
  const sheet = document.querySelector('[data-task-conversation-modal]')
  const m = document.querySelector('[data-modal-messages]')
  if (!sheet || !m) return { error: '没有只读任务会话弹窗' }
  const rect = (el) => {
    if (!el) return null
    const r = el.getBoundingClientRect()
    return { left: Math.round(r.left * 10) / 10, right: Math.round(r.right * 10) / 10, width: Math.round(r.width * 10) / 10, center: Math.round((r.left + r.width / 2) * 10) / 10 }
  }
  const cs = getComputedStyle(m)
  return {
    title: document.title,
    sheet: rect(sheet),
    messages: rect(m),
    messagesPadding: { left: cs.paddingLeft, right: cs.paddingRight },
    dayRules: [...m.querySelectorAll('.day-rule')].map(rect),
    notices: [...m.querySelectorAll('.system-notice,.system-task-line')].map(rect),
    userBubbles: [...m.querySelectorAll('.msg.you .bubble')].map(rect),
    otherBubbles: [...m.querySelectorAll('.msg:not(.you) .bubble')].map(rect),
    readOnlyText: document.querySelector('.conversation-sheet-foot')?.innerText ?? null
  }
})()`

const commands = {
  async state() {
    return evaluate(stateExpression)
  },
  async measure() {
    return evaluate(measureExpression)
  },
  async measureModal() {
    return evaluate(measureModalExpression)
  },
  async box() {
    return evaluate(box(arg))
  },
  async click() {
    const ok = await evaluate(`(() => { const el = document.querySelector(${JSON.stringify(arg)}); if (!el) return false; el.click(); return true; })()`)
    if (!ok) throw new Error(`找不到元素：${arg}`)
    await new Promise((r) => setTimeout(r, 350))
    return commands.state()
  },
  async eval() {
    return evaluate(arg)
  },
  async wait() {
    await waitFor(arg)
    return commands.state()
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
  async ready() {
    await waitFor(`document.querySelector('.conversation') || document.querySelector('[data-task-conversation-modal]')`)
    return commands.state()
  }
}

if (!commands[command]) throw new Error(`未知命令：${command}`)
const result = await commands[command]()
const out = process.env.RAYA_MEASURE_OUT
if (out) {
  writeFileSync(out, JSON.stringify(result, null, 2) + '\n', 'utf8')
  console.log(`wrote ${out}`)
} else {
  console.log(JSON.stringify(result, null, 2))
}
socket.close()
