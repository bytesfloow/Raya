import { useEffect, useState, type JSX } from 'react'
import type { ChatMessage, TaskConversationView } from '@shared/chat'
import { MarkdownBody } from '../lib/markdown'
import { SessionDebugDialog } from './SessionDebugDialog'

interface TaskConversationModalProps {
  conversation: TaskConversationView
  debugMode: boolean
  onClose: () => void
}

/** Chief 系统消息点开后的只读会话：没有输入框，不能在这里发消息。 */
export function TaskConversationModal({
  conversation,
  debugMode,
  onClose
}: TaskConversationModalProps): JSX.Element {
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
            : conversation.dispatcherName.slice(0, 2).toUpperCase()}
        </div>
        <div className="body">
          <div className="who">{isAssistant ? conversation.subjectName : conversation.dispatcherName}</div>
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
        data-task-conversation-backdrop
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose()
      }}
    >
      <section
        className="conversation-sheet"
        role="dialog"
        aria-modal="true"
        aria-label="任务会话"
        data-task-conversation-modal
        data-task-id={conversation.taskId ?? ''}
        data-read-only="true"
      >
        <header className="conversation-sheet-head">
          <div>
            <div className="kicker">任务会话 · 只读</div>
            <h2>{conversation.taskTitle || '任务会话'}</h2>
            <div className="sub">
              {conversation.dispatcherName} → {conversation.subjectName}
            </div>
          </div>
          {debugMode && conversation.debugSnapshotAt ? (
            <button
              type="button"
              className="ghost-btn"
              data-task-debug-open
              title="查看最后一轮的系统提示词与工具定义"
              onClick={() => setDebugOpen(true)}
            >
              调试
            </button>
          ) : null}
          <button
            type="button"
            className="ghost-btn"
            data-task-conversation-close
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
            <div className="hint-line">这个任务还没有聊天记录。</div>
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
