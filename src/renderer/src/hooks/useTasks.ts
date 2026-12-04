import { useCallback, useEffect, useState } from 'react'
import type { OrganizationView } from '@shared/organization'
import type { TaskConversationView } from '@shared/chat'
import type { ActiveView } from '../lib/organization-view'
import { humanizeIpcError } from '../lib/ipc-error'

interface TasksOptions {
  activeView: ActiveView | null
  activeOrganization: OrganizationView | null
}

export interface TasksState {
  taskConversation: TaskConversationView | null
  taskConversationError: string | null
  setTaskConversationError: (message: string | null) => void
  taskConversationLoading: string | null
  closeTaskConversation: () => void
  openTaskConversation: (taskId: string) => Promise<void>
}

/**
 * 任务会话域：用户只与团队 Chief 对话；执行者的任务会话仅以只读弹窗查看。
 */
export function useTasks({
  activeView,
  activeOrganization
}: TasksOptions): TasksState {
  const [taskConversation, setTaskConversation] = useState<TaskConversationView | null>(null)
  const [taskConversationError, setTaskConversationError] = useState<string | null>(null)
  const [taskConversationLoading, setTaskConversationLoading] = useState<string | null>(null)

  useEffect(() => {
    setTaskConversation(null)
    setTaskConversationError(null)
  }, [activeView])

  const closeTaskConversation = useCallback((): void => {
    setTaskConversation(null)
    setTaskConversationError(null)
  }, [])

  const openTaskConversation = useCallback(
    async (taskId: string): Promise<void> => {
      const organizationId = activeOrganization?.id
      if (!organizationId) return
      setTaskConversationError(null)
      setTaskConversationLoading(taskId)
      try {
        const conversation = await window.raya.tasks.getConversation(organizationId, taskId)
        setTaskConversation(conversation)
      } catch (error) {
        setTaskConversationError(`读取任务会话失败：${humanizeIpcError(error)}`)
      } finally {
        setTaskConversationLoading(null)
      }
    },
    [activeOrganization]
  )

  return {
    taskConversation,
    taskConversationError,
    setTaskConversationError,
    taskConversationLoading,
    closeTaskConversation,
    openTaskConversation
  }
}
