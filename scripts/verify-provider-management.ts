/**
 * 供应商 / 模型管理业务层验收：真 SQLite + 真 PI 目录，不启动 Electron、不调用模型 API。
 *
 * 覆盖：
 * - 供应商 / 模型 / bot 解析（id、唯一名称、团队/名称、重名候选）；
 * - 供应商详情、模型列表、默认 / 覆盖引用；
 * - 绑定幂等、冲突、整表替换预选；
 * - 解绑与移除密钥被引用时拦截，dry-run 只预览；
 * - 设置默认、设置 / 清除 bot 覆盖的幂等行为。
 *
 * 运行：
 *   npx esbuild scripts/verify-provider-management.ts --bundle --platform=node \
 *     --format=esm --outfile=tmp/verify-provider-management/run.mjs
 *   node tmp/verify-provider-management/run.mjs
 */
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createOrganizationRepository } from '../src/persistence/index.ts'
import {
  ModelSettingsBlockedError,
  ModelSettingsCommandError,
  ModelSettingsService
} from '../src/runtime/settings/model-settings.ts'

const OUTPUT_DIR = join(process.cwd(), 'tmp', 'verify-provider-management')
const WORK_DIR = join(OUTPUT_DIR, 'runtime-tmp')
const DB_PATH = join(WORK_DIR, 'raya.db')

interface Check {
  name: string
  ok: boolean
  detail: unknown
}

