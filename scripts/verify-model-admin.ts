/**
 * 供应商管理员的 manage_model 验收（隔离库 + 真实 ModelSettingsService）。
 *
 * 证明三件事：
 * 1. set_default 走确认卡片：拒绝不生效、确认才生效，read_models get 能看到新默认；
 * 2. set_override 能给某个 worker 设覆盖，也能用空 provider / model 清除覆盖；
 * 3. 这个工具的参数表里没有任何能携带密钥的字段，provider_admin 也没有第二个写模型的入口：
 *    即使硬塞 apiKey，也不会走到 save_key，密钥文件与 keyConfigured 都不变。
 *
 * 不启动 Electron、不调用真实模型、不读 AppData：库里只有 tmp/verify-model-admin 下的隔离文件。
 *
 * 运行：
 *   npx esbuild scripts/verify-model-admin.ts --bundle --platform=node --format=esm \
 *     --outfile=tmp/verify-model-admin/verify-model-admin.mjs
 *   node tmp/verify-model-admin/verify-model-admin.mjs
 */
import { existsSync } from 'node:fs'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createOrganizationRepository } from '../src/persistence/index.ts'
import { ProposalService } from '../src/runtime/organization/proposals.ts'
import { ModelSettingsService } from '../src/runtime/settings/model-settings.ts'
import { createToolsForRole } from '../src/runtime/computer/toolset.ts'
import type { AgentIdentity } from '../src/runtime/agent-tools/support.ts'
import type { ToolResult } from '../src/runtime/agent-tools/result.ts'
import type { ModelSettingsOperation } from '../src/shared/model-settings.ts'
import type { ProposalView } from '../src/shared/organization.ts'

const OUTPUT_DIR = join(process.cwd(), 'tmp', 'verify-model-admin')
const WORK_DIR = join(OUTPUT_DIR, 'runtime-tmp')
const DB_PATH = join(WORK_DIR, 'raya.db')
const KEY_PATH = join(WORK_DIR, 'raya-model-keys.json')
const WORKSPACE_ROOT = join(WORK_DIR, 'workspaces')

/** 故意做成「密钥形状」的探针值：任何结果里出现它都算泄漏。 */
const KEY_MARKER = 'SK-MODEL-ADMIN-LEAK-PROBE-7B'

interface Check {
  name: string
  ok: boolean
  detail: string
}

interface Tool {
  name: string
  description?: string
  parameters?: unknown
  execute: (
    toolCallId: string,
    params: Record<string, unknown>,
    signal?: AbortSignal
  ) => Promise<ToolResult>
}

