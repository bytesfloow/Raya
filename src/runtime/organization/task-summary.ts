/**
 * 任务概况：只给数量与状态分布，不含任何任务正文、对话或交付物。
 *
 * 系统管家在删除团队 / 成员前用它把影响面讲清楚；删除前检查与只读查询共用同一份实现，
 * 避免两处口径漂移。
 */
import type { OrganizationRepository } from '../../persistence'

export interface TaskSummaryRow {
  organizationId: string
  organizationName: string
  total: number
  unarchived: number
  working: number
  reported: number
  failed: number
  archived: number
}

export interface TaskSummary {
  total: number
  unarchived: number
  working: number
  reported: number
  failed: number
  archived: number
  organizations: TaskSummaryRow[]
}

type TaskSummarySource = Pick<OrganizationRepository, 'listTasks' | 'getOrganization'>

export function summarizeTasks(repo: TaskSummarySource): TaskSummary {
  const tasks = repo.listTasks()
  const rows = new Map<string, TaskSummaryRow>()
  for (const task of tasks) {
    let row = rows.get(task.organizationId)
    if (!row) {
      row = {
        organizationId: task.organizationId,
        organizationName: repo.getOrganization(task.organizationId)?.name ?? '未知团队',
        total: 0,
        unarchived: 0,
        working: 0,
        reported: 0,
        failed: 0,
        archived: 0
      }
      rows.set(task.organizationId, row)
    }
    row.total += 1
    if (task.status === 'archived') {
      row.archived += 1
      continue
    }
    row.unarchived += 1
    if (task.status === 'dispatched' || task.status === 'working') row.working += 1
    else if (task.status === 'reported') row.reported += 1
    else if (task.status === 'failed') row.failed += 1
  }
  const organizations = [...rows.values()].sort((a, b) =>
    a.organizationName.localeCompare(b.organizationName, 'zh-CN')
  )
  const sum = (key: keyof TaskSummaryRow): number =>
    organizations.reduce((total, item) => total + (item[key] as number), 0)
  return {
    total: tasks.length,
    unarchived: sum('unarchived'),
    working: sum('working'),
    reported: sum('reported'),
    failed: sum('failed'),
    archived: sum('archived'),
    organizations
  }
}
