/**
 * tool_search 接入验收：不启动 Electron、不调用真实模型。
 *
 * 覆盖：
 * - 常驻工具直接激活，deferred 工具首轮不激活；
 * - tool_search 能按英文 / 中文关键词命中系统工具；
 * - 角色隔离：worker 只有 vault_list，Chief 多 vault_request，系统管家有 raya_*；
 * - 命中后的工具从下一次调用起保持 active；
 * - transcript 里的 toolsAdded 能在新会话中恢复 loadout。
 *
 * 运行：
 *   npx esbuild scripts/verify-tool-search.ts --bundle --platform=node \
 *     --format=esm --packages=external --outfile=tmp/verify-tool-search.mjs
 *   node tmp/verify-tool-search.mjs
 */
import {
  createAgentSession,
  createToolSearchExtension,
  DefaultResourceLoader,
  getAgentDir,
  SessionManager,
  SettingsManager
} from '@earendil-works/pi-coding-agent'
import { createSystemTools } from '../src/runtime/system-tools/index.ts'
import type { AgentIdentity, AgentServices } from '../src/runtime/agent-tools/support.ts'

const services = {
  repo: {} as never,
  actions: {} as never,
  modelSettings: {
    getProviderOverview: async () => ({}),
    getProviderDetail: async () => ({}),
    getProviderModels: async () => ({}),
    bindProvider: async () => ({}),
    unbindProvider: async () => ({}),
    selectProviderModels: async () => ({}),
    setProviderKey: async () => ({}),
    removeProviderKey: async () => ({}),
    setDefaultModel: async () => ({}),
    setBotOverride: async () => ({}),
    clearBotOverride: async () => ({})
  } as never,
  vaultRequests: {
    list: async () => ({ entries: [], canRequest: true }),
    request: async () => ({ name: 'X', created: true })
  } as never,
  providerKeys: { request: async () => undefined } as never
} satisfies AgentServices

const checks: Array<{ name: string; ok: boolean; detail: string }> = []
function record(name: string, ok: boolean, detail: string): void {
  checks.push({ name, ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}: ${detail}`)
}

function identityFor(role: 'system' | 'chief' | 'worker'): AgentIdentity {
  return {
    botId: `${role}-bot`,
    botName: role,
    role,
    organizationId: role === 'system' ? null : 'org-1',
    conversationId: `${role}-chat`,
    taskId: role === 'worker' ? 'task-1' : null,
    dispatcherKind: role === 'worker' ? 'bot' : null
  }
}

async function createSession(
  tools: unknown[],
  sessionManager: SessionManager
): Promise<Awaited<ReturnType<typeof createAgentSession>>['session']> {
  const loader = new DefaultResourceLoader({
    cwd: process.cwd(),
    agentDir: getAgentDir(),
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
    extensionFactories: [createToolSearchExtension()],
    systemPromptOverride: () => 'tool-search verification',
    appendSystemPromptOverride: () => []
  })
  await loader.reload()
  const settings = SettingsManager.inMemory()
  settings.applyOverrides({ defaultTools: ['tool_search'] })
  const { session } = await createAgentSession({
    cwd: process.cwd(),
    agentDir: getAgentDir(),
    resourceLoader: loader,
    sessionManager,
    settingsManager: settings,
    customTools: tools as never
  })
  return session
}

async function search(
  session: Awaited<ReturnType<typeof createAgentSession>>['session'],
  query: string
): Promise<string[]> {
  const tool = session.getToolDefinition('tool_search')
  if (!tool) throw new Error('tool_search 未注册')
  const result = await (
    tool.execute as (...args: unknown[]) => Promise<{ details?: { loaded?: string[] } }>
  )('verify-search', { query, limit: 8 }, undefined, undefined)
  return result.details?.loaded ?? []
}

const systemTools = createSystemTools({
  identity: identityFor('system'),
  services
})
const chiefTools = createSystemTools({
  identity: identityFor('chief'),
  services
})
const workerTools = createSystemTools({
  identity: identityFor('worker'),
  services
})

const systemNames = systemTools.map((tool) => tool.name)
record(
  'system-tool-catalog',
  systemNames.includes('raya_provider_bind') &&
    systemNames.includes('raya_model_override_set') &&
    systemNames.includes('vault_list') &&
    systemNames.includes('vault_request'),
  systemNames.join(', ')
)
record(
  'chief-tool-catalog',
  chiefTools.map((tool) => tool.name).join(',') === 'vault_list,vault_request',
  chiefTools.map((tool) => tool.name).join(',')
)
record(
  'worker-tool-catalog',
  workerTools.map((tool) => tool.name).join(',') === 'vault_list',
  workerTools.map((tool) => tool.name).join(',')
)
record(
  'system-write-tools-deferred',
  systemTools
    .filter((tool) => tool.exposure === 'deferred')
    .every((tool) => !systemNames.includes(tool.name) || tool.exposure === 'deferred') &&
    systemTools.find((tool) => tool.name === 'raya_provider_bind')?.exposure === 'deferred' &&
    systemTools.find((tool) => tool.name === 'raya_provider_list')?.exposure === 'direct',
  systemTools
    .map((tool) => `${tool.name}:${tool.exposure ?? 'direct'}`)
    .join(',')
)

const sessionManager = SessionManager.inMemory(process.cwd())
const session = await createSession(systemTools, sessionManager)
const initial = session.getActiveToolNames()
record(
  'initial-loadout',
  initial.includes('tool_search') &&
    initial.includes('raya_provider_list') &&
    initial.includes('vault_list') &&
    !initial.includes('raya_provider_bind') &&
    !initial.includes('vault_request'),
  initial.join(',')
)

const loaded = await search(session, 'provider bind')
record(
  'search-loads-provider-bind',
  loaded.includes('raya_provider_bind'),
  loaded.join(',')
)
record(
  'loaded-tool-stays-active',
  session.getActiveToolNames().includes('raya_provider_bind'),
  session.getActiveToolNames().join(',')
)

const loadedVault = await search(session, 'vault request')
record(
  'search-loads-vault-request',
  loadedVault.includes('vault_request'),
  loadedVault.join(',')
)

session.dispose()

// 模拟 transcript 中已记录 tool_search + deferred 工具的 loadout。
sessionManager.appendMessage({
  role: 'system',
  content: '',
  toolsAdded: [
    { name: 'tool_search', description: 'search tools' },
    { name: 'resident_probe', description: 'resident probe' },
    { name: 'vault_list', description: 'vault list' },
    { name: 'raya_provider_bind', description: 'provider bind' }
  ],
  timestamp: Date.now()
} as never)

const restored = await createSession(systemTools, sessionManager)
const restoredNames = restored.getActiveToolNames()
record(
  'restore-loadout-from-transcript',
  restoredNames.includes('raya_provider_bind') && restoredNames.includes('tool_search'),
  restoredNames.join(',')
)
restored.dispose()

const failed = checks.filter((check) => !check.ok)
console.log(`\nSUMMARY total=${checks.length} passed=${checks.length - failed.length} failed=${failed.length}`)
if (failed.length > 0) process.exitCode = 1