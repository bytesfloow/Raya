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
    return listProviders()
  }
  if (action === 'models') {
    assertKnown(flags, ['provider'])
    return listModels(text(flags, 'provider'))
  }
  if (action === 'default') {
    assertKnown(flags, ['provider', 'model'])
    return proposeModel(op('set_default', flags))
  }
  if (action === 'override') {
    assertKnown(flags, ['bot', 'provider', 'model', 'clear'])
    const bot = resolveBot(query('org.snapshot', {}), required(flags, 'bot', '目标 bot'))
    if (has(flags, 'clear')) {
      return proposeModel({ kind: 'set_override', botId: bot.id, ref: null })
    }
    const providerId = required(flags, 'provider', '供应商 id')
    const modelId = required(flags, 'model', '模型 id')
    return proposeModel({ kind: 'set_override', botId: bot.id, ref: { providerId, modelId } })
  }
  if (action === 'preselect') {
    assertKnown(flags, ['provider', 'models'])
    const models = required(flags, 'models', '模型 id 列表')
      .split(',')
      .map((item) => item.trim())
      .filter(Boolean)
    if (models.length === 0) throw new UsageError('--models 至少要给一个模型 id。')
    return proposeModel({ kind: 'set_preselected', providerId: required(flags, 'provider', '供应商 id'), preselected: models })
  }
  if (action === 'unbind') {
    assertKnown(flags, ['provider'])
    return proposeModel({ kind: 'remove_provider', providerId: required(flags, 'provider', '供应商 id') })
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

function proposeModel(operation) {
  return propose('model_settings', { kind: 'model_settings', input: { operations: [operation] } })
}

function settings() {
  return query('model.settings', {})
}

function listProviders() {
  const view = settings()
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
  const overrides = Object.entries(view.overrides || {})
  if (overrides.length > 0) {
    const snap = query('org.snapshot', {})
    for (const [botId, ref] of overrides) {
      const bot = snap.mainBot.id === botId ? snap.mainBot : findBot(snap, botId)
      console.log(`覆盖：${bot ? bot.name : botId} → ${ref.providerId} / ${ref.modelId}`)
    }
  }
  return 0
}

function findBot(snap, botId) {
  const all = [
    snap.mainBot,
    snap.appDevBot,
    ...(snap.unassignedBots || []),
    ...snap.organizations.flatMap((organization) => organization.bots)
  ].filter(Boolean)
  return all.find((bot) => bot.id === botId) || null
}

function listModels(providerRef) {
  const view = settings()
  if (view.boundProviders.length === 0) {
    console.log('还没有绑定任何供应商，没有可选模型。')
    return 0
  }
  const candidates = providerRef
    ? view.candidates.filter((item) => item.providerId === providerRef)
    : view.candidates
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
