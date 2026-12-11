import { useCallback, useEffect, useState } from 'react'
import type { OrganizationSnapshot } from '@shared/organization'
import type { SessionConversationView } from '@shared/chat'
import type { ActiveView } from '../lib/organization-view'
import { humanizeIpcError } from '../lib/ipc-error'

interface SessionsOptions {
  activeView: ActiveView | null
  /** 关闭会话后刷新快照用。 */
  setSnapshot: (next: OrganizationSnapshot) => void
}

export interface SessionsState {
  sessionConversation: SessionConversationView | null
  sessionConversationError: string | null
  setSessionConversationError: (message: string | null) => void
  sessionConversationLoading: string | null
  /** 正在关闭中的会话 id。 */
  closingSessionId: string | null
  closeSessionConversation: () => void
  /** 读取某条成员会话的只读对话。 */
  openSessionConversation: (organizationId: string, sessionId: string) => Promise<void>
  /** 手动关闭仍开启的会话（幕僚长忘记关闭时的兜底）。 */
  closeSession: (organizationId: string, sessionId: string) => Promise<void>
}

/**
 * 成员会话域：用户只与团队 Chief 对话；成员会话仅以只读弹窗查看。
 * 用户也可以手动关闭仍开启的会话。
 */
export function useSessions({
  activeView,
  setSnapshot
}: SessionsOptions): SessionsState {
  const [sessionConversation, setSessionConversation] = useState<SessionConversationView | null>(
    null
  )
  const [sessionConversationError, setSessionConversationError] = useState<string | null>(null)
  const [sessionConversationLoading, setSessionConversationLoading] = useState<string | null>(null)
  const [closingSessionId, setClosingSessionId] = useState<string | null>(null)

  useEffect(() => {
    setSessionConversation(null)
    setSessionConversationError(null)
  }, [activeView])

  const closeSessionConversation = useCallback((): void => {
    setSessionConversation(null)
    setSessionConversationError(null)
  }, [])

  const openSessionConversation = useCallback(
    async (organizationId: string, sessionId: string): Promise<void> => {
      if (!organizationId) return
      setSessionConversationError(null)
      setSessionConversationLoading(sessionId)
      try {
        const conversation = await window.raya.sessions.getConversation(
          organizationId,
          sessionId
        )
        setSessionConversation(conversation)
      } catch (error) {
        setSessionConversationError(`读取会话失败：${humanizeIpcError(error)}`)
      } finally {
        setSessionConversationLoading(null)
      }
    },
    []
  )

  const closeSession = useCallback(
    async (organizationId: string, sessionId: string): Promise<void> => {
      if (!organizationId) return
      if (closingSessionId) return
      setClosingSessionId(sessionId)
      setSessionConversationError(null)
      try {
        await window.raya.sessions.close(organizationId, sessionId)
        // 关闭即归档：快照要重新拉一次，列表与归档索引才会同步。
        const next = await window.raya.org.getSnapshot()
        setSnapshot(next)
      } catch (error) {
        setSessionConversationError(`关闭会话失败：${humanizeIpcError(error)}`)
      } finally {
        setClosingSessionId(null)
      }
    },
    [closingSessionId, setSnapshot]
  )

  return {
    sessionConversation,
    sessionConversationError,
    setSessionConversationError,
    sessionConversationLoading,
    closingSessionId,
    closeSessionConversation,
    openSessionConversation,
    closeSession
  }
}
