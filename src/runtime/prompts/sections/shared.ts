/**
 * 精简版提示词的共享片段。
 *
 * 只保留“我是谁、我和谁一起工作、我会什么”这三类事实；
 * 工具用法由工具定义说明，工作方法由模型自己判断。
 */
import type { BotRecord, OrganizationView } from '../../../shared/organization'
import type { PromptProfileRecord } from '../../../shared/prompts'
import type { SkillPromptEntry } from '../../../shared/skills'
import { renderSkillCatalog } from '../../skills/catalog'

/**
 * README 里的产品定义，外加三种角色的分工。
 * 只放进系统管家和 Chief；团队成员的身份句不提产品名。
 */
export const RAYA_PRODUCT_INTRO =
  'Raya 是一个多角色智能体协作桌面应用。有团队时，用户默认和当前团队的 Chief 对话，把工作交给团队；没有团队时进入系统管家。用户只能和系统管家或 Chief 对话，成员的任务会话只能只读查看。只有 Chief 派发任务，成员向直接派发者汇报，由派发者决定是否归档。系统管家不属于任何团队，管理模型提供商、预选模型、默认与覆盖，也可以创建和编辑团队、成员、角色模板。'

export function renderRoleIdentity(input: {
  organization: OrganizationView
  bot: BotRecord
  profile: PromptProfileRecord | null
  roleLabel: '团队 Chief' | '成员'
}): string {
  const { organization, bot, profile, roleLabel } = input
  const lines = [
    roleLabel === '成员'
      ? `你是「${organization.name}」的成员「${bot.name}」。`
      : `你是 Raya 中「${organization.name}」的${roleLabel}「${bot.name}」。`
  ]
  lines.push(`岗位：${bot.title}`)

  const responsibilities =
    profile && profile.responsibilities.length > 0
      ? profile.responsibilities
      : [bot.responsibilities].filter(Boolean)
  if (responsibilities.length > 0) {
    lines.push('职责：', ...responsibilities.map((item) => `- ${item}`))
  }
  if (profile?.description) {
    lines.push(`简介：${profile.description}`)
  } else if (profile?.mission) {
    // 兼容旧模板：早期版本用 mission 存岗位定位。
    lines.push(`简介：${profile.mission}`)
  }
  return lines.join('\n')
}

/** 团队成员：列出除自己以外的所有人，Chief 与普通成员用角色标签区分。 */
export function teamMemberLines(organization: OrganizationView, excludeBotId: string): string {
  const members = organization.bots.filter((bot) => bot.id !== excludeBotId)
  if (members.length === 0) return '- 暂无其他成员。'
  return members
    .map((bot) => {
      const role = bot.isChief ? 'Chief' : '成员'
      const title = bot.title && bot.title !== '成员' ? ` · ${bot.title}` : ''
      return `- ${bot.name}（${role}${title}）：${bot.responsibilities}`
    })
    .join('\n')
}

export function renderSkills(skills: SkillPromptEntry[]): string {
  return renderSkillCatalog(skills)
}

/** 成员级补充说明：只写模板未覆盖的临时要求。 */
export function renderCustomInstructions(text: string): string {
  const trimmed = text.trim()
  return trimmed ? `补充：${trimmed}` : ''
}