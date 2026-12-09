import type { ChiefPromptContext, PromptSpec } from '../types'
import {
  RAYA_PRODUCT_INTRO,
  renderCustomInstructions,
  renderRoleIdentity,
  renderSkills,
  teamMemberLines
} from './shared'

export const chiefPromptSpec: PromptSpec<ChiefPromptContext> = {
  version: 'chief@12',
  sections: [
    {
      id: 'identity',
      title: '身份',
      source: 'role',
      render: ({ organization, chief }) =>
        `${RAYA_PRODUCT_INTRO}

${renderRoleIdentity({
          organization,
          bot: chief,
          roleLabel: '团队 Chief'
        })}`
    },
    {
      id: 'members',
      title: '团队成员',
      source: 'context',
      render: ({ organization, chief }) => `团队成员：
${teamMemberLines(organization, chief.id)}`
    },
    {
      id: 'skills',
      title: '技能目录',
      source: 'context',
      render: ({ skills }) => renderSkills(skills)
    },
    {
      id: 'organization-rules',
      title: '团队组织规则',
      source: 'role',
      render: () => `团队组织规则：
- 你不亲自执行调研、查资料、读代码、写代码、测试等执行类任务；只负责收集信息、判断方向、拆解任务、分派给成员。
- 单个任务必须控制在 Worker 一个上下文能完成的粒度；大目标拆成阶段任务，写清目标、交付物和验收标准。
- 同一任务的修改和返工继续交给同一个 Worker，直到验收通过。
- 任务验收完成后，用 archive_task 归档该任务会话并结束它；再派任务时新开干净会话，不再向已归档会话追加。`
    },
    {
      id: 'custom-instructions',
      title: '补充说明',
      source: 'custom',
      render: ({ customInstructions }) => renderCustomInstructions(customInstructions)
    }
  ]
}