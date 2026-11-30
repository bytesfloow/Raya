/**
 * 设置页 / 模型配置验收辅助：通过 CDP 驱动 renderer 并读取结构化状态。
 * 用法: node scripts/settings-model-cdp.mjs <command> [arg] [arg2]
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

const port = Number(process.env.RAYA_CDP_PORT ?? 9222)
const command = process.argv[2] ?? 'state'
const arg = process.argv[3]
const arg2 = process.argv[4]
const fixturePath =
  process.env.RAYA_ACCEPT_PROPOSE_PATH ??
  join(process.cwd(), 'tmp', 'settings-model', 'accept-propose.json')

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

async function waitFor(expression, timeoutMs = 12000) {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    if (await evaluate(`Boolean(${expression})`)) return true
    await new Promise((r) => setTimeout(r, 200))
  }
  throw new Error(`等待超时：${expression}`)
}

const stateExpression = `({
  title: document.title,
  settingsShell: Boolean(document.querySelector('[data-settings-shell]')),
  settingsHead: document.querySelector('.settings-head h1')?.innerText ?? null,
  doneButton: document.querySelector('[data-settings-done]')?.innerText ?? null,
  settingsIconActive: document.querySelector('[data-foot-settings]')?.getAttribute('aria-pressed') ?? null,
  mainBotActive: Boolean(document.querySelector('.nav-main.active')),
  chiefActive: Boolean(document.querySelector('.member-chief.active')),
  sessionActive: document.querySelectorAll('.session-item.active').length,
  categories: [...document.querySelectorAll('[data-settings-nav] .settings-cat')].map((el) => el.innerText),
  provider: document.querySelector('[data-settings-provider]')?.value ?? null,
  model: document.querySelector('[data-settings-model]')?.value ?? null,
  keyStatuses: Object.fromEntries([...document.querySelectorAll('[data-settings-key-status]')].map((el) => [el.getAttribute('data-settings-key-status'), el.innerText])),
  keyInputs: [...document.querySelectorAll('input[type=password][data-settings-key]')].map((el) => ({ provider: el.getAttribute('data-settings-key'), type: el.type, masked: el.value.length > 0 })),
  overrideCount: document.querySelectorAll('[data-settings-override]').length,
  overrides: Object.fromEntries([...document.querySelectorAll('[data-settings-override]')].map((el) => [el.getAttribute('data-settings-override'), el.value])),
  saveButton: document.querySelector('[data-settings-save]')?.innerText ?? null,
  saveConfirm: Boolean(document.querySelector('[data-settings-save-confirm]')),
  saveConfirmText: document.querySelector('[data-settings-save-confirm]')?.innerText ?? null,
  leaveConfirm: Boolean(document.querySelector('[data-settings-leave-confirm]')),
  leaveConfirmText: document.querySelector('[data-settings-leave-confirm]')?.innerText ?? null,
  pendingCards: document.querySelectorAll('[data-proposal-status=pending]').length,
  proposalKinds: [...document.querySelectorAll('[data-proposal-kind]')].map((el) => el.getAttribute('data-proposal-kind')),
  accountClickable: Boolean(document.querySelector('[data-foot-account]'))
})`

const commands = {
  async state() {
    return evaluate(stateExpression)
  },
  async settings() {
    return evaluate(`window.raya.settings.getModel().then((s) => ({ customized: s.customized, defaultProviderId: s.defaultProviderId, defaultModelId: s.defaultModelId, overrides: s.overrides, keyConfigured: s.keyConfigured, updatedAt: s.updatedAt }))`)
  },
  async catalog() {
    return evaluate(`window.raya.settings.getCatalog().then((c) => ({ source: c.source, error: c.error, providers: c.providers.map((p) => ({ id: p.id, name: p.name, keyRequired: p.keyRequired, configured: p.configured, modelCount: p.models.length })) }))`)
  },
  async snapshot() {
    return evaluate(`window.raya.org.getSnapshot().then((s) => ({ orgs: s.organizations.map((o) => o.name), tasks: s.tasks.map((t) => t.title), pending: s.pendingProposals.map((p) => ({ id: p.id, kind: p.kind, title: p.title, summary: p.summary, changes: p.changes })), recent: s.recentProposals.slice(0, 4).map((p) => ({ kind: p.kind, status: p.status, resultText: p.resultText })) }))`)
  },
  async click() {
    const ok = await evaluate(`(() => { const el = document.querySelector(${JSON.stringify(arg)}); if (!el) return false; el.click(); return true; })()`)
    if (!ok) throw new Error(`找不到元素：${arg}`)
    await new Promise((r) => setTimeout(r, 350))
    return commands.state()
  },
  async set() {
    const ok = await evaluate(`(() => {
      const el = document.querySelector(${JSON.stringify(arg)})
      if (!el) return false
      const proto = el.tagName === 'SELECT' ? HTMLSelectElement.prototype : HTMLInputElement.prototype
      const setter = Object.getOwnPropertyDescriptor(proto, 'value').set
      setter.call(el, ${JSON.stringify(arg2 ?? '')})
      el.dispatchEvent(new Event(el.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }))
      return true
    })()`)
    if (!ok) throw new Error(`找不到元素：${arg}`)
    return commands.state()
  },
  async chat() {
    const conversationId = arg ?? 'main'
    const text = arg2
    return evaluate(`window.raya.chat.send(${JSON.stringify(conversationId)}, ${JSON.stringify(text)}).then((s) => ({ phase: s.phase, messages: s.messages.map((m) => ({ role: m.role, text: m.text.slice(0, 400) })) }))`)
  },
  async fixture() {
    const raw = arg.startsWith('@') ? await readFile(arg.slice(1), 'utf8') : arg
    const payload = JSON.parse(raw)
    await writeFixture(payload)
    await waitFor(`document.querySelector('[data-proposal-status="pending"]')`, 12000)
    return commands.state()
  },
  async wait() {
    await waitFor(arg, Number(arg2 ?? 12000))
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
