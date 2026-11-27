import { useCallback, useEffect, useRef, useState, type JSX, type KeyboardEvent } from 'react'
import {
  CHAT_PHASE_LABEL,
  EMPTY_CHAT_STATE,
  type ChatEvent,
  type ChatSessionState
} from '@shared/chat'
import type { RuntimeHealth } from '@shared/ipc'
import { RUNTIME_STATUS_TEXT } from '../lib/format'

interface ChatPanelProps {
  conversationId: string
  kind: 'main' | 'chief'
  subjectName: string
  subjectTitle: string
  subjectInitials: string
  organizationId: string | null
  organizationName: string | null
  pendingProposalCount: number
  health: RuntimeHealth
}

const MAIN_SUGGESTIONS = [
  '列出当前组织和 bot',
  '帮我创建一个新的 bot',
  '创建一个新组织，并指定 Chief'
]

const CHIEF_SUGGESTIONS = ['介绍一下你自己', '这个组织现在有哪些成员？', '本阶段你能做什么？']

function applyDelta(current: ChatSessionState, event: ChatEvent): ChatSessionState {
  if (event.type !== 'delta' || event.conversationId !== current.conversationId) return current
  const index = current.messages.findIndex((message) => message.id === event.messageId)
  if (index === -1) return current

  const messages = current.messages.slice()
  messages[index] = { ...messages[index], text: messages[index].text + event.delta }
  return { ...current, messages, updatedAt: new Date().toISOString() }
}

function humanizeIpcError(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error)
  return raw
    .replace(/^Error invoking remote method '[^']+':\s*/i, '')
    .replace(/^Error:\s*/i, '')
    .trim()
}

function statusTone(state: ChatSessionState, sending: boolean): string {
  if (state.phase === 'error' || state.phase === 'closed') return 'error'
  if (
    sending ||
    state.phase === 'starting' ||
    state.phase === 'streaming' ||
    state.phase === 'cancelling'
  ) {
    return 'connecting'
  }
  if (state.phase === 'cancelled') return 'starting'
  return 'ready'
}

