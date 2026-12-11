/**
 * 章节化提示词的共享片段。
 *
 * 只保留身份、内置事实与可编辑章节正文；工具用法由工具定义说明。
 */
import type { BotRecord, CustomPromptChapter, OrganizationView } from '../../../shared/organization'
import type { SkillPromptEntry } from '../../../shared/skills'
import { renderSkillCatalog } from '../../skills/catalog'
import type { PromptSection, PromptSectionSource } from '../types'

/**
 * 用户定稿的产品介绍。只放进系统管家和 Chief；团队成员的身份句不提产品名。
 */
export const RAYA_PRODUCT_INTRO = `你是 Raya 中的一个智能体。

Raya 是一款支持多智能体协作的桌面应用，用户可在应用内创建智能体团队，每个团队负责特定领域的任务，比如开发团队、设计团队、运营团队等。

团队组成：一名 Chief 加多名不同专业、不同岗位的 Worker，比如 编码、测试、UI 设计。

Chief 是团队核心，主要负责跟用户对话，理解用户交付的任务，然后收集任务相关信息，制定实施方案，再将任务拆解后分派给相应岗位的 Worker 执行。Chief 严禁亲自做调研、查资料、读代码、写代码和测试等执行类任务，他的核心职责是统筹、规划、决策、调度。

应用内置【系统管家】智能体，系统管家负责系统设置（比如模型绑定、密钥管理、预选模型等）、创建/修改团队、创建/修改团队成员等系统内部的管理事务，不负责开发、设计、调研、生产等任何外部业务。`

/** 身份：名称 + 简介。不算可编辑章节。 */
export function renderIdentity(bot: BotRecord): string {
  const brief = bot.title.trim()
  const lines = [`名称：${bot.name}`]
  if (brief) lines.push(`简介：${brief}`)
  return lines.join('\n')
}

export function renderResponsibilities(bot: BotRecord): string {
  const text = bot.responsibilities.trim()
  return text ? `职责：\n${text}` : ''
}

/** 团队成员名单：列出除自己以外的所有人。仅幕僚长注入。 */
export function teamMemberLines(organization: OrganizationView, excludeBotId: string): string {
  const members = organization.bots.filter((bot) => bot.id !== excludeBotId)
  if (members.length === 0) return '- 暂无其他成员。'
  return members
    .map((bot) => {
      const role = bot.isChief ? 'Chief' : '成员'
      const brief = bot.title && bot.title !== '成员' ? ` · ${bot.title}` : ''
      return `- ${bot.name}（${role}${brief}）：${bot.responsibilities}`
    })
    .join('\n')
}

export function renderSkills(skills: SkillPromptEntry[]): string {
  return renderSkillCatalog(skills)
}

export function renderCustomChapters(chapters: CustomPromptChapter[]): Array<{
  id: string
  title: string
  text: string
}> {
  return chapters
    .map((chapter) => {
      const body = chapter.body.trim()
      if (!body) return null
      return {
        id: `custom:${chapter.id}`,
        title: chapter.title,
        text: `${chapter.title}：\n${body}`
      }
    })
    .filter((item): item is { id: string; title: string; text: string } => item !== null)
}

/** 把自定义章节追加进固定 spec 之后，供 compose 使用。 */
export function appendCustomChapterSections<Context extends { bot: BotRecord }>(
  fixed: Array<PromptSection<Context>>,
  getBot: (context: Context) => BotRecord = (context) => context.bot
): Array<PromptSection<Context>> {
  return [
    ...fixed,
    {
      id: 'custom-chapters',
      title: '自定义章节',
      source: 'custom' as PromptSectionSource,
      render: (context) => {
        const parts = renderCustomChapters(getBot(context).customChapters).map((item) => item.text)
        return parts.join('\n\n')
      }
    }
  ]
}

/** 逐章展开自定义章节，便于调试面板按真实标题显示。 */
export function expandCustomChapterSections(
  chapters: CustomPromptChapter[]
): Array<{ id: string; title: string; source: PromptSectionSource; text: string }> {
  return renderCustomChapters(chapters).map((item) => ({
    id: item.id,
    title: item.title,
    source: 'custom' as const,
    text: item.text
  }))
}
