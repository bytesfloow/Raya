/**
 * 密钥语义回归（BUG-SET-1）：
 * - 清空密钥后保存（空串 / 纯空白）= 不修改，密钥仍已配置；
 * - 删除必须走显式 remove_key，且没有密钥时会被拒绝；
 * - 确认卡片里的 save_key 空值同样不删密钥。
 *
 * 不启动 Electron、不调用真实模型、不读 AppData：
 * 使用项目内 tmp/verify-model-keys/runtime-tmp 下的隔离 SQLite。
 * 密钥只在内存里注入测试用加密串，不写任何明文到日志 / 证据文件。
 *
 * 运行：
 *   npx esbuild scripts/verify-model-keys.ts --bundle --platform=node --format=esm \
 *     --outfile=tmp/verify-model-keys/verify-model-keys.mjs
 *   node tmp/verify-model-keys/verify-model-keys.mjs
 */
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createOrganizationRepository } from '../src/persistence/index.ts'
import { ProposalService } from '../src/runtime/organization/proposals.ts'
import { ModelSettingsService } from '../src/runtime/settings/model-settings.ts'
import { requireModelOperation } from '../src/main/ipc-validation.ts'
import { MAIN_CONVERSATION_ID } from '../src/shared/chat.ts'

const OUTPUT_DIR = join(process.cwd(), 'tmp', 'verify-model-keys')
const WORK_DIR = join(OUTPUT_DIR, 'runtime-tmp')
const DB_PATH = join(WORK_DIR, 'raya.db')

interface Check {
  name: string
  ok: boolean
  detail: string
}

