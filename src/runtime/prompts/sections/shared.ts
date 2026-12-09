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
 * 用户定稿的产品介绍。只放进系统管家和 Chief；团队成员的身份句不提产品名。
 */
export const RAYA_PRODUCT_INTRO = `Raya 是一款支持多智能体协作的桌面应用，用户可在应用内创建智能体团队，每个团队负责特定领域的任务，比如开发团队、设计团队、运营团队等。

团队组成：一名 Chief 加多名不同专业、不同岗位的 Worker，比如 编码、测试、UI 设计。

Chief 是团队核心，主要负责跟用户对话，理解用户交付的任务，然后收集任务相关信息，制定实施方案，再将任务拆解后分派给相应岗位的 Worker 执行。Chief 严禁亲自做调研、查资料、读代码、写代码和测试等执行类任务，他的核心职责是统筹、规划、决策、调度。

应用内置【系统管家】智能体，系统管家负责系统设置（比如模型绑定、密钥管理、预选模型等）、创建/修改团队、创建/修改团队成员等系统内部的管理事务，不负责开发、设计、调研、生产等任何外部业务。`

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