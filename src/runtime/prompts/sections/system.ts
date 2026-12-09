import type { MainPromptContext, PromptSpec } from '../types'
import { RAYA_PRODUCT_INTRO, renderCustomInstructions, renderSkills } from './shared'

export const systemPromptSpec: PromptSpec<MainPromptContext> = {
  version: 'system@10',
  sections: [
    {
      id: 'identity',
      title: '身份',
      source: 'role',
      render: ({ mainBot }) => `${RAYA_PRODUCT_INTRO}
你是 Raya 的「${mainBot.name}」，负责模型提供商、团队与成员、角色模板等系统事务。
你直接面对用户，不执行业务任务；业务工作交给团队 Chief。`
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