/**
 * 供应商 / 模型验收辅助：通过 CDP 驱动 renderer 并读取结构化状态。
 * 用法: node scripts/providers-models-cdp.mjs <command> [arg] [arg2]
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

const port = Number(process.env.RAYA_CDP_PORT ?? 9222)
const command = process.argv[2] ?? 'state'
const arg = process.argv[3]
const arg2 = process.argv[4]
const fixturePath =
  process.env.RAYA_ACCEPT_PROPOSE_PATH ??
  join(process.cwd(), 'tmp', 'providers-models', 'isolated', 'accept-propose.json')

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

const stateExpression = `(() => {
  const q = (s) => document.querySelector(s)
  const t = (s) => q(s)?.innerText ?? null
  const attrs = (s, a) => [...document.querySelectorAll(s)].map((el) => el.getAttribute(a))
  return {
    title: document.title,
    settingsShell: Boolean(q('[data-settings-shell]')),
    subtitle: t('[data-settings-subtitle]'),
    doneButton: t('[data-settings-done]'),
    settingsIconActive: q('[data-foot-settings]')?.getAttribute('aria-pressed') ?? null,
    mainBotActive: Boolean(q('.nav-main.active')),
    sessionActive: document.querySelectorAll('.session-item.active').length,
    categories: attrs('[data-settings-nav] .settings-cat', 'data-settings-cat'),
    activeCategory: q('[data-settings-nav] .settings-cat.active')?.getAttribute('data-settings-cat') ?? null,
    saveFooter: Boolean(q('[data-settings-save]')),
    view: q('[data-settings-view]')?.getAttribute('data-settings-view') ?? null,
    viewHeading: t('[data-settings-view] h2'),
    viewLead: t('[data-settings-view] .settings-lead'),
    providerRows: attrs('[data-settings-provider-row]', 'data-settings-provider-row'),
    providerMeta: [...document.querySelectorAll('[data-settings-provider-row] .pmeta')].map((el) => el.innerText),
    addProviders: [...document.querySelectorAll('[data-settings-add-provider] option')].map((el) => ({ value: el.value, text: el.innerText })),
    addProvider: q('[data-settings-add-provider]')?.value ?? null,
    addExtraVisible: Boolean(q('[data-settings-add-extra]')),
    addKeyType: q('[data-settings-add-key]')?.type ?? null,
    addKeyStatus: t('[data-settings-add-key-status]'),
    addModels: [...document.querySelectorAll('[data-settings-add-model]')].map((el) => ({ id: el.getAttribute('data-settings-add-model'), checked: el.checked })),
    addCommitDisabled: q('[data-settings-add-commit]')?.disabled ?? null,
    editTitle: t('[data-settings-edit-title]'),
    editKeyType: q('[data-settings-edit-key]')?.type ?? null,
    editKeyPlaceholder: q('[data-settings-edit-key]')?.placeholder ?? null,
    editKeyStatus: t('[data-settings-edit-key-status]'),
    saveKeyDisabled: q('[data-settings-save-key]')?.disabled ?? null,
    editModels: [...document.querySelectorAll('[data-settings-preselect]')].map((el) => ({ id: el.getAttribute('data-settings-preselect'), checked: el.checked })),
    candidates: [...document.querySelectorAll('[data-settings-default] option')].map((el) => el.innerText),
    defaultModel: q('[data-settings-default]')?.value ?? null,
    overrideCount: document.querySelectorAll('[data-settings-override]').length,
    overrides: Object.fromEntries([...document.querySelectorAll('[data-settings-override]')].map((el) => [el.getAttribute('data-settings-override'), el.value])),
    blocked: q('[data-settings-blocked]')?.innerText ?? null,
    blockedButtons: [...document.querySelectorAll('[data-settings-blocked] button')].map((el) => el.innerText),
    removeConfirm: q('[data-settings-remove-confirm]')?.innerText ?? null,
    removeButtons: [...document.querySelectorAll('[data-settings-remove-confirm] button')].map((el) => ({ text: el.innerText, danger: el.classList.contains('btn-danger') })),
    keyUnsaved: q('[data-settings-key-unsaved]')?.innerText ?? null,
    keyUnsavedButtons: [...document.querySelectorAll('[data-settings-key-unsaved] button')].map((el) => ({ text: el.innerText, disabled: el.disabled })),
    pendingCards: document.querySelectorAll('[data-proposal-status="pending"]').length,
    proposalKinds: attrs('[data-proposal-kind]', 'data-proposal-kind')
  }
})()`

const commands = {
  async state() {
    return evaluate(stateExpression)
  },
  async settings() {
    return evaluate(`window.raya.settings.getModel().then((s) => ({ customized: s.customized, default: { providerId: s.defaultProviderId, modelId: s.defaultModelId }, overrides: s.overrides, candidates: s.candidates.map((c) => c.label), bound: s.boundProviders.map((p) => ({ id: p.providerId, name: p.name, configured: p.keyConfigured, preselected: p.preselected })), keyConfigured: s.keyConfigured, updatedAt: s.updatedAt }))`)
  },
  async catalog() {
    return evaluate(`window.raya.settings.getCatalog().then((c) => ({ source: c.source, error: c.error, providers: c.providers.filter((p) => ['deepseek','google','zai','openai'].includes(p.id)).map((p) => ({ id: p.id, name: p.name, keyRequired: p.keyRequired, configured: p.configured, models: p.models.slice(0, 10) })) }))`)
  },
  async snapshot() {
    return evaluate(`window.raya.org.getSnapshot().then((s) => ({ orgs: s.organizations.map((o) => o.name), tasks: s.tasks.length, pending: s.pendingProposals.map((p) => ({ id: p.id, kind: p.kind, title: p.title, summary: p.summary, changes: p.changes })), recent: s.recentProposals.slice(0, 8).map((p) => ({ kind: p.kind, status: p.status, title: p.title, resultText: p.resultText })) }))`)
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
    await new Promise((r) => setTimeout(r, 250))
    return commands.state()
  },
  async setref() {
    const [providerId, modelId] = (arg2 ?? '').split('|')
    const value = `${providerId}\u0000${modelId}`
    const ok = await evaluate(`(() => {
      const el = document.querySelector(${JSON.stringify(arg)})
      if (!el) return false
      const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set
      setter.call(el, ${JSON.stringify(value)})
      el.dispatchEvent(new Event('change', { bubbles: true }))
      return true
    })()`)
    if (!ok) throw new Error(`找不到元素：${arg}`)
    await new Promise((r) => setTimeout(r, 350))
    return commands.state()
  },
  async toggle() {
    const ok = await evaluate(`(() => {
      const el = document.querySelector(${JSON.stringify(arg)})
      if (!el) return false
      el.click()
      return true
    })()`)
    if (!ok) throw new Error(`找不到元素：${arg}`)
    await new Promise((r) => setTimeout(r, 350))
    return commands.state()
  },
  async apply() {
    const raw = arg.startsWith('@') ? await readFile(arg.slice(1), 'utf8') : arg
    const op = JSON.parse(raw)
    return evaluate(`window.raya.settings.applyOperation(${JSON.stringify(op)}).then((s) => ({ customized: s.customized, default: { providerId: s.defaultProviderId, modelId: s.defaultModelId }, candidates: s.candidates.map((c) => c.label), bound: s.boundProviders.map((p) => ({ id: p.providerId, configured: p.keyConfigured, preselected: p.preselected })) }))`)
  },
  async check() {
    return evaluate(`window.raya.settings.checkBlock(${JSON.stringify(arg)}, ${JSON.stringify(arg2 ?? '')})`)
  },
  async fixture() {
    const raw = arg.startsWith('@') ? await readFile(arg.slice(1), 'utf8') : arg
    const payload = JSON.parse(raw)
    await writeFixture(payload)
    await waitFor(`document.querySelector('[data-proposal-status="pending"]')`, 12000)
    return commands.snapshot()
  },
  /** 注入夹具但不等待卡片：用于验证安全失败时不产生卡片。 */
  async fixturepush() {
    const raw = arg.startsWith('@') ? await readFile(arg.slice(1), 'utf8') : arg
    const payload = JSON.parse(raw)
    await writeFixture(payload)
    return { written: fixturePath, kind: payload.kind }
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
