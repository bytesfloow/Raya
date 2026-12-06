/**
 * raya CLI 的人读输出。
 *
 * 只负责把运行时返回的结构化结果排版成中文；不读取环境、不发请求。
 * JSON 输出由 index.js 统一处理，保证 stdout 只有一份可解析结果。
 */

function text(value) {
  return typeof value === 'string' ? value : ''
}

function modelLabel(model) {
  const name = text(model && model.name) || text(model && model.id)
  return name
}

function modelRefLabel(ref) {
  if (!ref) return '未设置'
  return `${text(ref.providerName) || text(ref.providerId)} / ${text(ref.modelName) || text(ref.modelId)}`
}

function credentialLabel(provider) {
  if (!provider || provider.keyRequired !== true) return '不需要'
  if (provider.credentialSource === 'raya') return '已保存到 Raya'
  if (provider.credentialSource === 'pi') return '使用本机 PI 凭据'
  return '未配置'
}

function yesNo(value) {
  return value ? '是' : '否'
}

function refLine(reference) {
  if (reference.kind === 'default') {
    return `- 全局默认模型：${text(reference.modelName)}`
  }
  const team = reference.teamName ? `「${reference.teamName}」的 ` : ''
  return `- bot ${team}${text(reference.botName) || text(reference.botId)}：${text(reference.modelName)}`
}

function providerList(data) {
  if (!data || typeof data !== 'object') {
    return 'Raya 没有返回可读的提供商数据。'
  }
  const providers = Array.isArray(data.providers) ? data.providers : []
  const bound = providers.filter((provider) => provider.bound)
  const unbound = providers.filter((provider) => !provider.bound)
  const lines = []

  if (data.customized && data.default) {
    const status = data.default.available ? '' : '（当前不可用：密钥缺失）'
    lines.push(`默认模型：${data.default.providerName} / ${data.default.modelName}${status}`)
  } else {
    lines.push('默认模型：沿用本机默认（未自定义）')
  }
  if (Array.isArray(data.overrides) && data.overrides.length > 0) {
    for (const override of data.overrides) {
      const team = override.teamName ? `（${override.teamName}）` : ''
      lines.push(
        `覆盖：${override.botName}${team} → ${override.providerName} / ${override.modelName}`
      )
    }
  }
  if (providers.length === 0) {
    lines.push(data.error ? `目录读取失败：${data.error}` : '本机 PI 没有发现任何提供商。')
    return lines.join('\n')
  }

  lines.push('')
  lines.push(`已绑定（${bound.length}）：`)
  if (bound.length === 0) lines.push('- 无')
  for (const provider of bound) {
    const key = !provider.keyRequired
      ? '无需密钥'
      : provider.keyConfigured
        ? '密钥已配置'
        : provider.available
          ? '使用本机 PI 凭据'
          : '未配置密钥'
    const selected = provider.preselected.map(modelLabel).join('、') || '无'
    const status = provider.available ? '' : '；当前不可用'
    lines.push(`- ${provider.name}（${provider.id}）：${key}；预选 ${selected}${status}`)
  }

  lines.push('')
  lines.push(`未绑定（${unbound.length}）：`)
  if (unbound.length === 0) lines.push('- 无')
  for (const provider of unbound) {
    const key = provider.keyRequired ? '需要密钥' : '无需密钥'
    lines.push(
      `- ${provider.name}（${provider.id}）：${key}；本机有 ${provider.modelCount} 个模型`
    )
  }
  if (data.error) lines.push(`\n注意：${data.error}`)
  return lines.join('\n')
}