const checks: Check[] = []
const evidence: Record<string, unknown> = {}
function record(name: string, ok: boolean, detail: string, extra?: unknown): void {
  checks.push({ name, ok, detail })
  if (extra !== undefined) evidence[name] = extra
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}: ${detail}`)
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

async function main(): Promise<void> {
  await rm(WORK_DIR, { recursive: true, force: true })
  await mkdir(WORK_DIR, { recursive: true })

  const repo = createOrganizationRepository(DB_PATH)
  await repo.open()
  const modelSettings = await ModelSettingsService.create(repo, DB_PATH)
  const proposals = new ProposalService(repo, () => undefined, () => undefined, modelSettings)

  // 测试专用注入口：直接写内存里的加密串，避免依赖 Electron safeStorage。
  const internals = modelSettings as unknown as {
    keyCache: Record<string, string>
    plainKeys: Record<string, string>
    catalogCache: unknown
  }

  try {
    const provider = modelSettings
      .getCatalog()
      .providers.find((item) => item.models.length > 0)
    if (!provider) throw new Error('本机目录里没有可用的供应商。')
    const modelId = provider.models[0].id

    /* -------- 0. 主进程 IPC 白名单必须放行 remove_key（BUG-FIX-1） -------- */
    const ipcAccepted = requireModelOperation({ kind: 'remove_key', providerId: provider.id })
    record(
      'ipc-whitelist-accepts-remove-key',
      ipcAccepted.kind === 'remove_key',
      `kind=${ipcAccepted.kind}`
    )
    let ipcRejected = false
    try {
      requireModelOperation({ kind: 'not_a_real_operation', providerId: provider.id })
    } catch {
      ipcRejected = true
    }
    record('ipc-whitelist-still-rejects-unknown', ipcRejected, `rejected=${String(ipcRejected)}`)

    await modelSettings.applyOperation({
      kind: 'bind_provider',
      providerId: provider.id,
      preselected: [modelId]
    })
    internals.keyCache[provider.id] = 'fixture-encrypted-value'
    internals.plainKeys[provider.id] = 'fixture-plain-value'
    internals.catalogCache = null
    // 有密钥之后才能被选为默认（BUG-SET-3 的语义）。
    await modelSettings.applyOperation({
      kind: 'set_default',
      providerId: provider.id,
      modelId
    })

    const configuredView = modelSettings.getView()
    record(
      'fixture-provider-key-configured',
      configuredView.keyConfigured[provider.id] === true &&
        configuredView.boundProviders.find((item) => item.providerId === provider.id)
          ?.keyConfigured === true,
      `keyConfigured=${String(configuredView.keyConfigured[provider.id])}`
    )

    /* -------- 1. 空串 / 纯空白保存 = 不修改 -------- */
    for (const [label, apiKey] of [
      ['empty-string', ''],
      ['whitespace-only', '   ']
    ] as const) {
      const result = await modelSettings.applyOperation({
        kind: 'save_key',
        providerId: provider.id,
        apiKey
      })
      const view = modelSettings.getView()
      record(
        `save-key-${label}-keeps-key`,
        view.keyConfigured[provider.id] === true &&
          Boolean(internals.keyCache[provider.id]) &&
          result.includes('保持不变'),
        `keyConfigured=${String(view.keyConfigured[provider.id])} result=${result}`
      )
    }

    /* -------- 2. 旧入口（apiKeys 空串）也不删除 -------- */
    const legacy = await modelSettings.apply({
      defaultProviderId: configuredView.defaultProviderId,
      defaultModelId: configuredView.defaultModelId,
      overrides: {},
      apiKeys: { [provider.id]: '' }
    })
    record(
      'legacy-apply-empty-key-keeps-key',
      modelSettings.getView().keyConfigured[provider.id] === true && Boolean(legacy),
      `keyConfigured=${String(modelSettings.getView().keyConfigured[provider.id])}`
    )

    /* -------- 3. 确认卡片里的空值同样不删密钥 -------- */
    const pendingCall = proposals.propose(
      {
        kind: 'model_settings',
        input: {
          defaultProviderId: configuredView.defaultProviderId,
          defaultModelId: configuredView.defaultModelId,
          overrides: {},
          operations: [{ kind: 'save_key', providerId: provider.id, apiKey: '' }]
        }
      },
      undefined,
      MAIN_CONVERSATION_ID
    )
    let pending = proposals.getPendingViews()[0]
    const deadline = Date.now() + 2000
    while (!pending && Date.now() < deadline) {
      await sleep(10)
      pending = proposals.getPendingViews()[0]
    }
    if (!pending) throw new Error('模型设置提案没有进入待确认状态。')
    const confirmed = await proposals.confirm(pending.id)
    const outcome = await pendingCall
    record(
      'proposal-empty-key-keeps-key',
      confirmed.status === 'applied' &&
        /保持不变/.test(outcome.message) &&
        modelSettings.getView().keyConfigured[provider.id] === true,
      `status=${confirmed.status} message=${outcome.message}`
    )

    /* -------- 4. 显式 remove_key 才删除 -------- */
    const removed = await modelSettings.applyOperation({
      kind: 'remove_key',
      providerId: provider.id
    })
    const afterRemove = modelSettings.getView()
    record(
      'explicit-remove-key-deletes-only-then',
      afterRemove.keyConfigured[provider.id] === false &&
        !internals.keyCache[provider.id] &&
        removed.includes('已移除'),
      `keyConfigured=${String(afterRemove.keyConfigured[provider.id])} result=${removed}`
    )

    let secondRemoveError: string | null = null
    try {
      await modelSettings.applyOperation({ kind: 'remove_key', providerId: provider.id })
    } catch (error) {
      secondRemoveError = error instanceof Error ? error.message : String(error)
    }
    record(
      'remove-key-without-key-is-rejected',
      Boolean(secondRemoveError) && /没有由 Raya 保存的密钥/.test(secondRemoveError ?? ''),
      `error=${secondRemoveError ?? '(none)'}`
    )

    await writeFile(
      join(OUTPUT_DIR, 'verification.json'),
      JSON.stringify(
        {
          verdict: checks.every((check) => check.ok) ? 'pass' : 'fail',
          generatedAt: new Date().toISOString(),
          checks,
          evidence,
          isolation: { databasePath: DB_PATH }
        },
        null,
        2
      ),
      'utf8'
    )

    const failed = checks.filter((check) => !check.ok)
    console.log(
      `\nSUMMARY total=${checks.length} passed=${checks.length - failed.length} failed=${failed.length}`
    )
    if (failed.length > 0) process.exitCode = 1
  } finally {
    await repo.close()
  }
}

void main().catch((error: unknown) => {
  console.error(error)
  process.exitCode = 1
})