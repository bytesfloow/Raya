import type { PromptSpec, SessionPromptContext } from '../types'
import { renderIdentity, renderResponsibilities, renderSkills } from './shared'

export const sessionPromptSpec: PromptSpec<SessionPromptContext> = {
  version: 'session@3',
  sections: [
    {
      id: 'identity',
      title: '身份',
      source: 'role',
      render: ({ member }) => renderIdentity(member)
    },
    {
      id: 'role',
      title: '角色定位',
      source: 'role',
      render: ({ member }) => `你是「${member.name}」。`
    },
    {
      id: 'responsibilities',
      title: '职责',
      source: 'custom',
      render: ({ member }) => renderResponsibilities(member)
    },
    {
      id: 'skills',
      title: '技能目录',
      source: 'context',
      render: ({ skills }) => renderSkills(skills)
    }
  ]
}