const checks: Check[] = []
const evidence: Record<string, unknown> = {}
function record(name: string, ok: boolean, detail: string, extra?: unknown): void {
  checks.push({ name, ok, detail })
  if (extra !== undefined) evidence[name] = extra
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}: ${detail}`)
}

/** 记录每一次落到模型设置服务上的操作：用来证明只有 set_default / set_override 能进来。 */
interface RecordedCall {
  kind: 'preview' | 'apply'
  operations: ModelSettingsOperation[]
  payloadJson: string
}

async function waitForPending(proposals: ProposalService, timeoutMs = 4_000): Promise<ProposalView> {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    const pending = proposals.getPendingViews()
    if (pending.length > 0) return pending[0]
    await new Promise((resolve) => setTimeout(resolve, 15))
  }
  throw new Error('等待确认卡片超时。')
}

function parse(result: ToolResult): any {
  const text = result.content[0]?.text ?? ''
  try {
    return JSON.parse(text)
  } catch {
    return text
  }
}

function schemaFieldNames(parameters: unknown): string[] {
  const names = new Set<string>()
  const walk = (node: unknown): void => {
    if (!node || typeof node !== 'object') return
    const value = node as Record<string, unknown>
    if (value.properties && typeof value.properties === 'object') {
      for (const [name, child] of Object.entries(value.properties as Record<string, unknown>)) {
        names.add(name)
        walk(child)
      }
    }
    if (value.items) walk(value.items)
  }
  walk(parameters)
  return Array.from(names)
}

async function main(): Promise<void> {
  await rm(WORK_DIR, { recursive: true, force: true })
  await mkdir(OUTPUT_DIR, { recursive: true })
  await mkdir(WORK_DIR, { recursive: true })
  await mkdir(WORKSPACE_ROOT, { recursive: true })

  const repo = createOrganizationRepository(DB_PATH)
  await repo.open()
  const modelSettings = await ModelSettingsService.create(repo, DB_PATH)

  const applied: RecordedCall[] = []
  // 包一层只为取证：所有调用原样转给真实的 ModelSettingsService。
  const recording = new Proxy(modelSettings, {
    get(target, property, receiver) {
      if (property === 'preview' || property === 'apply') {
        const original = Reflect.get(target, property, receiver) as (
          input: unknown
        ) => unknown
        return (input: any) => {
          applied.push({
            kind: property,
            operations: Array.isArray(input?.operations) ? input.operations : [],
            payloadJson: JSON.stringify(input)
          })
          return original.call(target, input)
        }
      }
      const value = Reflect.get(target, property, receiver)
      return typeof value === 'function' ? value.bind(target) : value
    }
  }) as ModelSettingsService

  const proposals = new ProposalService(
    repo,
    () => undefined,
    () => undefined,
    recording
  )

  try {
    /* ---------------------- 先绑定两家供应商（不经工具） ---------------------- */
    const catalog = modelSettings.getCatalog()
    const withModels = catalog.providers.filter((provider) => provider.models.length > 0)
    const first = withModels.find((provider) => provider.models.length >= 2)
    const second = withModels.find((provider) => provider.id !== first?.id)
    if (!first || !second) throw new Error('本机目录里没有足够的供应商可供验收。')
    const firstModelIds = [first.models[0].id, first.models[1].id]
    const secondModelId = second.models[0].id

    // 测试注入口：这两家供应商必须「有密钥」才能被选为默认（BUG-SET-3）。
    // 这里只写内存里的加密串，不碰密钥文件、不引入真实明文凭据。
    const internals = modelSettings as unknown as {
      keyCache: Record<string, string>
      plainKeys: Record<string, string>
      catalogCache: unknown
    }
    for (const provider of [first, second]) {
      internals.keyCache[provider.id] = 'fixture-encrypted-value'
      internals.plainKeys[provider.id] = 'fixture-plain-value'
    }
    internals.catalogCache = null

    await modelSettings.applyOperation({
      kind: 'bind_provider',
      providerId: first.id,
      preselected: firstModelIds
    })
    await modelSettings.applyOperation({
      kind: 'bind_provider',
      providerId: second.id,
      preselected: [secondModelId]
    })
    const bound = modelSettings.getView()
    evidence.catalog = {
      providerCount: catalog.providers.length,
      first: { id: first.id, name: first.name, models: firstModelIds },
      second: { id: second.id, name: second.name, model: secondModelId },
      candidates: bound.candidates.map((item) => item.label)
    }
    record(
      'fixture-bound-providers',
      bound.candidates.length === 3 && Boolean(bound.defaultProviderId),
      `candidates=${bound.candidates.map((item) => item.label).join(' | ')} default=${bound.defaultProviderId}/${bound.defaultModelId}`
    )

    const systemTeam = repo.listOrganizations().find((organization) => organization.isSystem)!
    const providerAdmin = systemTeam.bots.find((bot) => bot.systemRole === 'provider_admin')!
    const worker = repo
      .listOrganizations()
      .find((organization) => !organization.isSystem)!
      .bots.find((bot) => !bot.isChief)!
    const identity: AgentIdentity = {
      botId: providerAdmin.id,
      botName: providerAdmin.name,
      role: 'provider_admin',
      organizationId: systemTeam.id,
      conversationId: 'main',
      taskId: null,
      dispatcherKind: null
    }
    const tools = (await createToolsForRole({
      role: 'provider_admin',
      workspaceDir: WORKSPACE_ROOT,
      access: 'readwrite',
      services: { repo, proposals, modelSettings: recording, tasks: {} as never },
      identity
    })) as Tool[]
    const byName = new Map(tools.map((tool) => [tool.name, tool]))
    const manageModel = byName.get('manage_model')
    const readModels = byName.get('read_models')
    if (!manageModel || !readModels) throw new Error('manage_model / read_models 没有装配出来。')

    /** 调工具；decision 非空时等卡片出现后点确认 / 拒绝。 */
    async function call(
      tool: Tool,
      params: Record<string, unknown>,
      decision: 'confirm' | 'reject' | null = null
    ): Promise<{ result: ToolResult; data: any; proposalKind: string | null }> {
      const pendingCall = tool.execute(`call-${tool.name}`, params)
      let proposalKind: string | null = null
      if (decision) {
        const view = await waitForPending(proposals)
        proposalKind = view.kind
        if (decision === 'confirm') await proposals.confirm(view.id)
        else await proposals.reject(view.id)
      }
      const result = await pendingCall
      return { result, data: parse(result), proposalKind }
    }

    /* ---------------------- 1. set_default：拒绝 → 确认 ---------------------- */
    const targetProviderName = second.name
    const defaultBefore = modelSettings.getView()
    const rejected = await call(
      manageModel,
      {
        action: 'set_default',
        provider: targetProviderName,
        model: secondModelId
      },
      'reject'
    )
    const afterReject = modelSettings.getView()
    record(
      'set-default-rejected-card-is-not-error',
      rejected.result.isError === false &&
        rejected.result.details.status === 'rejected' &&
        rejected.result.details.changesApplied === false &&
        afterReject.defaultProviderId === defaultBefore.defaultProviderId &&
        afterReject.defaultModelId === defaultBefore.defaultModelId,
      `isError=${String(rejected.result.isError)} status=${String(rejected.result.details.status)} default=${afterReject.defaultProviderId}/${afterReject.defaultModelId}`,
      { rejected: rejected.result.details }
    )

    const appliedDefault = await call(
      manageModel,
      {
        action: 'set_default',
        provider: targetProviderName,
        model: secondModelId
      },
      'confirm'
    )
    const afterConfirm = modelSettings.getView()
    record(
      'set-default-applied-and-default-changed',
      appliedDefault.result.isError === false &&
        appliedDefault.result.details.status === 'applied' &&
        appliedDefault.result.details.changesApplied === true &&
        afterConfirm.defaultProviderId === second.id &&
        afterConfirm.defaultModelId === secondModelId,
      `isError=${String(appliedDefault.result.isError)} status=${String(appliedDefault.result.details.status)} default=${afterConfirm.defaultProviderId}/${afterConfirm.defaultModelId}`,
      { applied: appliedDefault.result.details }
    )

    const modelsGet = await call(readModels, { action: 'get' })
    record(
      'read-models-get-shows-new-default',
      modelsGet.result.isError !== true &&
        modelsGet.data.default?.providerId === second.id &&
        modelsGet.data.default?.modelId === secondModelId,
      `default=${JSON.stringify(modelsGet.data.default)}`,
      { modelsGet: modelsGet.data }
    )

    /* ---------------------- 2. set_override：设置 → 清除 ---------------------- */
    const overrideRef = { providerId: first.id, modelId: firstModelIds[1] }
    const setOverride = await call(
      manageModel,
      { action: 'set_override', bot: worker.name, provider: first.name, model: firstModelIds[1] },
      'confirm'
    )
    const withOverride = modelSettings.getView().overrides[worker.id]
    record(
      'set-override-applied',
      setOverride.result.isError === false &&
        setOverride.result.details.status === 'applied' &&
        withOverride?.providerId === overrideRef.providerId &&
        withOverride?.modelId === overrideRef.modelId,
      `status=${String(setOverride.result.details.status)} override=${JSON.stringify(withOverride)}`,
      { setOverride: setOverride.result.details }
    )

    const clearOverride = await call(
      manageModel,
      { action: 'set_override', bot: worker.name },
      'confirm'
    )
    const clearedView = modelSettings.getView()
    record(
      'set-override-cleared-with-empty-target',
      clearOverride.result.isError === false &&
        clearOverride.result.details.status === 'applied' &&
        !(worker.id in clearedView.overrides),
      `status=${String(clearOverride.result.details.status)} overrides=${JSON.stringify(clearedView.overrides)}`,
      { clearOverride: clearOverride.result.details }
    )

    /* ---------------------- 3. 密钥隔离证明 ---------------------- */
    const modelSchema = manageModel.parameters as { properties?: Record<string, unknown> } | undefined
    const schemaKeys = Object.keys(modelSchema?.properties ?? {}).sort()
    const schemaJson = JSON.stringify(manageModel.parameters ?? {})
    const keyFieldPattern = /apikey|api_key|"key"|secret|token/i
    record(
      'manage-model-schema-has-no-key-field',
      JSON.stringify(schemaKeys) === JSON.stringify(['action', 'bot', 'model', 'provider']) &&
        !keyFieldPattern.test(schemaJson) &&
        (manageModel.parameters as any)?.additionalProperties === false &&
        String(manageModel.description ?? '').includes('设置页面'),
      `schemaKeys=${schemaKeys.join(',')} additionalProperties=${String((manageModel.parameters as any)?.additionalProperties)}`,
      { manageModelSchema: manageModel.parameters, description: manageModel.description }
    )

    const providerAdminModelTools = tools
      .filter((tool) => /model/i.test(tool.name))
      .map((tool) => tool.name)
    const forbidden = ['save_key', 'remove_provider', 'bind_provider', 'manage_provider']
    const allProviderAdminTools = tools.map((tool) => tool.name)
    const keyFieldsAcrossTools = tools
      .filter((tool) => schemaFieldNames(tool.parameters).some((name) => keyFieldPattern.test(name)))
      .map((tool) => tool.name)
    record(
      'provider-admin-has-no-second-model-write-entry',
      JSON.stringify(providerAdminModelTools.sort()) === JSON.stringify(['manage_model', 'read_models']) &&
        forbidden.every((name) => !allProviderAdminTools.includes(name)) &&
        keyFieldsAcrossTools.length === 0,
      `tools=${allProviderAdminTools.join(',')} modelTools=${providerAdminModelTools.join(',')} keyFields=${keyFieldsAcrossTools.join(',') || 'none'}`,
      {
        providerAdminTools: allProviderAdminTools,
        providerAdminModelTools,
        toolsWithKeyFields: keyFieldsAcrossTools
      }
    )

    const keyFileBefore = existsSync(KEY_PATH) ? await readFile(KEY_PATH, 'utf8') : null
    const keyConfiguredBefore = JSON.stringify(modelSettings.getView().keyConfigured)

    // 一切「想传密钥」的形状都试一遍：多出来的字段被忽略，动作也进不了 save_key。
    const smuggling = [
      { action: 'set_default', provider: first.name, model: firstModelIds[0], apiKey: KEY_MARKER },
      {
        action: 'set_override',
        bot: worker.name,
        provider: first.name,
        model: firstModelIds[0],
        apiKey: KEY_MARKER,
        key: KEY_MARKER,
        secret: KEY_MARKER
      },
      { action: 'save_key', provider: first.name, apiKey: KEY_MARKER },
      { action: 'bind_provider', provider: first.name, apiKey: KEY_MARKER },
      { action: 'remove_provider', provider: first.name }
    ]
    const smugglingRows: Array<Record<string, unknown>> = []
    for (const params of smuggling) {
      const pendingCall = manageModel.execute('smuggle', params)
      let status = 'no-proposal'
      if (params.action === 'set_default' || params.action === 'set_override') {
        const view = await waitForPending(proposals)
        await proposals.reject(view.id)
        status = 'card-rejected'
      }
      const result = await pendingCall
      smugglingRows.push({
        params,
        status,
        isError: result.isError === true,
        error: result.details.error ?? null
      })
    }

    // 只有真正落库的那一次 apply 才算「用到的操作」；preview 也记录，用于证明载荷里没有密钥。
    const operationsUsed = applied
      .filter((entry) => entry.kind === 'apply')
      .flatMap((entry) => entry.operations.map((op) => op.kind))
    const previewedOperations = applied
      .filter((entry) => entry.kind === 'preview')
      .flatMap((entry) => entry.operations.map((op) => op.kind))
    const payloadLeak = applied.some((entry) => entry.payloadJson.includes(KEY_MARKER))
    const keyFileAfter = existsSync(KEY_PATH) ? await readFile(KEY_PATH, 'utf8') : null
    const keyConfiguredAfter = JSON.stringify(modelSettings.getView().keyConfigured)
    record(
      'no-key-writing-path-is-reachable',
      operationsUsed.every((kind) => kind === 'set_default' || kind === 'set_override') &&
        previewedOperations.every((kind) => kind === 'set_default' || kind === 'set_override') &&
        !operationsUsed.includes('save_key') &&
        !operationsUsed.includes('bind_provider') &&
        !operationsUsed.includes('remove_provider') &&
        !payloadLeak &&
        keyFileBefore === keyFileAfter &&
        keyConfiguredBefore === keyConfiguredAfter &&
        smugglingRows.filter((row) => row.status === 'card-rejected').length === 2 &&
        smugglingRows
          .filter((row) => row.status === 'no-proposal')
          .every((row) => row.isError === true && row.error === 'invalid_argument'),
      `operations=${JSON.stringify(operationsUsed)} previewed=${JSON.stringify(previewedOperations)} payloadLeaksMarker=${payloadLeak} keyFileUnchanged=${keyFileBefore === keyFileAfter} keyConfiguredUnchanged=${keyConfiguredBefore === keyConfiguredAfter}`,
      { smugglingRows, operationsUsed, previewedOperations, keyFileExisted: keyFileBefore !== null }
    )

    /* ---------------------- 4. 未知目标仍是工具错误 ---------------------- */
    const unknownProvider = await call(manageModel, {
      action: 'set_default',
      provider: 'not-a-real-provider',
      model: 'x'
    })
    const unknownModel = await call(manageModel, {
      action: 'set_default',
      provider: first.name,
      model: 'not-a-real-model'
    })
    const unknownBot = await call(manageModel, {
      action: 'set_override',
      bot: '不存在的 bot',
      provider: first.name,
      model: firstModelIds[0]
    })
    record(
      'unknown-targets-are-tool-errors',
      unknownProvider.result.isError === true &&
        unknownProvider.result.details.error === 'not_found' &&
        unknownModel.result.isError === true &&
        unknownModel.result.details.error === 'not_found' &&
        unknownBot.result.isError === true &&
        unknownBot.result.details.error === 'not_found',
      `provider=${String(unknownProvider.result.details.error)} model=${String(unknownModel.result.details.error)} bot=${String(unknownBot.result.details.error)}`
    )

    await writeFile(
      join(OUTPUT_DIR, 'evidence.json'),
      JSON.stringify(
        {
          verdict: checks.every((check) => check.ok) ? 'pass' : 'fail',
          generatedAt: new Date().toISOString(),
          checks,
          evidence,
          isolation: {
            databasePath: DB_PATH,
            keyFilePath: KEY_PATH,
            workspaceRoot: WORKSPACE_ROOT,
            note: '仅使用项目内隔离目录，不读取或修改 AppData。'
          }
        },
        null,
        2
      ),
      'utf8'
    )
    const failed = checks.filter((check) => !check.ok)
    console.log(`\nSUMMARY total=${checks.length} passed=${checks.length - failed.length} failed=${failed.length}`)
    if (failed.length > 0) process.exitCode = 1
  } finally {
    await repo.close()
  }
}

void main().catch((error: unknown) => {
  console.error(error)
  console.error(`FATAL ${error instanceof Error ? error.message : String(error)}`)
  process.exitCode = 1
})