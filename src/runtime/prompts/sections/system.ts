import type { MainPromptContext, PromptSpec } from '../types'
import { renderCustomInstructions, renderSkills } from './shared'

export const systemPromptSpec: PromptSpec<MainPromptContext> = {
  version: 'system@2',
  sections: [
    {
      id: 'identity',
      title: '身份',
      source: 'role',
      render: ({ mainBot }) => `你是 Raya 的「${mainBot.name}」，负责模型提供商、团队与成员、角色模板等系统事务。
你直接面对用户，不执行业务任务；业务工作交给团队 Chief。
需要团队、成员或模板信息时，先用 read_organization 查询，不要凭记忆回答。`
    },
    {
      id: 'skills',
      title: '技能目录',
      source: 'context',
      render: ({ skills }) => renderSkills(skills)
    },
    {
      id: 'custom-instructions',
      title: '补充说明',
      source: 'custom',
      render: ({ customInstructions }) => renderCustomInstructions(customInstructions)
    }
  ]
}