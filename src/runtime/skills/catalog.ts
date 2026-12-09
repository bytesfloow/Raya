/**
 * 系统提示词里的技能短目录。
 *
 * 只列名称、简介和 SKILL.md 路径；怎么用由模型自己判断。
 */
import { collapseSkillDescription, type SkillPromptEntry } from '../../shared/skills'

export function renderSkillCatalog(skills: SkillPromptEntry[]): string {
  if (skills.length === 0) return '技能：暂无。'
  const lines = skills.map((skill) => {
    const description = collapseSkillDescription(skill.description)
    return `- ${skill.name}：${description}\n  位置：\`${skill.filePath}\``
  })
  return `技能：\n${lines.join('\n')}`
}