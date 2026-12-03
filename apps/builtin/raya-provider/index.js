#!/usr/bin/env node
/**
 * raya-provider：模型供应商与模型分配。
 *
 * 只读走 query('model.settings')；变更走确认卡片。
 * 密钥与供应商绑定只在设置页做：命令行参数会留在进程列表与日志里，
 * 而密钥只有 Electron 主进程能解密，独立进程既不该拿到也不需要。
 */
const { UsageError, parseArgs, text, has, required, assertKnown } = require('../_shared/args.js')
const { query, propose } = require('../_shared/bridge.js')
const { resolveBot } = require('../_shared/refs.js')

const HELP = `raya-provider —— 模型分配

用法：
  raya-provider list
  raya-provider models [--provider <供应商>]
  raya-provider default --provider <供应商> --model <模型>
  raya-provider override --bot <bot> --provider <供应商> --model <模型>
  raya-provider override --bot <bot> --clear
  raya-provider preselect --provider <供应商> --models <模型1,模型2>
  raya-provider unbind --provider <供应商>

说明：
- 供应商与模型都用目录里的稳定 id（list / models 会打印）。
- 只有已预选、且密钥已配置的模型才能成为默认或覆盖。
- 密钥、绑定新供应商只能在「设置 → 供应商」完成，本命令不接收密钥。
- 解绑前必须先把引用它模型的默认设置与 bot 覆盖改掉，否则会失败。
- 变更会生成确认卡片；用户确认后才生效。

通用：list / models 支持 --json 输出结构化结果。
退出码：0 生效 / 1 被拒绝或失败 / 2 用法错误。`

function main(argv) {
  const { positional, flags } = parseArgs(argv)
  if (has(flags, 'help') || positional.length === 0) {
    console.log(HELP)
    return 0
  }
  const [action, ...rest] = positional
  if (action === 'list') {
    assertKnown(flags, [])
    return listProviders(has(flags, 'json'))
  }
  if (action === 'models') {
    assertKnown(flags, ['provider'])
    return listModels(text(flags, 'provider'), has(flags, 'json'))
  }
  if (action === 'default') {
    assertKnown(flags, ['provider', 'model'])
    return proposeModel(op('set_default', flags), flags)
  }
  if (action === 'override') {
    assertKnown(flags, ['bot', 'provider', 'model', 'clear'])
    const bot = resolveBot(query('org.snapshot', {}), required(flags, 'bot', '目标 bot'))
    if (has(flags, 'clear')) {
      return proposeModel({ kind: 'set_override', botId: bot.id, ref: null }, flags)
    }
    const providerId = required(flags, 'provider', '供应商 id')
    const modelId = required(flags, 'model', '模型 id')
    return proposeModel({ kind: 'set_override', botId: bot.id, ref: { providerId, modelId } }, flags)
  }
  if (action === 'preselect') {
    assertKnown(flags, ['provider', 'models'])
    const models = required(flags, 'models', '模型 id 列表')
      .split(',')
      .map((item) => item.trim())
      .filter(Boolean)
    if (models.length === 0) throw new UsageError('--models 至少要给一个模型 id。')
    return proposeModel({ kind: 'set_preselected', providerId: required(flags, 'provider', '供应商 id'), preselected: models }, flags)
  }
  if (action === 'unbind') {
    assertKnown(flags, ['provider'])
    return proposeModel({ kind: 'remove_provider', providerId: required(flags, 'provider', '供应商 id') }, flags)
  }
  throw new UsageError(`未知子命令「${action}」：list / models / default / override / preselect / unbind。`)
}

function op(kind, flags) {
  return {
    kind,
    providerId: required(flags, 'provider', '供应商 id'),
    modelId: required(flags, 'model', '模型 id')
  }
}

function proposeModel(operation, flags = {}) {
  return propose('model_settings', { kind: 'model_settings', input: { operations: [operation] } }, { json: has(flags, 'json') })
}

function settings() {
  return query('model.settings', {})
}

function listProviders(asJson) {
  const view = settings()
  const snap = query('org.snapshot', {})
  const overrides = Object.entries(view.overrides || {}).map(([botId, ref]) => {
    const bot = findBot(snap, botId)
    return { botId, botName: bot ? bot.name : botId, providerId: ref.providerId, modelId: ref.modelId }
  })
  if (asJson) {
    console.log(
      JSON.stringify(
        {
          default: {
            providerId: view.defaultProviderId || null,
            modelId: view.defaultModelId || null,
            customized: view.customized,
            available: view.defaultAvailable
          },
          boundProviders: view.boundProviders.map((provider) => ({
            providerId: provider.providerId,
            name: provider.name,
            keyRequired: provider.keyRequired,
            keyConfigured: provider.keyConfigured,
            available: provider.available,
            preselected: provider.preselectedModels.map((model) => model.id)
          })),
          overrides
        },
        null,
        2
      )
    )
    return 0
  }
  if (view.boundProviders.length === 0) {
    console.log('还没有绑定任何供应商。绑定与密钥请在「设置 → 供应商」完成。')
    return 0
  }
  const defaultLabel = view.customized
    ? `${view.defaultProviderId} / ${view.defaultModelId}${view.defaultAvailable ? '' : '（当前不可用：密钥缺失）'}`
    : '沿用本机默认（未自定义）'
  console.log(`全局默认：${defaultLabel}`)
  for (const provider of view.boundProviders) {
    const key = provider.keyRequired ? (provider.keyConfigured ? '已配置密钥' : '未配置密钥') : '无需密钥'
    console.log(
      `- ${provider.providerId}（${provider.name}）：${key}；预选 ${provider.preselectedModels
        .map((model) => model.id)
        .join('、') || '无'}`
    )
  }
  for (const override of overrides) {
    console.log(`覆盖：${override.botName} → ${override.providerId} / ${override.modelId}`)
  }
  return 0
}

function findBot(snap, botId) {
  const all = [
    snap.mainBot,
    ...(snap.unassignedBots || []),
    ...snap.organizations.flatMap((organization) => organization.bots)
  ].filter(Boolean)
  return all.find((bot) => bot.id === botId) || null
}

function listModels(providerRef, asJson) {
  const view = settings()
  const candidates = providerRef
    ? view.candidates.filter((item) => item.providerId === providerRef)
    : view.candidates
  if (asJson) {
    console.log(
      JSON.stringify(
        candidates.map((candidate) => ({
          providerId: candidate.providerId,
          modelId: candidate.modelId,
          label: candidate.label,
          available: candidate.available
        })),
        null,
        2
      )
    )
    return 0
  }
  if (view.boundProviders.length === 0) {
    console.log('还没有绑定任何供应商，没有可选模型。')
    return 0
  }
  if (candidates.length === 0) {
    console.log(
      providerRef
        ? `「${providerRef}」没有可用的预选模型。`
        : '还没有预选任何模型。请先在设置里绑定供应商并勾选模型。'
    )
    return 0
  }
  for (const candidate of candidates) {
    const mark = candidate.available ? '' : '（不可用：密钥未配置）'
    console.log(`- ${candidate.providerId} / ${candidate.modelId}：${candidate.label}${mark}`)
  }
  return 0
}

try {
  process.exitCode = main(process.argv.slice(2))
} catch (error) {
  console.error(`错误：${error instanceof Error ? error.message : String(error)}`)
  process.exitCode = error instanceof UsageError && error.usage ? 2 : 1
}