const checks: Check[] = []
function record(name: string, ok: boolean, detail?: unknown): void {
  checks.push({ name, ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}: ${JSON.stringify(detail ?? '')}`)
}

function errorCode(error: unknown): string | null {
  if (error instanceof ModelSettingsCommandError) return error.code
  if (error instanceof ModelSettingsBlockedError) return 'blocked'
  return null
}

async function expectError(
  name: string,
  code: string,
  run: () => Promise<unknown> | unknown
): Promise<void> {
  try {
    await run()
    record(name, false, '没有抛错')
  } catch (error) {
    record(name, errorCode(error) === code, {
      code: errorCode(error),
      message: error instanceof Error ? error.message : String(error)
    })
  }
}

async function main(): Promise<void> {
  await rm(WORK_DIR, { recursive: true, force: true })
  await mkdir(WORK_DIR, { recursive: true })

  const repo = createOrganizationRepository(DB_PATH)
  await repo.open()

  const teamA = repo.createOrganization({
    name: '验收团队A',
    description: '供应商管理验收 A',
    newChief: { name: '验收首席A', responsibilities: '统筹团队工作' },
    newMembers: [{ name: '同名成员', responsibilities: '执行任务' }]
  })
  const teamB = repo.createOrganization({
    name: '验收团队B',
    description: '供应商管理验收 B',
    newChief: { name: '验收首席B', responsibilities: '统筹团队工作' },
    newMembers: [{ name: '同名成员', responsibilities: '执行任务' }]
  })
  const memberA = teamA.bots.find((bot) => bot.name === '同名成员')
  const memberB = teamB.bots.find((bot) => bot.name === '同名成员')
  if (!memberA || !memberB) throw new Error('重名成员没有建出来。')

  const service = await ModelSettingsService.create(repo, DB_PATH)
  const internals = service as unknown as {
    keyCache: Record<string, string>
    plainKeys: Record<string, string>
    catalogCache: unknown
  }

  try {
    const catalog = service.getCatalog()
    const providers = catalog.providers.filter((provider) => provider.models.length > 0)
    if (providers.length < 2) throw new Error('本机目录里可用供应商不足 2 家。')
    // 选模型最多的一家做重操作，另一家做默认回落目标。
    const providerA = [...providers].sort((left, right) => right.models.length - left.models.length)[0]
    if (providerA.models.length < 2) {
      throw new Error(`需要至少 2 个模型来验证预选整表替换，当前最多只有 ${providerA.models.length} 个。`)
    }
    const providerB = providers.find((provider) => provider.id !== providerA.id)
    if (!providerB) throw new Error('没有第二家供应商。')
    const modelA0 = providerA.models[0]
    const modelA1 = providerA.models[1] ?? providerA.models[0]
    const modelB0 = providerB.models[0]

    // 注入测试用密钥，让供应商可用；只影响隔离库目录下的密钥文件。
    for (const provider of [providerA, providerB]) {
      internals.keyCache[provider.id] = `fixture-encrypted-${provider.id}`
      internals.plainKeys[provider.id] = `fixture-plain-${provider.id}`
    }
    internals.catalogCache = null

    /* -------------------- 解析：供应商 / 模型 / bot -------------------- */
    record(
      'resolve-provider-by-id',
      service.resolveProvider(providerA.id).id === providerA.id,
      providerA.id
    )
    const sameName = catalog.providers.filter((provider) => provider.name === providerA.name)
    if (sameName.length === 1) {
      record(
        'resolve-provider-by-name',
        service.resolveProvider(providerA.name).id === providerA.id,
        providerA.name
      )
    } else {
      record('resolve-provider-by-name', true, '名称重名，跳过')
    }
    await expectError('resolve-provider-missing', 'not_found', () =>
      service.resolveProvider('provider-that-does-not-exist-xyz')
    )

    record(
      'resolve-model-by-id',
      service.resolveModelRef(providerA.id, modelA0.id).id === modelA0.id,
      modelA0.id
    )
    const sameModelName = providerA.models.filter((model) => model.name === modelA0.name)
    if (sameModelName.length === 1) {
      record(
        'resolve-model-by-name',
        service.resolveModelRef(providerA.id, modelA0.name).id === modelA0.id,
        modelA0.name
      )
    } else {
      record('resolve-model-by-name', true, '模型名称重名，跳过')
    }
    await expectError('resolve-model-missing', 'not_found', () =>
      service.resolveModelRef(providerA.id, 'model-that-does-not-exist-xyz')
    )

    let ambiguousError: unknown = null
    try {
      service.resolveBot('同名成员')
    } catch (error) {
      ambiguousError = error
    }
    const ambiguousDetails =
      ambiguousError instanceof ModelSettingsCommandError
        ? (ambiguousError.details as { candidates?: unknown[] } | undefined)
        : undefined
    record(
      'resolve-bot-duplicate-is-ambiguous',
      errorCode(ambiguousError) === 'ambiguous' &&
        Array.isArray(ambiguousDetails?.candidates) &&
        ambiguousDetails.candidates.length >= 2,
      {
        code: errorCode(ambiguousError),
        candidates: ambiguousDetails?.candidates
      }
    )
    record(
      'resolve-bot-by-team',
      service.resolveBot('验收团队A/同名成员').bot.id === memberA.id,
      service.resolveBot('验收团队A/同名成员').label
    )
    record(
      'resolve-bot-by-id',
      service.resolveBot(memberB.id).bot.id === memberB.id,
      memberB.id
    )
    await expectError('resolve-bot-missing', 'not_found', () =>
      service.resolveBot('不存在的 bot xyz')
    )

    /* -------------------- 绑定与详情 -------------------- */
    const keysNotCalled = {
      request: async () => {
        throw new Error('已有可用凭据时不应弹卡。')
      }
    }
    const bindA = await service.bindProvider(
      providerA.id,
      [modelA0.id, modelA1.id],
      keysNotCalled
    )
    record(
      'bind-provider-changed',
      bindA.changed === true &&
        bindA.provider.bound === true &&
        bindA.provider.credentialSource === 'raya',
      bindA
    )
    const detail = service.getProviderDetail(providerA.id)
    record(
      'provider-detail-has-preselected-and-usages',
      detail.preselected.length === 2 &&
        detail.modelCount >= 2 &&
        detail.usages.defaultModelId === modelA0.id,
      detail
    )
    const idempotentBind = await service.bindProvider(
      providerA.id,
      [modelA0.id, modelA1.id],
      keysNotCalled
    )
    record(
      'bind-provider-idempotent',
      idempotentBind.changed === false && idempotentBind.alreadyBound === true,
      idempotentBind
    )
    await expectError('bind-provider-conflict', 'conflict', () =>
      service.bindProvider(providerA.id, [modelA1.id], keysNotCalled)
    )

    const modelsPage = service.getProviderModels(providerA.id, { limit: 1, offset: 0 })
    record(
      'provider-models-pagination',
      modelsPage.models.length === 1 &&
        modelsPage.total >= 2 &&
        modelsPage.truncated === true,
      modelsPage
    )
    const query = service.getProviderModels(providerA.id, { query: modelA0.id })
    record(
      'provider-models-query',
      query.models.some((model) => model.id === modelA0.id),
      query
    )

    /* -------------------- 引用拦截 -------------------- */
    const keyBlock = service.checkKeyRemoval(providerA.id)
    record(
      'check-key-removal-blocked-by-default',
      Boolean(keyBlock) &&
        Array.isArray((keyBlock?.details as { references?: unknown[] })?.references) &&
        (keyBlock?.details as { references: unknown[] }).references.length > 0,
      keyBlock
    )
    const removeBlock = service.checkRemove(providerA.id)
    record(
      'check-remove-has-references',
      Boolean(removeBlock) &&
        Array.isArray((removeBlock?.details as { references?: unknown[] })?.references),
      removeBlock
    )

    const unbindPreview = await service.unbindProvider(providerA.id, { dryRun: true })
    record(
      'unbind-dry-run-blocked',
      'dryRun' in unbindPreview &&
        unbindPreview.dryRun === true &&
        unbindPreview.blocked === true &&
        unbindPreview.references.length > 0,
      unbindPreview
    )
    await expectError('unbind-blocked', 'blocked', () => service.unbindProvider(providerA.id))

    // 绑定 B 并把默认切到 B，A 不再被引用。
    await service.bindProvider(providerB.id, [modelB0.id], keysNotCalled)
    const switched = await service.setDefaultModel(providerB.id, modelB0.id)
    record(
      'set-default-changes-away-from-a',
      switched.changed === true && switched.default.after?.providerId === providerB.id,
      switched
    )
    const keyBlockCleared = service.checkKeyRemoval(providerA.id)
    record(
      'check-key-removal-clear-after-default-moved',
      keyBlockCleared === null,
      keyBlockCleared
    )
    const keyPreview = await service.removeProviderKey(providerA.id, { dryRun: true })
    record(
      'remove-key-dry-run-clear',
      'dryRun' in keyPreview && keyPreview.blocked === false,
      keyPreview
    )

    /* -------------------- 预选整表替换 -------------------- */
    const switchedBack = await service.setDefaultModel(providerA.id, modelA0.id)
    record(
      'set-default-back-to-a',
      switchedBack.changed === true && switchedBack.default.after?.modelId === modelA0.id,
      switchedBack
    )
    await expectError('select-blocks-referenced-model-removal', 'blocked', () =>
      service.selectProviderModels(providerA.id, [modelA1.id])
    )
    const switchedToB = await service.setDefaultModel(providerB.id, modelB0.id)
    record(
      'set-default-back-to-b',
      switchedToB.changed === true && switchedToB.default.after?.providerId === providerB.id,
      switchedToB
    )
    const selectChanged = await service.selectProviderModels(providerA.id, [modelA1.id])
    record(
      'select-provider-changed',
      selectChanged.changed === true &&
        selectChanged.preselected.length === 1 &&
        selectChanged.preselected[0].id === modelA1.id,
      selectChanged
    )
    const selectSame = await service.selectProviderModels(providerA.id, [modelA1.id])
    record('select-provider-idempotent', selectSame.changed === false, selectSame)

    /* -------------------- 移除密钥成功路径 -------------------- */
    const removedKey = await service.removeProviderKey(providerA.id)
    record(
      'remove-key-success',
      'changed' in removedKey &&
        removedKey.changed === true &&
        removedKey.provider.keyConfigured === false &&
        removedKey.provider.available === false,
      removedKey
    )
    // 重新注入测试密钥，后面的覆盖测试还需要 A 可用。
    internals.keyCache[providerA.id] = `fixture-encrypted-${providerA.id}`
    internals.plainKeys[providerA.id] = `fixture-plain-${providerA.id}`
    internals.catalogCache = null

    /* -------------------- bot 覆盖 -------------------- */
    const override = await service.setBotOverride(
      '验收团队A/同名成员',
      providerA.id,
      modelA1.id
    )
    record(
      'set-bot-override',
      override.changed === true &&
        override.bot.id === memberA.id &&
        override.override.after?.modelId === modelA1.id,
      override
    )
    const overrideSame = await service.setBotOverride(
      memberA.id,
      providerA.id,
      modelA1.id
    )
    record('set-bot-override-idempotent', overrideSame.changed === false, overrideSame)
    const overrideClearPreview = await service.clearBotOverride(memberA.id, { dryRun: true })
    record(
      'clear-bot-override-dry-run',
      'dryRun' in overrideClearPreview && overrideClearPreview.dryRun === true,
      overrideClearPreview
    )
    const cleared = await service.clearBotOverride(memberA.id)
    record(
      'clear-bot-override',
      'override' in cleared && cleared.changed === true && cleared.override.after === null,
      cleared
    )
    const clearedAgain = await service.clearBotOverride(memberA.id)
    record(
      'clear-bot-override-idempotent',
      'override' in clearedAgain && clearedAgain.changed === false,
      clearedAgain
    )

    /* -------------------- 默认模型幂等 -------------------- */
    const defaultSame = await service.setDefaultModel(providerB.id, modelB0.id)
    record(
      'set-default-idempotent',
      defaultSame.changed === false && defaultSame.default.after?.providerId === providerB.id,
      defaultSame
    )

    await writeFile(
      join(OUTPUT_DIR, 'verification.json'),
      JSON.stringify(
        {
          verdict: checks.every((check) => check.ok) ? 'pass' : 'fail',
          generatedAt: new Date().toISOString(),
          checks,
          providers: {
            a: { id: providerA.id, name: providerA.name, models: providerA.models.length },
            b: { id: providerB.id, name: providerB.name, models: providerB.models.length }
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
  process.exitCode = 1
})
