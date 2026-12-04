/**
 * 系统现状概览：注入系统管家提示词的一小段事实快照。
 *
 * 目的：让它一开口就知道世界长什么样，不必每次先跑一轮查询，
 * 也减少它拿旧记忆回答「现在有哪些团队」这类问题。
 * 它是会话创建时的快照，可能过期；提示词里明确要求动手前用命令核对。
 */
import type { OrganizationRepository } from '../../persistence'
import type { ModelSettingsService } from '../settings/model-settings'
import { summarizeTasks } from '../organization/task-summary'

export interface OverviewInput {
  repo: OrganizationRepository
  modelSettings?: ModelSettingsService
  pendingProposalTitles: string[]
}

export function renderMainBotOverview(input: OverviewInput): string {
  const { repo, modelSettings, pendingProposalTitles } = input
  const lines: string[] = []

  const organizations = repo.listOrganizations()
  const currentOrganizationId = repo.getCurrentOrganizationId()
  if (organizations.length === 0) {
    lines.push('团队：还没有任何团队（需要用户先建一个）。')
  } else {
    const names = organizations
      .map((organization) => {
        const chief = organization.bots.find((bot) => bot.isChief)
        const members = organization.bots.filter((bot) => !bot.isChief).length
        return `${organization.name}（Chief ${chief?.name ?? '缺失'}，成员 ${members} 人）`
      })
      .join('；')
    const current = organizations.find((item) => item.id === currentOrganizationId)
    lines.push(`团队：${organizations.length} 个 —— ${names}。当前团队：${current?.name ?? '无'}。`)
  }

  const unassigned = repo.getSnapshotBase().unassignedBots
  if (unassigned.length > 0) {
    lines.push(`未分配 bot：${unassigned.length} 个（${unassigned.map((bot) => bot.name).join('、')}）。`)
  }

  const tasks = summarizeTasks(repo)
  if (tasks.total === 0) {
    lines.push('任务：当前没有任何任务。')
  } else {
    lines.push(
      `任务：共 ${tasks.total} 项；未归档 ${tasks.unarchived} 项（进行中 ${tasks.working}、已汇报未归档 ${tasks.reported}、失败未归档 ${tasks.failed}）；已归档 ${tasks.archived} 项。`
    )
  }

  const model = describeModels(modelSettings)
  if (model) lines.push(model)

  lines.push(
    pendingProposalTitles.length > 0
      ? `待确认变更：${pendingProposalTitles.length} 张（${pendingProposalTitles.join('、')}）。`
      : '待确认变更：无。'
  )

  return lines.map((line) => `- ${line}`).join('\n')
}

function describeModels(modelSettings?: ModelSettingsService): string | null {
  if (!modelSettings) return null
  let view
  try {
    view = modelSettings.getView()
  } catch {
    return null
  }
  const parts: string[] = []
  if (view.customized) {
    parts.push(
      `默认模型 ${view.defaultProviderId} / ${view.defaultModelId}${view.defaultAvailable ? '' : '（当前不可用：密钥缺失）'}`
    )
  } else {
    parts.push('默认模型沿用本机默认（未自定义）')
  }
  if (view.boundProviders.length === 0) {
    parts.push('还没有绑定任何供应商（需要用户去设置页绑定并填密钥）')
  } else {
    const missing = view.boundProviders.filter((provider) => provider.keyRequired && !provider.keyConfigured)
    parts.push(
      `已绑定 ${view.boundProviders.length} 家供应商${
        missing.length > 0 ? `，其中 ${missing.length} 家未配置密钥` : '，密钥齐全'
      }`
    )
  }
  const overrideCount = Object.keys(view.overrides ?? {}).length
  if (overrideCount > 0) parts.push(`有 ${overrideCount} 个 bot 单独指定了模型`)
  return `模型：${parts.join('；')}。`
}
