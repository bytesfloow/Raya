import { useEffect, useRef, useState, type JSX } from 'react'
import type { ChatMessage, SessionConversationView } from '@shared/chat'
import { applyChatEvent } from '../lib/chat-stream'
import { usePrefersReducedMotion } from '../lib/smooth-stream'
import { useStickToBottom } from '../hooks/useStickToBottom'
import { MessageRow } from './ChatPanel'
import { SessionDebugDialog } from './SessionDebugDialog'

interface SessionConversationModalProps {
  conversation: SessionConversationView
  debugMode: boolean
  onClose: () => void
}

/**
 * 成员会话的只读窗口。
 *
 * 和幕僚长窗口走同一条聊天事件流：思考段、工具调用、正文增量都实时显示，
 * 但这里没有输入框、不调用 chat.setActive，也不会把成员会话变成可发送的会话。
 */
export function SessionConversationModal({
  conversation,
  debugMode,
  onClose
}: SessionConversationModalProps): JSX.Element {
  const [debugOpen, setDebugOpen] = useState(false)
  const [view, setView] = useState<SessionConversationView>(conversation)
  const messagesRef = useRef<HTMLDivElement>(null)
  const reducedMotion = usePrefersReducedMotion()
  const { atBottom, scrollToBottom } = useStickToBottom(messagesRef)

  // 打开另一条会话（或父级重新拉取快照）时，换成新的初始状态。
  useEffect(() => setView(conversation), [conversation])

  useEffect(() => {
    const api = window.raya
    if (!api?.chat) return
    const conversationId = conversation.conversationId
    const unsubscribe = api.chat.onEvent((event) => {
      if (event.type === 'state') {
        if (event.state.conversationId !== conversationId) return
        setView((current) => ({
          ...event.state,
          // 会话本身的字段以打开时的快照为准，避免状态事件把它们覆盖成空。
          sessionId: current.sessionId,
          sessionTitle: current.sessionTitle,
          sessionStatus: current.sessionStatus,
          chiefName: current.chiefName,
          readOnlyReason: current.readOnlyReason ?? event.state.readOnlyReason
        }))
        return
      }
      if (event.conversationId !== conversationId) return
      setView((current) => applyChatEvent(current, event))
    })
    return unsubscribe
  }, [conversation.conversationId])

  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') onClose()
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [onClose])

  const messages = view.messages.filter(
    (message) => message.role !== 'system' || message.text.trim()
  )
  const live =
    view.phase === 'streaming' || view.phase === 'cancelling' || view.phase === 'starting'
  const subjectInitials = view.subjectName.slice(0, 2)
  const footText = live
    ? view.statusText || '成员正在执行…'
    : view.error ?? view.readOnlyReason ?? '只读会话，不能在这里发送消息。'

  /** 幕僚长发来的任务说明：在成员窗口里标成对面的人，不显示成「你」。 */
  const renderChiefMessage = (message: ChatMessage): JSX.Element => (
    <div className="msg you" key={message.id} data-role="user">
      <div className="av" aria-hidden="true">
        {view.chiefName.slice(0, 2).toUpperCase()}
      </div>
      <div className="body">
        <div className="who">
          <span className="who-name">{view.chiefName}</span>
        </div>
        <div className="bubble">{message.text}</div>
      </div>
    </div>
  )

  const renderMessage = (message: ChatMessage): JSX.Element => {
    if (message.role === 'system') {
      return (
        <div className="hint-line" key={message.id} data-role="system">
          {message.text}
        </div>
      )
    }
    if (message.role === 'user') return renderChiefMessage(message)
    return (
      <MessageRow
        key={message.id}
        message={message}
        conversationId={view.conversationId}
        subjectName={view.subjectName}
        subjectInitials={subjectInitials}
        reducedMotion={reducedMotion}
      />
    )
  }

  return (
    <>
      <div
        className="conversation-backdrop"
        data-session-conversation-backdrop
        onMouseDown={(event) => {
          if (event.target === event.currentTarget) onClose()
        }}
      >
        <section
          className="conversation-sheet"
          role="dialog"
          aria-modal="true"
          aria-label="成员会话"
          data-session-conversation-modal
          data-session-id={view.sessionId ?? ''}
          data-read-only="true"
          data-live={live ? 'true' : 'false'}
        >
          <header className="conversation-sheet-head">
            <div>
              <div className="kicker">成员会话 · 只读</div>
              <h2>{view.sessionTitle || '成员会话'}</h2>
              <div className="sub">
                {view.chiefName} → {view.subjectName}
              </div>
            </div>
            {debugMode && view.debugSnapshotAt ? (
              <button
                type="button"
                className="ghost-btn"
                data-session-debug-open
                title="查看最后一轮的系统提示词与工具定义"
                onClick={() => setDebugOpen(true)}
              >
                调试
              </button>
            ) : null}
            <button
              type="button"
              className="ghost-btn"
              data-session-conversation-close
              onClick={onClose}
            >
              关闭
            </button>
          </header>

          <div className="conversation-sheet-body">
            {messages.length > 0 ? (
              <div className="messages" data-modal-messages ref={messagesRef}>
                {messages.map(renderMessage)}
              </div>
            ) : (
              <div className="hint-line">这条会话还没有聊天记录。</div>
            )}
          </div>

          <footer className="conversation-sheet-foot">
            <span>{footText}</span>
            <span className="sheet-foot-actions">
              {atBottom ? null : (
                <button
                  type="button"
                  className="ghost-btn"
                  data-modal-scroll-bottom
                  onClick={() => scrollToBottom('smooth')}
                >
                  回到底部
                </button>
              )}
              <button type="button" className="ghost-btn" onClick={onClose}>
                返回
              </button>
            </span>
          </footer>
        </section>
      </div>
      {debugOpen ? (
        <SessionDebugDialog
          conversationId={conversation.conversationId}
          onClose={() => setDebugOpen(false)}
        />
      ) : null}
    </>
  )
}
