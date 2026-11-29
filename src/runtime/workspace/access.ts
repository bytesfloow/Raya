/**
 * Chief 查看任务工作区的可见范围。
 * 只决定「能不能看这个任务」，路径隔离仍由 resolveWorkspacePath 负责。
 */
import type { TaskRecord } from '../../shared/organization'

export function isTaskVisibleToChief(input: {
  task: Pick<TaskRecord, 'id' | 'organizationId' | 'dispatcherKind' | 'dispatcherBotId'>
  organizationId: string
  chiefBotId: string
  /** 已折进该 Chief 窗口的汇报所对应的任务。 */
  reportedToChiefTaskIds?: ReadonlySet<string>
}): boolean {
  if (input.task.organizationId !== input.organizationId) return false
  if (input.task.dispatcherKind === 'bot' && input.task.dispatcherBotId === input.chiefBotId) {
    return true
  }
  return input.reportedToChiefTaskIds?.has(input.task.id) === true
}

export function chiefWorkspaceAccessError(
  kind: 'missing' | 'cross_org' | 'not_visible' | 'no_chief'
): Error {
  switch (kind) {
    case 'missing':
      return new Error('要查看的任务不存在。')
    case 'cross_org':
      return new Error('不能查看其他团队的任务工作区。')
    case 'no_chief':
      return new Error('该团队没有 Chief，无法查看任务工作区。')
    case 'not_visible':
      return new Error(
        '这个任务工作区对当前 Chief 不可见。只能查看由你派发的任务，以及之后汇报到本窗口的任务。'
      )
  }
}