export function ChatPanel({
  conversationId,
  kind,
  subjectName,
  subjectTitle,
  subjectInitials,
  organizationId,
  organizationName,
  pendingProposalCount,
  health
}: ChatPanelProps): JSX.Element {
  const [draft, setDraft] = useState('')
  const [session, setSession] = useState<ChatSessionState>({
    ...EMPTY_CHAT_STATE,
    conversationId,
    kind,
    subjectName,
    subjectTitle,
    organizationId
  })
  const [sending, setSending] = useState(false)
  const [commandError, setCommandError] = useState<string | null>(null)
  const scrollRef = useRef<HTMLDivElement>(null)
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const activeRef = useRef(true)
  const hasLiveStateRef = useRef(false)

  const isBusy = session.phase === 'streaming' || session.phase === 'cancelling'
  const isStarting = session.phase === 'starting'
  const canSend = draft.trim().length > 0 && !isBusy && !sending
  const lastMessage = session.messages[session.messages.length - 1]
  const lastMessageText = lastMessage?.text ?? ''
  const isMain = kind === 'main'
  const suggestions = isMain ? MAIN_SUGGESTIONS : CHIEF_SUGGESTIONS
  const roleLabel = isMain ? subjectName : 'Chief'

  useEffect(() => {
    activeRef.current = true
    const api = window.raya

    if (!api?.chat) {
      setSession({
        ...EMPTY_CHAT_STATE,
        conversationId,
        kind,
        subjectName,
        subjectTitle,
        phase: 'error',
        statusText: '未检测到 preload 桥接',
        error: '未检测到 preload 桥接，界面无法访问会话。'
      })
      return () => {
        activeRef.current = false
      }
    }

    const unsubscribe = api.chat.onEvent((event) => {
      if (!activeRef.current) return
      if (event.type === 'state') {
        if (event.state.conversationId !== conversationId) return
        hasLiveStateRef.current = true
        setSession(event.state)
        return
      }
      if (event.conversationId !== conversationId) return
      setSession((current) => applyDelta(current, event))
    })

    void api.chat
      .getState(conversationId)
      .then((next) => {
        if (!activeRef.current || hasLiveStateRef.current) return
        setSession(next)
      })
      .catch((error: unknown) => {
        if (!activeRef.current) return
        const message = `读取会话状态失败：${humanizeIpcError(error)}`
        setSession((current) => ({ ...current, phase: 'error', statusText: message, error: message }))
      })

    return () => {
      activeRef.current = false
      unsubscribe()
    }
  }, [conversationId, kind, organizationId, subjectName, subjectTitle])

  useEffect(() => {
    const scroller = scrollRef.current
    if (!scroller) return
    scroller.scrollTo({
      top: scroller.scrollHeight,
      behavior: isBusy ? 'auto' : 'smooth'
    })
  }, [session.messages.length, lastMessageText, session.phase, commandError, isBusy])

  const sendMessage = useCallback(async (): Promise<void> => {
    const text = draft.trim()
    if (!text || sending) return

    setSending(true)
    setCommandError(null)
    setDraft('')

    try {
      const next = await window.raya.chat.send(conversationId, text)
      if (!hasLiveStateRef.current) setSession(next)
    } catch (error) {
      setCommandError(humanizeIpcError(error))
    } finally {
      setSending(false)
      textareaRef.current?.focus()
    }
  }, [conversationId, draft, sending])

  const cancelGeneration = useCallback(async (): Promise<void> => {
    setCommandError(null)
    try {
      const next = await window.raya.chat.cancel(conversationId)
      if (!hasLiveStateRef.current) setSession(next)
    } catch (error) {
      setCommandError(humanizeIpcError(error))
    }
  }, [conversationId])

  const startNewConversation = useCallback(async (): Promise<void> => {
    setCommandError(null)
    try {
      const next = await window.raya.chat.newConversation(conversationId)
      if (!hasLiveStateRef.current) setSession(next)
      textareaRef.current?.focus()
    } catch (error) {
      setCommandError(humanizeIpcError(error))
    }
  }, [conversationId])

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>): void => {
    if (event.key !== 'Enter' || event.shiftKey) return
    if (event.nativeEvent.isComposing) return
    event.preventDefault()
    if (canSend) void sendMessage()
  }

  const applySuggestion = (suggestion: string): void => {
    setDraft(suggestion)
    textareaRef.current?.focus()
  }

  const phaseLabel = sending ? '发送中' : CHAT_PHASE_LABEL[session.phase]
  const tone = statusTone(session, sending)

  return (
    <main
      className={`workspace${isMain ? ' is-main-bot' : ''}`}
      data-chat-phase={session.phase}
      data-chat-sending={sending ? 'true' : 'false'}
      data-conversation-id={conversationId}
      data-agent-kind={kind}
      data-message-count={session.messages.length}
      data-pending-proposals={pendingProposalCount}
    >
      <header className="workspace-header">
        <div className="workspace-heading">
          <div className="breadcrumb">
            <span>Raya</span>
            <span className="breadcrumb-separator">/</span>
            <span>{isMain ? '系统管理' : (organizationName ?? '组织')}</span>
            <span className="breadcrumb-separator">/</span>
            <span className="breadcrumb-current">{subjectName}</span>
          </div>
          <div className="chief-heading">
            <div className="chief-orb" aria-hidden="true">
              {subjectInitials}
            </div>
            <div>
              <h1>{isMain ? 'Main bot 控制台' : `${subjectName} 指挥台`}</h1>
              <p>
                {isMain
                  ? '系统管理 · 组织与 bot'
                  : `${subjectTitle} · ${organizationName ?? '组织'}唯一对话入口`}
              </p>
            </div>
          </div>
        </div>

        <div className="header-status">
          <button
            className="phase-pill session-button"
            type="button"
            onClick={() => void startNewConversation()}
            disabled={sending}
            title={`关闭当前会话并创建一个新的 ${subjectName} 会话`}
          >
            新对话
          </button>
          <div className={`runtime-pill session-pill status-${tone}`} title={session.statusText}>
            <span className="runtime-pulse" aria-hidden="true" />
            <span className="runtime-pill-label">
              {isMain ? 'Main bot' : 'Chief'} {phaseLabel}
            </span>
            {session.model ? <span className="runtime-pill-meta">{session.model}</span> : null}
          </div>
          <div className={`runtime-pill status-${health.status}`} title={health.detail}>
            <span className="runtime-pulse" aria-hidden="true" />
            <span className="runtime-pill-label">{RUNTIME_STATUS_TEXT[health.status]}</span>
            {health.status === 'ready' && health.pid !== null ? (
              <span className="runtime-pill-meta">
                PID {health.pid} · {health.latencyMs ?? '—'} ms
              </span>
            ) : null}
          </div>
        </div>
      </header>

      <div className="conversation" ref={scrollRef}>
        <div className="conversation-inner">
          <div className="date-divider">
            <span className="date-line" aria-hidden="true" />
            <span>今天 · {isMain ? 'Main bot 系统会话' : `${organizationName ?? ''} Chief 会话`}</span>
            <span className="date-line" aria-hidden="true" />
          </div>

          <div className="system-notice">
            <span className="system-notice-icon" aria-hidden="true">
              i
            </span>
            <span>
              {isMain
                ? 'Main bot 负责管理 Raya 的组织与 bot。创建、修改、删除都会先弹出确认面板，确认后才写入本地 SQLite；它不代替组织 Chief 执行日常任务。'
                : `你正在与「${organizationName ?? '当前组织'}」的 Chief 对话。本阶段尚未开放任务派发、汇报与归档。`}
            </span>
          </div>

          {pendingProposalCount > 0 ? (
            <div className="system-notice is-pending" data-role="system" data-status="pending">
              <span className="system-notice-icon" aria-hidden="true">
                !
              </span>
              <span>
                有 {pendingProposalCount} 项变更等待确认，请在确认面板中选择「确认生效」或「拒绝」。
              </span>
            </div>
          ) : null}

          {isStarting ? (
            <div className="system-notice">
              <span className="system-notice-icon" aria-hidden="true">
                i
              </span>
              <span>正在建立 {subjectName} 会话…</span>
            </div>
          ) : null}

          {session.messages.map((message) => {
            if (message.role === 'system') {
              return (
                <div
                  className={`system-notice${message.status === 'error' ? ' is-error' : ''}`}
                  key={message.id}
                  data-role="system"
                  data-status={message.status}
                >
                  <span className="system-notice-icon" aria-hidden="true">
                    {message.status === 'error' ? '!' : 'i'}
                  </span>
                  <span>{message.text}</span>
                </div>
              )
            }

            const isAssistant = message.role === 'assistant'
            return (
              <div
                className={`chat-message${isAssistant ? ' is-chief' : ' is-user'}`}
                key={message.id}
                data-message-id={message.id}
                data-role={message.role}
                data-status={message.status}
              >
                <div
                  className={`chat-avatar${isAssistant ? ' chief-avatar' : ' user-avatar'}`}
                  aria-hidden="true"
                >
                  {isAssistant ? subjectInitials : '你'}
                </div>
                <div className="message-content">
                  <div className="message-meta">
                    <span className="message-author">{isAssistant ? roleLabel : '你'}</span>
                    {isAssistant ? <span className="author-tag">{subjectTitle}</span> : null}
                    <span className="message-time">
                      {message.status === 'streaming' ? '生成中' : ''}
                    </span>
                  </div>
                  <div className="message-bubble">
                    {message.text ? (
                      <p>{message.text}</p>
                    ) : message.status === 'streaming' ? (
                      <p className="message-placeholder">正在生成…</p>
                    ) : null}
                    {message.status === 'cancelled' ? (
                      <span className="message-flag">已取消</span>
                    ) : null}
                    {message.status === 'error' ? (
                      <span className="message-flag is-error">生成失败</span>
                    ) : null}
                    {message.status === 'streaming' && message.text ? (
                      <span className="streaming-caret" aria-hidden="true" />
                    ) : null}
                  </div>
                </div>
              </div>
            )
          })}

          {commandError ? (
            <div className="system-notice is-error" data-role="system" data-status="error">
              <span className="system-notice-icon" aria-hidden="true">
                !
              </span>
              <span>{commandError}</span>
            </div>
          ) : null}

          <div className="conversation-tail" aria-hidden="true" />
        </div>
      </div>

      <div className="composer-area">
        <div className="composer-inner">
          <div className="suggestion-row" aria-label="建议提问">
            <span className="suggestion-label">试试问</span>
            {suggestions.map((suggestion) => (
              <button
                className="suggestion-chip"
                key={suggestion}
                onClick={() => applySuggestion(suggestion)}
                type="button"
              >
                {suggestion}
              </button>
            ))}
          </div>

          <div className="composer">
            <textarea
              className="composer-input"
              ref={textareaRef}
              rows={2}
              value={draft}
              onChange={(event) => setDraft(event.target.value)}
              onKeyDown={handleKeyDown}
              placeholder={
                isBusy
                  ? `${subjectName} 正在回复…可以先把下一句写在输入框里`
                  : isMain
                    ? '告诉 Main bot 你想创建或调整哪个组织 / bot…'
                    : `给 ${subjectName} 发消息，聊聊你想推进的目标…`
              }
              aria-label={`给 ${subjectName} 的消息`}
            />
            <div className="composer-toolbar">
              <div className="composer-hint">
                <kbd>Enter</kbd> 发送
                <span className="hint-separator">·</span>
                <kbd>Shift</kbd> + <kbd>Enter</kbd> 换行
              </div>
              {isBusy ? (
                <button
                  className="send-button cancel-button"
                  type="button"
                  onClick={() => void cancelGeneration()}
                  disabled={session.phase === 'cancelling'}
                >
                  {session.phase === 'cancelling' ? '取消中…' : '停止生成'}
                </button>
              ) : (
                <button
                  className="send-button"
                  type="button"
                  onClick={() => void sendMessage()}
                  disabled={!canSend}
                >
                  {sending ? '发送中…' : '发送'}
                  <svg viewBox="0 0 20 20" aria-hidden="true">
                    <path d="M3.6 10h11.2M10.4 4.8 15.6 10l-5.2 5.2" />
                  </svg>
                </button>
              )}
            </div>
          </div>

          <div className="composer-footnote">
            <span className="footnote-dot" aria-hidden="true" />
            {isMain
              ? '真实 PI 会话 · 组织管理工具由 Raya runtime 注册 · 写操作需确认'
              : '真实 PI 会话 · 模型与认证沿用本机 PI 配置'}
          </div>
        </div>
      </div>
    </main>
  )
}