function providerShow(data) {
  if (!data || !data.provider) return 'Raya 没有返回可读的供应商数据。'
  const provider = data.provider
  const lines = [
    `${provider.name}（${provider.id}）`,
    `绑定：${provider.bound ? '已绑定' : '未绑定'}`,
    `密钥：${provider.keyRequired ? `需要，${credentialLabel(provider)}` : '不需要'}`,
    `可用：${yesNo(provider.available)}`
  ]
  if (data.preselected && data.preselected.length > 0) {
    lines.push(
      `预选模型（${data.preselected.length}）：${data.preselected.map(modelLabel).join('、')}`
    )
  } else {
    lines.push('预选模型：无')
  }
  lines.push(`模型总数：${data.modelCount ?? 0}`)
  const usages = data.usages || {}
  if (usages.defaultModelId) {
    lines.push(`全局默认：${text(usages.defaultModelName) || text(usages.defaultModelId)}`)
  } else {
    lines.push('全局默认：否')
  }
  if (Array.isArray(usages.overrides) && usages.overrides.length > 0) {
    lines.push(`bot 覆盖（${usages.overrides.length}）：`)
    for (const override of usages.overrides) {
      const team = override.teamName ? `「${override.teamName}」的 ` : ''
      lines.push(
        `- ${team}${override.botName}：${override.modelName}`
      )
    }
  } else {
    lines.push('bot 覆盖：无')
  }
  return lines.join('\n')
}

function providerModels(data) {
  if (!data || !data.provider) return 'Raya 没有返回可读的模型数据。'
  const models = Array.isArray(data.models) ? data.models : []
  const start = data.offset + 1
  const end = data.offset + models.length
  const lines = [
    `${data.provider.name}（${data.provider.id}）的模型：共 ${data.total} 个` +
      (models.length > 0 ? `，显示 ${start}-${end}` : '')
  ]
  for (const model of models) {
    const flags = []
    if (model.preselected) flags.push('已预选')
    if (model.isDefault) flags.push('默认')
    if (model.usedByBots > 0) flags.push(`被 ${model.usedByBots} 个 bot 覆盖`)
    const meta = []
    if (model.contextWindow) meta.push(`上下文 ${model.contextWindow}`)
    if (model.maxTokens) meta.push(`输出 ${model.maxTokens}`)
    if (model.reasoning) meta.push('推理')
    if (Array.isArray(model.input) && model.input.length > 0) {
      meta.push(`输入 ${model.input.join('+')}`)
    }
    const flagText = flags.length > 0 ? `[${flags.join('·')}]` : ''
    const suffix = [flagText, meta.join('，')].filter(Boolean).join('  ')
    lines.push(`- ${model.id}  ${model.name}${suffix ? `  ${suffix}` : ''}`)
  }
  if (data.truncated) {
    lines.push(
      `\n已显示 ${start}-${end}，共 ${data.total} 个；用 --offset ${data.offset + models.length} 查看更多。`
    )
  }
  return lines.join('\n')
}

function providerBind(data) {
  const provider = data.provider
  if (data.alreadyBound && !data.changed) {
    return `「${provider.name}」已经是绑定状态，预选模型没有变化。`
  }
  const lines = [
    `已绑定 ${provider.name}（${provider.id}）。`,
    `预选模型（${data.preselected.length}）：${data.preselected.map(modelLabel).join('、')}`,
    `密钥：${credentialLabel(provider)}`
  ]
  lines.push(defaultLine(data.default))
  return lines.join('\n')
}

function providerSelect(data) {
  const provider = data.provider
  if (!data.changed) {
    return `「${provider.name}」的预选模型没有变化。`
  }
  return [
    `已更新「${provider.name}」的预选模型（${data.preselected.length}）：${data.preselected
      .map(modelLabel)
      .join('、')}`
  ].join('\n')
}

function providerUnbind(data) {
  if (data.dryRun) return previewUnbind(data)
  const provider = data.provider
  if (data.alreadyUnbound) {
    return `「${provider.name}」本来就没有绑定，未做修改。`
  }
  const lines = [`已解除「${provider.name}」的绑定。`]
  if (data.removedPreselected.length > 0) {
    lines.push(
      `已移除预选模型（${data.removedPreselected.length}）：${data.removedPreselected
        .map(modelLabel)
        .join('、')}`
    )
  }
  lines.push(
    data.keyRemoved ? 'Raya 保存的密钥：已移除。' : 'Raya 保存的密钥：本来没有。'
  )
  return lines.join('\n')
}

