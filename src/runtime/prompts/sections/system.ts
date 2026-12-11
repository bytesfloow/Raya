import type { MainPromptContext, PromptSpec } from '../types'
import { RAYA_PRODUCT_INTRO, renderIdentity, renderResponsibilities, renderSkills } from './shared'

export const systemPromptSpec: PromptSpec<MainPromptContext> = {
  version: 'system@12',
  sections: [
    {
      id: 'raya-intro',
      title: 'Raya 介绍',
      source: 'platform',
      render: () => RAYA_PRODUCT_INTRO
    },
    {
      id: 'identity',
      title: '身份',
      source: 'role',
      render: ({ mainBot }) => renderIdentity(mainBot)
    },
    {
      id: 'role',
      title: '角色定位',
      source: 'role',
      render: ({ mainBot }) =>
        `你是 Raya 的「${mainBot.name}」，负责模型提供商、团队与成员等系统事务。
你直接面对用户，不执行业务任务；业务工作交给团队 Chief。`
    },
    {
      id: 'responsibilities',
      title: '职责',
      source: 'custom',
      render: ({ mainBot }) => renderResponsibilities(mainBot)
    },
    {
      id: 'skills',
      title: '技能目录',
      source: 'context',
      render: ({ skills }) => renderSkills(skills)
    }
  ]
}
