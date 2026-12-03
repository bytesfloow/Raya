/**
 * 模型可用性回归（BUG-SET-3）：
 * - 未配置密钥的供应商，其预选模型带 available=false，不能成为默认 / 覆盖；
 * - 有密钥的供应商不受影响；
 * - 显式移除密钥后，已有默认会回落到下一个可用候选（并写进结果文案），
 *   没有任何可用候选时清空默认并提示回落到本机 PI，而不是静默指向必然失败的供应商。
 *
 * 不启动 Electron、不调用真实模型、不读 AppData：
 * 使用项目内 tmp/verify-model-availability/runtime-tmp 下的隔离 SQLite。
 *
 * 运行：
 *   npx esbuild scripts/verify-model-availability.ts --bundle --platform=node --format=esm \
 *     --outfile=tmp/verify-model-availability/verify-model-availability.mjs
 *   node tmp/verify-model-availability/verify-model-availability.mjs
 */
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createOrganizationRepository } from '../src/persistence/index.ts'
import { ModelSettingsService } from '../src/runtime/settings/model-settings.ts'

const OUTPUT_DIR = join(process.cwd(), 'tmp', 'verify-model-availability')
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

async function main(): Promise<void> {
  await rm(WORK_DIR, { recursive: true, force: true })
  await mkdir(WORK_DIR, { recursive: true })

  const repo = createOrganizationRepository(DB_PATH)
  await repo.open()
  // 空库不再种任何团队 / bot：先建一个探针团队，覆盖断言才有真实成员可用。
  const probeTeam = repo.createOrganization({
    name: '模型可用性探针团队',
    description: '回归：模型可用性与默认回落',
    newChief: { name: '可用性首席', responsibilities: '统筹团队工作' },
    newMembers: [{ name: '可用性执行', responsibilities: '执行任务' }]
  })
  const worker = probeTeam.bots.find((bot) => !bot.isChief)
  if (!worker) throw new Error('探针成员没有建出来：模型覆盖拿不到真实 bot。')
  const modelSettings = await ModelSettingsService.create(repo, DB_PATH)
  const internals = modelSettings as unknown as {
    keyCache: Record<string, string>
    plainKeys: Record<string, string>
    catalogCache: unknown
  }

  try {
    const catalog = modelSettings.getCatalog()
    const withModels = catalog.providers.filter((provider) => provider.models.length > 0)
    // 只用「本机没有 PI 凭据」的供应商做可移除演示：注入 / 移除 Raya 密钥能直接改变可用性。
    const unkeyed = withModels.filter((provider) => !modelSettings.isProviderAvailable(provider.id))
    if (unkeyed.length < 2) {
      throw new Error(
        `需要至少 2 家没有凭据的供应商来验证回落；catalog=${withModels.length} unkeyed=${unkeyed.length}`
      )
    }
    const [first, second] = unkeyed
    const firstKey = 'fixture-encrypted-first'
    const secondKey = 'fixture-encrypted-second'

    for (const provider of [first, second]) {
      await modelSettings.applyOperation({
        kind: 'bind_provider',
        providerId: provider.id,
        preselected: [provider.models[0].id]
      })
    }
    const unkeyedView = modelSettings.getView()
    const candidateOf = (view: typeof unkeyedView, providerId: string) =>
      view.candidates.find((item) => item.providerId === providerId)
    record(
      'unkeyed-provider-candidate-is-marked-unavailable',
      candidateOf(unkeyedView, first.id)?.available === false &&
        candidateOf(unkeyedView, first.id)?.keyConfigured === false &&
        unkeyedView.defaultProviderId === '' &&
        unkeyedView.defaultAvailable === true,
      `first=${JSON.stringify(candidateOf(unkeyedView, first.id))} default=${unkeyedView.defaultProviderId}`
    )

    /* -------- 1. 无密钥供应商不能成为默认 / 覆盖 -------- */
    let defaultError: string | null = null
    try {
      await modelSettings.applyOperation({
        kind: 'set_default',
        providerId: first.id,
        modelId: first.models[0].id
      })
    } catch (error) {
      defaultError = error instanceof Error ? error.message : String(error)
    }
    record(
      'unkeyed-provider-cannot-be-default',
      Boolean(defaultError) &&
        /密钥/.test(defaultError ?? '') &&
        modelSettings.getView().defaultProviderId === '',
      `error=${defaultError ?? '(none)'}`
    )

    let overrideError: string | null = null
    try {
      await modelSettings.applyOperation({
        kind: 'set_override',
        botId: worker.id,
        ref: { providerId: first.id, modelId: first.models[0].id }
      })
    } catch (error) {
      overrideError = error instanceof Error ? error.message : String(error)
    }
    record(
      'unkeyed-provider-cannot-be-override',
      Boolean(overrideError) && /密钥/.test(overrideError ?? ''),
      `error=${overrideError ?? '(none)'}`
    )

    /* -------- 2. 有密钥后立即可选（同一套校验） -------- */
    internals.keyCache[first.id] = firstKey
    internals.plainKeys[first.id] = 'fixture-plain-first'
    internals.keyCache[second.id] = secondKey
    internals.plainKeys[second.id] = 'fixture-plain-second'
    internals.catalogCache = null
    const keyedView = modelSettings.getView()
    record(
      'keyed-provider-becomes-available',
      candidateOf(keyedView, first.id)?.available === true &&
        candidateOf(keyedView, second.id)?.available === true,
      `firstAvailable=${String(candidateOf(keyedView, first.id)?.available)} secondAvailable=${String(
        candidateOf(keyedView, second.id)?.available
      )}`
    )
    await modelSettings.applyOperation({
      kind: 'set_default',
      providerId: first.id,
      modelId: first.models[0].id
    })
    const keyedDefault = modelSettings.getView()
    record(
      'keyed-provider-can-be-default',
      keyedDefault.defaultProviderId === first.id && keyedDefault.defaultAvailable === true,
      `default=${keyedDefault.defaultProviderId} defaultAvailable=${keyedDefault.defaultAvailable}`
    )

    /* -------- 3. 移除密钥：默认回落到下一个可用候选 -------- */
    const removedFirst = await modelSettings.applyOperation({
      kind: 'remove_key',
      providerId: first.id
    })
    const afterFirstRemoval = modelSettings.getView()
    record(
      'removing-key-falls-back-to-next-available-default',
      afterFirstRemoval.defaultProviderId === second.id &&
        afterFirstRemoval.defaultAvailable === true &&
        /回落/.test(removedFirst) &&
        candidateOf(afterFirstRemoval, first.id)?.available === false,
      `default=${afterFirstRemoval.defaultProviderId}/${afterFirstRemoval.defaultModelId} result=${removedFirst}`
    )

    /* -------- 4. 没有可用候选：清空默认并提示回落到本机 PI -------- */
    const removedSecond = await modelSettings.applyOperation({
      kind: 'remove_key',
      providerId: second.id
    })
    const afterAllRemoval = modelSettings.getView()
    // 没有任何可用候选时保留选中的模型，但明确标记不可用（不是静默变坑）。
    record(
      'no-available-candidate-marks-default-unavailable',
      afterAllRemoval.defaultProviderId === second.id &&
        afterAllRemoval.defaultAvailable === false &&
        /不可用/.test(removedSecond) &&
        candidateOf(afterAllRemoval, second.id)?.available === false,
      `default=${afterAllRemoval.defaultProviderId || '(cleared)'} defaultAvailable=${afterAllRemoval.defaultAvailable} result=${removedSecond}`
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