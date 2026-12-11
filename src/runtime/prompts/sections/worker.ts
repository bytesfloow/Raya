import type { PromptSpec, SessionPromptContext } from '../types'
import {
  renderCustomInstructions,
  renderRoleIdentity,
  renderSkills,
  teamMemberLines
} from './shared'

export const sessionPromptSpec: PromptSpec<SessionPromptContext> = {
  version: 'session@1',
  sections: [
    {
      id: 'identity',
      title: '身份',
      source: 'role',
      render: ({ organization, member }) =>
        renderRoleIdentity({
          organization,
          bot: member,
          roleLabel: '成员'
        })
    },
    {
      id: 'session',
      title: '当前会话',
      source: 'context',
      render: ({ session, chiefName }) => `当前会话：
- 任务标题：${session.title}
- 幕僚长：${chiefName}
- 任务说明：
${session.instructions}`
    },
    {
      id: 'members',
      title: '团队成员',
      source: 'context',
      render: ({ organization, member }) => `团队成员：
${teamMemberLines(organization, member.id)}`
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
