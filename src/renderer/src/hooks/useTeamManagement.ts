import { useCallback, useState } from 'react'
import type {
  BotRecord,
  OrganizationSnapshot,
  OrganizationView,
  SystemAction
} from '@shared/organization'
import type { ManagementRequest, UnarchivedBreakdown } from '../components/ManagementModals'
import { humanizeIpcError } from '../lib/ipc-error'

interface TeamManagementOptions {
  snapshot: OrganizationSnapshot | null
  setSnapshot: (next: OrganizationSnapshot) => void
}

export interface TeamManagementState {
  management: ManagementRequest | null
  managementBusy: boolean
  managementError: string | null
  openMemberAction: (bot: BotRecord, action: 'move' | 'copy' | 'delete') => void
  openOrganizationAction: (
    kind: 'copy_organization' | 'delete_organization',
    organization: OrganizationView
  ) => void
  cancelManagement: () => void
  applyManagement: (action: SystemAction) => Promise<void>
}

/** 成员 / 团队管理弹窗：提交后直接执行。 */
export function useTeamManagement({
  snapshot,
  setSnapshot
}: TeamManagementOptions): TeamManagementState {
  const [management, setManagement] = useState<ManagementRequest | null>(null)
  const [managementBusy, setManagementBusy] = useState(false)
  const [managementError, setManagementError] = useState<string | null>(null)

  const unarchivedForBot = useCallback(
    (bot: BotRecord): UnarchivedBreakdown => {
      const tasks = (snapshot?.tasks ?? []).filter(
        (task) => task.executorBotId === bot.id && task.status !== 'archived'
      )
      return {
        total: tasks.length,
        working: tasks.filter(
          (task) => task.status === 'working' || task.status === 'dispatched'
        ).length,
        reported: tasks.filter((task) => task.status === 'reported').length,
        failed: tasks.filter((task) => task.status === 'failed').length
      }
    },
    [snapshot]
  )

  const openMemberAction = useCallback(
    (bot: BotRecord, action: 'move' | 'copy' | 'delete'): void => {
      if (!bot.organizationId) return
      setManagementError(null)
      const unarchived = unarchivedForBot(bot)
      if (action !== 'copy' && unarchived.total > 0) {
        setManagement({
          kind: 'blocked',
          bot,
          action: action === 'move' ? '移动' : '删除',
          unarchived
        })
        return
      }
      setManagement({
        kind: action === 'move' ? 'move_member' : action === 'copy' ? 'copy_member' : 'delete_member',
        bot
      })
    },
    [unarchivedForBot]
  )

  const openOrganizationAction = useCallback(
    (kind: 'copy_organization' | 'delete_organization', organization: OrganizationView): void => {
      setManagement({ kind, organization })
    },
    []
  )

  const cancelManagement = useCallback((): void => {
    if (managementBusy) return
    setManagement(null)
    setManagementError(null)
  }, [managementBusy])

  const applyManagement = useCallback(
    async (action: SystemAction): Promise<void> => {
      setManagementBusy(true)
      setManagementError(null)
      try {
        // 界面与 Main bot 的系统命令共用同一条校验与执行路径。
        const next = await window.raya.org.apply(action)
        setSnapshot(next)
        setManagement(null)
      } catch (error) {
        setManagementError(humanizeIpcError(error))
      } finally {
        setManagementBusy(false)
      }
    },
    [setSnapshot]
  )

  return {
    management,
    managementBusy,
    managementError,
    openMemberAction,
    openOrganizationAction,
    cancelManagement,
    applyManagement
  }
}