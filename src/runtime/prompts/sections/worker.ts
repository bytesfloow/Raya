import type { PromptSpec, TaskPromptContext } from '../types'
import {
  renderCustomInstructions,
  renderRoleIdentity,
  renderSkills,
  teamMemberLines
} from './shared'

export const taskPromptSpec: PromptSpec<TaskPromptContext> = {
  version: 'task@2',
  sections: [
    {
      id: 'identity',
      title: '身份',
      source: 'role',
      render: ({ organization, executor, profile }) =>
        renderRoleIdentity({
          organization,
          bot: executor,
          profile,
          roleLabel: '成员'
        })
    },
    {
      id: 'task',
      title: '当前任务',
      source: 'context',
      render: ({ task, dispatcherName }) => `当前任务：
- 标题：${task.title}
- 派发者：${dispatcherName}
- 说明：
${task.instructions}`
    },
    {
      id: 'members',
      title: '团队成员',
      source: 'context',
      render: ({ organization, executor }) => `团队成员：
${teamMemberLines(organization, executor.id)}`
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