function previewUnbind(data) {
  const would = data.wouldRemove || {}
  const lines = ['预览：解除绑定会做以下变更。']
  lines.push(`- 绑定：${would.binding ? '会移除' : '本来就没有'}`)
  if (Array.isArray(would.preselected) && would.preselected.length > 0) {
    lines.push(`- 预选模型：${would.preselected.map(modelLabel).join('、')}`)
  }
  lines.push(`- Raya 保存的密钥：${would.key ? '会移除' : '本来没有'}`)
  lines.push(...referenceLines(data))
  if (data.blocked) {
    lines.push(`- 引用检查：会被拒绝`)
    if (data.blockText) lines.push(`原因：${data.blockText}`)
  } else {
    lines.push('- 引用检查：通过')
  }
  if (data.hint) lines.push(`提示：${data.hint}`)
  return lines.join('\n')
}

function providerKey(data) {
  const provider = data.provider
  if (!data.changed) {
    return `「${provider.name}」的密钥没有变化。`
  }
  return `已保存「${provider.name}」的密钥。\n密钥来源：${credentialLabel(provider)}`
}

function providerKeyRemove(data) {
  if (data.dryRun) {
    const lines = ['预览：移除供应商密钥。']
    lines.push(`- Raya 保存的密钥：${data.wouldRemove?.key ? '会移除' : '本来没有'}`)
    lines.push(...referenceLines(data))
    lines.push(
      `- 引用检查：${data.blocked ? '会被拒绝' : '通过'}`
    )
    if (data.blockText) lines.push(`原因：${data.blockText}`)
    if (data.hint) lines.push(`提示：${data.hint}`)
    return lines.join('\n')
  }
  return `已移除「${data.provider.name}」的密钥。\n密钥来源：${credentialLabel(data.provider)}`
}

function modelDefault(data) {
  const after = data.default.after
  if (!after) return '默认模型已清空，沿用本机 PI 默认。'
  if (!data.changed) {
    return `默认模型已经是 ${modelRefLabel(after)}，未做修改。`
  }
  const before = data.default.before
  return [
    `已设置默认模型：${modelRefLabel(after)}。`,
    before ? `之前：${modelRefLabel(before)}` : '之前：未设置（沿用本机 PI 默认）'
  ].join('\n')
}

function modelOverride(data) {
  const bot = data.bot
  const team = bot.teamName ? `「${bot.teamName}」的 ` : ''
  const after = data.override.after
  if (!after) {
    if (!data.changed) {
      return `「${team}${bot.name}」本来就没有模型覆盖。`
    }
    return `已清除「${team}${bot.name}」的模型覆盖，现在使用系统默认。`
  }
  if (!data.changed) {
    return `「${team}${bot.name}」的模型覆盖已经是 ${modelRefLabel(after)}，未做修改。`
  }
  return [
    `已把「${team}${bot.name}」的模型覆盖设为 ${modelRefLabel(after)}。`,
    data.override.before
      ? `之前：${modelRefLabel(data.override.before)}`
      : '之前：使用系统默认'
  ].join('\n')
}

function modelOverrideClear(data) {
  if (data.dryRun) {
    const lines = ['预览：清除 bot 模型覆盖。']
    lines.push(
      `- 当前覆盖：${data.wouldRemove?.override ? modelRefLabel(data.wouldRemove.override) : '本来没有'}`
    )
    lines.push('- 引用检查：通过')
    return lines.join('\n')
  }
  return modelOverride(data)
}

function defaultLine(value) {
  const after = value.after
  if (!after) return '默认模型：未设置（沿用本机 PI 默认）'
  if (value.changed) {
    return `默认模型：已设为 ${modelRefLabel(after)}（之前 ${
      value.before ? modelRefLabel(value.before) : '未设置'
    }）`
  }
  return `默认模型：保持 ${modelRefLabel(after)}`
}

function referenceLines(data) {
  const references = Array.isArray(data.references) ? data.references : []
  if (references.length === 0) return ['- 引用位置：无']
  return ['- 引用位置：', ...references.map(refLine)]
}

module.exports = {
  referenceLine: refLine,
  providerList,
  providerShow,
  providerModels,
  providerBind,
  providerSelect,
  providerUnbind,
  providerKey,
  providerKeyRemove,
  modelDefault,
  modelOverride,
  modelOverrideClear
}
