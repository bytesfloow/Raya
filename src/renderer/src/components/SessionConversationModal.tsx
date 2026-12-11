import { useEffect, useState, type JSX } from 'react'
import type { ChatMessage, SessionConversationView } from '@shared/chat'
import { MarkdownBody } from '../lib/markdown'
import { SessionDebugDialog } from './SessionDebugDialog'

interface SessionConversationModalProps {
  conversation: SessionConversationView
  debugMode: boolean
  onClose: () => void
}

/** Chief 系统消息点开后的只读会话：没有输入框，不能在这里发消息。 */
export function SessionConversationModal({
  conversation,
  debugMode,
  onClose
}: SessionConversationModalProps): JSX.Element {
  const [debugOpen, setDebugOpen] = useState(false)

  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') onClose()
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [onClose])

  const messages = conversation.messages.filter(
    (message) => message.role !== 'system' || message.text.trim()
  )

  const renderMessage = (message: ChatMessage): JSX.Element => {
    if (message.role === 'system') {
      return (
        <div className="hint-line" key={message.id} data-role="system">
          {message.text}
        </div>
      )
    }
    const isAssistant = message.role === 'assistant'
    return (
      <div
        className={`msg${isAssistant ? '' : ' you'}`}
        key={message.id}
        data-role={message.role}
      >
        <div className="av" aria-hidden="true">
          {isAssistant
            ? conversation.subjectName.slice(0, 2)
            : conversation.chiefName.slice(0, 2).toUpperCase()}
        </div>
        <div className="body">
          <div className="who">
            {isAssistant ? conversation.subjectName : conversation.chiefName}
          </div>
          <div className="bubble">
            {message.text ? (
              isAssistant ? (
                <MarkdownBody text={message.text} />
              ) : (
                message.text
              )
            ) : message.status === 'streaming' ? (
              '正在生成…'
            ) : (
              ''
            )}
          </div>
          {message.status === 'cancelled' ? <span className="message-flag">已取消</span> : null}
          {message.status === 'error' ? (
            <span className="message-flag is-error">生成失败</span>
          ) : null}
        </div>
      </div>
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
          data-session-id={conversation.sessionId ?? ''}
          data-read-only="true"
        >
          <header className="conversation-sheet-head">
            <div>
              <div className="kicker">成员会话 · 只读</div>
              <h2>{conversation.sessionTitle || '成员会话'}</h2>
              <div className="sub">
                {conversation.chiefName} → {conversation.subjectName}
              </div>
            </div>
            {debugMode && conversation.debugSnapshotAt ? (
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
              <div className="messages" data-modal-messages>
                {messages.map(renderMessage)}
              </div>
            ) : (
              <div className="hint-line">这条会话还没有聊天记录。</div>
            )}
          </div>

          <footer className="conversation-sheet-foot">
            <span>只读会话，不能在这里发送消息。</span>
            <button type="button" className="ghost-btn" onClick={onClose}>
              返回
            </button>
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
