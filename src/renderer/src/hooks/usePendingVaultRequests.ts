import { useEffect, useState } from 'react'
import type { ChatSessionState } from '@shared/chat'

function hasPendingVaultRequest(state: ChatSessionState): boolean {
  return state.messages.some((message) =>
    message.parts?.some(
      (part) => part.kind === 'vault-request' && part.request.state === 'pending'
    )
  )
}

/**
 * 侧栏“等待填写”标记：全局监听 chat 事件，不依赖当前打开的会话。
 * 同一会话同时只有一张待填卡片，所以卡片状态一变化就可以直接移除标记。
 */
export function usePendingVaultRequests(): Set<string> {
  const [conversations, setConversations] = useState<Set<string>>(() => new Set())

  useEffect(() => {
    const api = window.raya?.chat
    if (!api) return
    return api.onEvent((event) => {
      if (event.type === 'state') {
        const pending = hasPendingVaultRequest(event.state)
        setConversations((current) => {
          if (pending === current.has(event.state.conversationId)) return current
          const next = new Set(current)
          if (pending) next.add(event.state.conversationId)
          else next.delete(event.state.conversationId)
          return next
        })
        return
      }
      if (event.type !== 'part' || event.part.kind !== 'vault-request') return
      const pending = event.part.request.state === 'pending'
      setConversations((current) => {
        if (pending === current.has(event.conversationId)) return current
        const next = new Set(current)
        if (pending) next.add(event.conversationId)
        else next.delete(event.conversationId)
        return next
      })
    })
  }, [])

  return conversations
}
