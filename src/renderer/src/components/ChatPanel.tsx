import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type JSX,
  type KeyboardEvent
} from 'react'
import {
  EMPTY_CHAT_STATE,
  applyMessageChunk,
  applyMessagePart,
  applyMessageTool,
  legacyTaskNoticeTaskId,
  parseSystemNotice,
  parseTaskNotice,
  type ChatEvent,
  type ChatMessage,
  type ChatMessagePart,
  type ChatSessionState,
  type ChatTextPart,
  type ChatToolCall
} from '@shared/chat'
import type { TaskEventView, TaskView } from '@shared/organization'
import { useStickToBottom } from '../hooks/useStickToBottom'
import { formatDayLabel } from '../lib/format'
import { copyTextToClipboard, MarkdownBody } from '../lib/markdown'
import { usePrefersReducedMotion, useSmoothText } from '../lib/smooth-stream'
import { VaultRequestCard } from './VaultRequestCard'
import { ProviderKeyCard } from './ProviderKeyCard'
import { StreamingMarkdown } from '../lib/streaming-markdown'
import { sortTimeline } from '../lib/timeline-order'
import { ConfirmClearContext } from './ConfirmClearContext'
import { SessionDebugDialog } from './SessionDebugDialog'

interface ChatPanelProps {
  conversationId: string
  kind: 'main' | 'chief'
  subjectName: string
  subjectTitle: string
  subjectInitials: string
  organizationId: string | null
  organizationName: string | null
  chiefBotId: string | null
  tasks: TaskView[]
  taskEvents: TaskEventView[]
  onOpenTaskConversation: (taskId: string) => void
  /** 通用设置里的调试模式；只在有最后一轮快照时显示入口。 */
  debugMode: boolean
  /** 从空状态入口进入系统管家时预填的一句话。 */
  prefillDraft?: string | null
  /** 预填只消费一次：写进输入框后立刻清掉，避免重挂载时把已删除的文字塞回来。 */
  onPrefillConsumed?: () => void
}

/** 发送后这么短的窗口内，同位置的点击按发送处理，不当作「停止」。 */
const STOP_GRACE_MS = 500

const CHIEF_STARTERS = [
  '请 Chief 安排「多级派发与级联汇报验证」',
  '介绍一下这个团队里有谁'
]

const MAIN_STARTERS = ['列出当前团队和 bot', '列出本机支持的模型提供商']

type TimelineItem =
  | { key: string; at: string; kind: 'day'; label: string }
  | { key: string; at: string; kind: 'message'; message: ChatMessage }
  | {
      key: string
      at: string
      kind: 'task'
      taskId: string
      eventId: string | null
      label: string
      clickable: boolean
    }
  | { key: string; at: string; kind: 'notice'; text: string }
  | { key: string; at: string; kind: 'hint'; text: string }

function applyDelta(current: ChatSessionState, event: ChatEvent): ChatSessionState {
  if (event.type === 'state' || event.conversationId !== current.conversationId) return current
  const index = current.messages.findIndex((message) => message.id === event.messageId)
  if (index === -1) return current
  const messages = current.messages.slice()
  const message = messages[index]
  let next = message
  if (event.type === 'delta') {
    next = applyMessageChunk(message, event.partId, 'text', event.delta)
  } else if (event.type === 'reasoning') {
    next = applyMessageChunk(message, event.partId, 'reasoning', event.delta)
  } else if (event.type === 'tool') {
    next = applyMessageTool(message, event.partId, event.tool)
  } else {
    next = applyMessagePart(message, event.part)
  }
  if (next === message) return current
  messages[index] = next
  return { ...current, messages, updatedAt: new Date().toISOString() }
}

function sameToolCall(a: ChatToolCall, b: ChatToolCall): boolean {
  return (
    a === b ||
    (a.id === b.id &&
      a.name === b.name &&
      a.label === b.label &&
      a.status === b.status &&
      a.summary === b.summary &&
      a.output === b.output &&
      a.durationMs === b.durationMs &&
      a.startedAt === b.startedAt)
  )
}

/** 同一个工具的新快照如果没有内容变化，就复用旧对象，保住消息行 memo。 */
function reconcileTools(
  prev: ChatToolCall[] | undefined,
  next: ChatToolCall[] | undefined
): ChatToolCall[] | undefined {
  if (!prev || !next) return next ?? prev
  if (prev.length !== next.length) return next
  let identical = true
  const merged = next.map((tool, index) => {
    if (identical && sameToolCall(prev[index], tool)) return prev[index]
    identical = false
    return tool
  })
  return identical ? prev : merged
}

function samePart(a: ChatMessagePart, b: ChatMessagePart): boolean {
  if (a === b) return true
  if (a.id !== b.id || a.kind !== b.kind || a.status !== b.status) return false
  if (a.kind === 'tool' || b.kind === 'tool') {
    return a.kind === 'tool' && b.kind === 'tool' && sameToolCall(a.tool, b.tool)
  }
  if (a.kind === 'vault-request' || b.kind === 'vault-request') {
    return (
      a.kind === 'vault-request' &&
      b.kind === 'vault-request' &&
      a.request.state === b.request.state &&
      a.request.error === b.request.error
    )
  }
  if (a.kind === 'provider-key-request' || b.kind === 'provider-key-request') {
    return (
      a.kind === 'provider-key-request' &&
      b.kind === 'provider-key-request' &&
      a.request.state === b.request.state &&
      a.request.error === b.request.error
    )
  }
  return a.text === b.text
}

/** parts 里的未变化段复用旧对象；只有正在生长的段会触发对应组件重渲染。 */
function reconcileParts(
  prev: ChatMessagePart[] | undefined,
  next: ChatMessagePart[] | undefined
): ChatMessagePart[] | undefined {
  if (!prev || !next) return next ?? prev
  if (prev.length !== next.length) return next
  let identical = true
  const merged = next.map((part, index) => {
    if (identical && samePart(prev[index], part)) return prev[index]
    identical = false
    return part
  })
  return identical ? prev : merged
}

/**
 * state 快照会经过两次结构化克隆抵达界面，所有消息对象都是新的。
 * 内容没变的消息复用旧对象，历史消息的 memo 才能真的生效。
 */
function reconcileMessage(prev: ChatMessage, next: ChatMessage): ChatMessage {
  if (prev === next || prev.id !== next.id) return next
  const tools = reconcileTools(prev.tools, next.tools)
  const parts = reconcileParts(prev.parts, next.parts)
  const sameExtras =
    (prev.reasoning ?? '') === (next.reasoning ?? '') &&
    tools === prev.tools &&
    parts === prev.parts
  if (
    prev.text === next.text &&
    prev.status === next.status &&
    prev.createdAt === next.createdAt &&
    sameExtras
  ) {
    return prev
  }
  if (tools === next.tools && parts === next.parts) return next
  return { ...next, tools, parts }
}

function reconcileMessages(
  current: ChatSessionState,
  next: ChatSessionState
): ChatMessage[] {
  if (current.conversationId !== next.conversationId) return next.messages
  const byId = new Map(current.messages.map((message) => [message.id, message]))
  let identical = current.messages.length === next.messages.length
  const messages = next.messages.map((message, index) => {
    const prev = byId.get(message.id)
    const reconciled = prev ? reconcileMessage(prev, message) : message
    if (reconciled !== current.messages[index]) identical = false
    return reconciled
  })
  return identical ? current.messages : messages
}

function humanizeIpcError(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error)
  return raw
    .replace(/^Error invoking remote method '[^']+':\s*/i, '')
    .replace(/^Error:\s*/i, '')
    .trim()
}

function autoResize(el: HTMLTextAreaElement | null): void {
  if (!el) return
  el.style.height = 'auto'
  el.style.height = `${Math.min(el.scrollHeight, 120)}px`
}

/**
 * 折叠状态的一行预览：去掉 Markdown 标记，压成单行，只保留最新一段。
 * 思考过程持续变长时，这一行会一直展示最新的内容。
 */
function inlineThinkingPreview(text: string): string {
  if (!text) return ''
  const tail = text.length > 800 ? text.slice(-800) : text
  const cleaned = tail
    .replace(/```[\s\S]*?```/g, ' 代码块 ')
    .replace(/`([^`\n]*)`/g, '$1')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/\*\*([^*\n]+)\*\*/g, '$1')
    .replace(/^\s*([-*+]|\d+[.)])\s+/gm, '')
    .replace(/\s+/g, ' ')
    .trim()
  return cleaned.length > 420 ? `…${cleaned.slice(-420)}` : cleaned
}

function formatElapsed(totalSeconds: number): string {
  const seconds = Math.max(0, Math.floor(totalSeconds))
  if (seconds < 60) return `${seconds} 秒`
  const minutes = Math.floor(seconds / 60)
  const rest = seconds % 60
  return rest > 0 ? `${minutes} 分 ${rest} 秒` : `${minutes} 分`
}

/**
 * 思考块：助手气泡内、正文上方。
 *
 * - 默认折叠：只显示一行「正在思考 + 最新内容」，展开才渲染完整 Markdown。
 * - 折叠行跟随内容向右滚动，始终露出最新的一段，类似 ZCode 的思考状态行。
 * - 用户点击展开 / 收起；展开后内部滚动跟随，用户上滚则暂停跟随。
 */
function ThinkingBlock({
  text,
  streaming,
  smooth
}: {
  text: string
  streaming: boolean
  smooth: boolean
}): JSX.Element {
  const [open, setOpen] = useState(false)
  const displayText = useSmoothText(text, streaming && smooth, smooth)
  const bodyRef = useRef<HTMLDivElement>(null)
  const inlineRef = useRef<HTMLSpanElement>(null)
  const followRef = useRef(true)

  // 展开时重新贴底，并监听内部滚动：用户上滚后暂停自动跟随。
  useEffect(() => {
    if (!open) return
    followRef.current = true
    const el = bodyRef.current
    if (!el) return
    const onScroll = (): void => {
      followRef.current = el.scrollHeight - el.scrollTop - el.clientHeight <= 12
    }
    el.addEventListener('scroll', onScroll, { passive: true })
    return () => el.removeEventListener('scroll', onScroll)
  }, [open])

  // 折叠状态：单行预览贴住最新内容。每次文本增量都把滚动位置推到最右。
  useEffect(() => {
    if (open) return
    const el = inlineRef.current
    if (!el) return
    el.scrollLeft = el.scrollWidth
  }, [open, displayText])

  // 展开且仍在流式生成：内部滚动条跟到底部。
  useEffect(() => {
    if (!streaming || !open) return
    const el = bodyRef.current
    if (!el || !followRef.current) return
    el.scrollTop = el.scrollHeight
  }, [open, streaming, text.length])

  const shown = streaming ? displayText : text
  const preview = inlineThinkingPreview(displayText)

  return (
    <div
      className="thinking"
      data-thinking
      data-thinking-streaming={streaming ? 'true' : 'false'}
      data-thinking-length={text.length}
      data-open={open ? 'true' : 'false'}
    >
      <button
        type="button"
        className="thinking-toggle"
        aria-expanded={open}
        aria-label={
          streaming
            ? open
              ? '正在思考，点击收起思考过程'
              : '正在思考，点击展开思考过程'
            : open
              ? '思考过程，点击收起'
              : '思考过程，点击展开'
        }
        onClick={() => setOpen(!open)}
      >
        <span className="thinking-icon" aria-hidden="true" />
        <span className={`thinking-title${streaming ? ' is-shimmer' : ''}`}>
          {streaming ? '正在思考' : '思考过程'}
        </span>
        {!open ? (
          <span className="thinking-inline" ref={inlineRef} aria-hidden="true" data-thinking-inline>
            <span className="thinking-inline-text">
              {preview || (streaming ? '正在思考…' : '')}
            </span>
          </span>
        ) : null}
        <span className="thinking-chevron" aria-hidden="true" />
      </button>
      {open ? (
        <div className="thinking-body">
          <div className="thinking-body-inner" ref={bodyRef}>
            <StreamingMarkdown text={shown} streaming={streaming} caret={false} />
          </div>
        </div>
      ) : null}
    </div>
  )
}

const TOOL_STATUS_TEXT: Record<ChatToolCall['status'], string> = {
  running: '执行中',
  ok: '已完成',
  error: '失败'
}

/** 工具行：按发生顺序排列，点击 summary 展开输出（输出已在 runtime 限长）。 */
const ToolRow = memo(function ToolRow({ tool }: { tool: ChatToolCall }): JSX.Element {
  const label = tool.label || tool.name
  const statusText = TOOL_STATUS_TEXT[tool.status]
  const durationText =
    tool.durationMs === undefined ? '' : `${Math.max(1, Math.round(tool.durationMs / 100)) / 10}s`
  const output = tool.output ?? ''
  return (
    <details
      className={`tool-row is-${tool.status}`}
      data-tool-id={tool.id}
      data-tool-name={tool.name}
      data-tool-status={tool.status}
    >
      <summary
        aria-label={`${label}，${statusText}${tool.summary ? `，${tool.summary}` : ''}${durationText ? `，耗时 ${durationText}` : ''}`}
      >
        <span className="tool-mark" aria-hidden="true">
          {tool.status === 'running' ? (
            <span className="tool-spin" />
          ) : tool.status === 'ok' ? (
            '✓'
          ) : (
            '×'
          )}
        </span>
        <span className={`tool-label${tool.status === 'running' ? ' is-shimmer' : ''}`}>
          {label}
        </span>
        {tool.summary ? <span className="tool-args">{tool.summary}</span> : null}
        <span className="tool-meta">
          {tool.status === 'running' ? statusText : durationText ? `${statusText} · ${durationText}` : statusText}
        </span>
      </summary>
      {output ? <pre className="tool-output">{output}</pre> : <div className="tool-output is-empty">还没有输出</div>}
    </details>
  )
})

/** 首个 token 还没到时的呼吸点，替代干巴巴的「正在生成…」。 */
function elapsedSeconds(startedAt: string): number {
  const started = new Date(startedAt).getTime()
  if (!Number.isFinite(started)) return 0
  return Math.max(0, Math.floor((Date.now() - started) / 1000))
}

/** 生成中的「工作中 N 秒」状态行，类似 ZCode 的计时提示。 */
function WorkingLine({ startedAt }: { startedAt: string }): JSX.Element {
  const [seconds, setSeconds] = useState(() => elapsedSeconds(startedAt))

  useEffect(() => {
    const started = new Date(startedAt).getTime()
    if (!Number.isFinite(started)) return
    const update = (): void => {
      setSeconds(Math.max(0, Math.floor((Date.now() - started) / 1000)))
    }
    update()
    const timer = setInterval(update, 1000)
    return () => clearInterval(timer)
  }, [startedAt])

  return (
    <div className="working-line" data-working-line>
      <span className="working-spin" aria-hidden="true" />
      <span>工作中</span>
      <span className="working-elapsed">{formatElapsed(seconds)}</span>
    </div>
  )
}

/** 回复正文右上角的复制按钮；悬停消息时出现。 */
function CopyButton({ text }: { text: string }): JSX.Element {
  const [copied, setCopied] = useState(false)
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  useEffect(
    () => () => {
      if (timerRef.current) clearTimeout(timerRef.current)
    },
    []
  )

  const handleCopy = (): void => {
    void copyTextToClipboard(text).then((ok) => {
      if (!ok) return
      setCopied(true)
      if (timerRef.current) clearTimeout(timerRef.current)
      timerRef.current = setTimeout(() => setCopied(false), 1400)
    })
  }

  return (
    <button
      type="button"
      className="msg-action"
      data-msg-copy
      title={copied ? '已复制' : '复制回复'}
      aria-label={copied ? '已复制' : '复制回复'}
      onClick={handleCopy}
    >
      {copied ? '已复制' : '复制'}
    </button>
  )
}

/** 旧消息没有 parts 时按旧顺序回退：思考 → 工具 → 正文。 */
function legacyParts(message: ChatMessage): ChatMessagePart[] {
  const parts: ChatMessagePart[] = []
  if (message.reasoning) {
    parts.push({
      id: `legacy-reasoning:${message.id}`,
      kind: 'reasoning',
      status: 'complete',
      text: message.reasoning
    })
  }
  for (const tool of message.tools ?? []) {
    parts.push({
      id: `legacy-tool:${message.id}:${tool.id}`,
      kind: 'tool',
      status: 'complete',
      tool: { ...tool }
    })
  }
  if (message.text) {
    parts.push({
      id: `legacy-text:${message.id}`,
      kind: 'text',
      status: 'complete',
      text: message.text
    })
  }
  return parts
}

function messageHasVisibleContent(message: ChatMessage): boolean {
  if (message.parts) {
    return message.parts.some(
      (part) =>
        part.kind === 'tool' ||
        part.kind === 'vault-request' ||
        part.kind === 'provider-key-request' ||
        part.text.trim().length > 0
    )
  }
  return Boolean(
    message.text.trim() ||
      message.reasoning ||
      (message.tools && message.tools.length > 0)
  )
}

const TextPart = memo(
  function TextPart({
    part,
    reducedMotion
  }: {
    part: ChatTextPart
    reducedMotion: boolean
  }): JSX.Element | null {
    const streaming = part.status === 'streaming'
    const displayText = useSmoothText(part.text, streaming, !reducedMotion)
    if (!part.text) return null
    return streaming ? (
      <StreamingMarkdown text={displayText} streaming />
    ) : (
      <MarkdownBody text={part.text} />
    )
  },
  (prev, next) => prev.part === next.part && prev.reducedMotion === next.reducedMotion
)

/** 按 part 类型分派：思考行 / 工具行 / 密钥卡片 / 正文段。 */
const PartBlock = memo(
  function PartBlock({
    part,
    reducedMotion,
    conversationId
  }: {
    part: ChatMessagePart
    reducedMotion: boolean
    conversationId: string
  }): JSX.Element | null {
    if (part.kind === 'reasoning') {
      return (
        <div
          className="msg-part part-reasoning"
          data-part-id={part.id}
          data-part-kind="reasoning"
        >
          <ThinkingBlock
            text={part.text}
            streaming={part.status === 'streaming'}
            smooth={!reducedMotion}
          />
        </div>
      )
    }
    if (part.kind === 'tool') {
      return (
        <div className="msg-part part-tool" data-part-id={part.id} data-part-kind="tool">
          <ToolRow tool={part.tool} />
        </div>
      )
    }
    if (part.kind === 'vault-request') {
      return (
        <div
          className="msg-part part-vault-request"
          data-part-id={part.id}
          data-part-kind="vault-request"
        >
          <VaultRequestCard part={part} conversationId={conversationId} />
        </div>
      )
    }
    if (part.kind === 'provider-key-request') {
      return (
        <div
          className="msg-part part-provider-key-request"
          data-part-id={part.id}
          data-part-kind="provider-key-request"
        >
          <ProviderKeyCard part={part} conversationId={conversationId} />
        </div>
      )
    }
    return (
      <div className="msg-part part-text" data-part-id={part.id} data-part-kind="text">
        <TextPart part={part} reducedMotion={reducedMotion} />
      </div>
    )
  },
  (prev, next) =>
    prev.part === next.part &&
    prev.reducedMotion === next.reducedMotion &&
    prev.conversationId === next.conversationId
)

interface MessageRowProps {
  message: ChatMessage
  conversationId: string
  subjectName: string
  subjectInitials: string
  reducedMotion: boolean
}

/**
 * 一条可见消息。历史消息对象在 state 快照里被复用，memo 让它们完全跳过重渲染；
 * 只有正在流式的那一条会随增量更新。
 */
const MessageRow = memo(
  function MessageRow({
    message,
    conversationId,
    subjectName,
    subjectInitials,
    reducedMotion
  }: MessageRowProps): JSX.Element | null {
    const isAssistant = message.role === 'assistant'
    const streaming = message.status === 'streaming'
    const parts = isAssistant ? (message.parts ?? legacyParts(message)) : []
    const reasoningLength = parts.reduce(
      (sum, part) => (part.kind === 'reasoning' ? sum + part.text.length : sum),
      0
    )
    const toolCount = parts.filter((part) => part.kind === 'tool').length

    // 首个 token 之前就取消，且什么都没有生成：不渲染空气泡（消息本身仍留在会话状态里）。
    if (
      isAssistant &&
      message.status === 'cancelled' &&
      !message.text.trim() &&
      !messageHasVisibleContent(message)
    ) {
      return null
    }

    // 冷启动载入历史时不要整屏一起淡入；只给刚产生的消息加入场动画。
    const fresh = Date.now() - new Date(message.createdAt).getTime() < 2500
    return (
      <div
        className={`msg${isAssistant ? '' : ' you'}${streaming ? ' is-streaming' : ''}${
          fresh ? ' is-entering' : ''
        }`}
        data-message-id={message.id}
        data-role={message.role}
        data-status={message.status}
        data-reasoning-length={reasoningLength}
        data-tool-count={toolCount}
      >
        <div className={`av${streaming ? ' is-live' : ''}`} aria-hidden="true">
          {isAssistant ? subjectInitials : '你'}
        </div>
        <div className="body">
          <div className="who">
            <span className="who-name">{isAssistant ? subjectName : '你'}</span>
            {isAssistant && message.text ? <CopyButton text={message.text} /> : null}
          </div>
          <div className="bubble">
            {isAssistant ? (
              <>
                {/* 工作中状态行始终固定在整条回复的最上方。 */}
                {streaming ? <WorkingLine startedAt={message.createdAt} /> : null}
                {parts.length > 0 ? (
                  <div className="message-parts">
                    {parts.map((part) => (
                      <PartBlock
                        key={part.id}
                        part={part}
                        reducedMotion={reducedMotion}
                        conversationId={conversationId}
                      />
                    ))}
                  </div>
                ) : null}
              </>
            ) : (
              message.text
            )}
          </div>
          {message.status === 'cancelled' ? <span className="message-flag">已取消</span> : null}
          {message.status === 'error' ? (
            <span className="message-flag is-error">生成失败</span>
          ) : null}
        </div>
      </div>
    )
  },
  (prev, next) =>
    prev.message === next.message &&
    prev.conversationId === next.conversationId &&
    prev.subjectName === next.subjectName &&
    prev.subjectInitials === next.subjectInitials &&
    prev.reducedMotion === next.reducedMotion
)

export function ChatPanel({
  conversationId,
  kind,
  subjectName,
  subjectTitle,
  subjectInitials,
  organizationId,
  organizationName,
  chiefBotId,
  tasks,
  taskEvents,
  onOpenTaskConversation,
  debugMode,
  prefillDraft = null,
  onPrefillConsumed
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
  // 会话状态还没到达（首次进入或切换会话）时只渲染占位，不展示空态。
  const [loaded, setLoaded] = useState(false)
  const [debugOpen, setDebugOpen] = useState(false)
  const [clearConfirm, setClearConfirm] = useState(false)
  const [clearing, setClearing] = useState(false)
  const [clearError, setClearError] = useState<string | null>(null)
  const scrollRef = useRef<HTMLDivElement>(null)
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const activeRef = useRef(true)
  const hasLiveStateRef = useRef(false)
  const lastSendAtRef = useRef(0)
  const reducedMotion = usePrefersReducedMotion()
  const { atBottom, scrollToBottom } = useStickToBottom(scrollRef)

  const isBusy = session.phase === 'streaming' || session.phase === 'cancelling'
  const isMain = kind === 'main'
  const isChief = kind === 'chief'
  const isReadOnly = Boolean(session.readOnlyReason)
  const canSend = draft.trim().length > 0 && !isBusy && !sending && !isReadOnly
  const lastMessage = session.messages[session.messages.length - 1]

  useEffect(() => {
    activeRef.current = true
    hasLiveStateRef.current = false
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
        setLoaded(true)
        setSession((current) => ({
          ...event.state,
          messages: reconcileMessages(current, event.state)
        }))
        return
      }
      if (event.conversationId !== conversationId) return
      setSession((current) => applyDelta(current, event))
    })

    // 界面真的打开了这条会话 = 用户的显式导航：只有这里写「上次活动会话」。
    // 侧栏预览 / 后台预热一律不调 setActive，否则多会话时会被最后返回的预览抢走。
    void api.chat.setActive(conversationId).catch(() => undefined)

    void api.chat
      .getState(conversationId)
      .then((next) => {
        if (!activeRef.current || hasLiveStateRef.current) return
        setLoaded(true)
        setSession(next)
      })
      .catch((error: unknown) => {
        if (!activeRef.current) return
        const message = `读取会话状态失败：${humanizeIpcError(error)}`
        setLoaded(true)
        setSession((current) => ({
          ...current,
          phase: 'error',
          statusText: message,
          error: message
        }))
      })

    return () => {
      activeRef.current = false
      unsubscribe()
    }
  }, [conversationId, kind, organizationId, subjectName, subjectTitle])

  useEffect(() => {
    autoResize(textareaRef.current)
  }, [draft])

  useEffect(() => {
    if (!prefillDraft) return
    setDraft(prefillDraft)
    onPrefillConsumed?.()
  }, [prefillDraft, onPrefillConsumed])

  const sendMessage = useCallback(async (): Promise<void> => {
    const text = draft.trim()
    if (!text || sending || isReadOnly) return
    // 发送意味着用户想继续看回复：即使用户刚才上滚过，也恢复贴底。
    scrollToBottom()
    // 按钮会在状态变成 streaming 后变成「停止」；记下发送时刻，让紧随其后的点击不被当成停止。
    lastSendAtRef.current = Date.now()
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
  }, [conversationId, draft, sending, isReadOnly, scrollToBottom])

  const cancelGeneration = useCallback(async (): Promise<void> => {
    // 双击发送时第二击会落在同位置的停止按钮上：发送后极短窗口内的点击一律忽略。
    // 真实的长生成在 500ms 之后仍可随时停止。
    if (Date.now() - lastSendAtRef.current < STOP_GRACE_MS) return
    setCommandError(null)
    try {
      const next = await window.raya.chat.cancel(conversationId)
      if (!hasLiveStateRef.current) setSession(next)
    } catch (error) {
      setCommandError(humanizeIpcError(error))
    }
  }, [conversationId])

  /** 清空上下文：关闭旧 PI 会话、删除历史消息，并回到空对话。 */
  const clearContext = useCallback(async (): Promise<void> => {
    if (clearing) return
    setClearing(true)
    setClearError(null)
    try {
      const next = await window.raya.chat.newConversation(conversationId)
      setSession(next)
      setLoaded(true)
      setDraft('')
      setCommandError(null)
      setDebugOpen(false)
      setClearConfirm(false)
      scrollToBottom()
    } catch (error) {
      setClearError(humanizeIpcError(error))
    } finally {
      setClearing(false)
    }
  }, [clearing, conversationId, scrollToBottom])

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>): void => {
    if (event.key !== 'Enter' || event.shiftKey) return
    if (event.nativeEvent.isComposing) return
    event.preventDefault()
    if (canSend) void sendMessage()
  }

  const applyStarter = (text: string): void => {
    setDraft(text)
    textareaRef.current?.focus()
  }

  const timeline = useMemo((): TimelineItem[] => {
    const raw: Array<Exclude<TimelineItem, { kind: 'day' | 'hint' }>> = []
    const taskById = new Map(tasks.map((item) => [item.id, item]))
    const eventTaskIds = new Set(taskEvents.map((event) => event.taskId))
    const seenEventIds = new Set<string>()

    // 上一轮的失败红字不该粘在新一轮的对话里：以最近一次成功回复为界，清掉更早的错误行。
    let lastSuccessAt = ''
    for (const message of session.messages) {
      if (message.role === 'assistant' && message.status === 'complete' && message.text.trim()) {
        if (message.createdAt > lastSuccessAt) lastSuccessAt = message.createdAt
      }
    }

    for (const message of session.messages) {
      if (message.role === 'system' && !message.text.trim()) continue
      if (message.role === 'system' && message.status === 'error' && lastSuccessAt) {
        if (message.createdAt < lastSuccessAt) continue
      }
      if (message.role === 'system') {
        const systemNotice = parseSystemNotice(message.text)
        if (systemNotice) {
          raw.push({
            key: `system-notice:${message.id}`,
            at: message.createdAt,
            kind: 'notice',
            text: systemNotice
          })
          continue
        }
        const taskNotice = parseTaskNotice(message.text)
        if (taskNotice) {
          if (taskNotice.eventId) seenEventIds.add(taskNotice.eventId)
          raw.push({
            key: `task-notice:${message.id}`,
            at: message.createdAt,
            kind: 'task',
            taskId: taskNotice.taskId,
            eventId: taskNotice.eventId,
            label: taskNotice.label,
            clickable: true
          })
          continue
        }
        // 旧版派发 / 汇报回执由事件行统一渲染，避免同一种进展出现两遍。
        const legacyTaskId = legacyTaskNoticeTaskId(message.text)
        if (isChief && legacyTaskId && eventTaskIds.has(legacyTaskId)) continue
      }
      raw.push({ key: `msg:${message.id}`, at: message.createdAt, kind: 'message', message })
    }

    if (isChief) {
      const allowed = new Set<string>()
      for (const task of tasks) {
        if (
          task.organizationId === organizationId &&
          task.dispatcherKind === 'bot' &&
          task.dispatcherBotId === chiefBotId
        ) {
          allowed.add(task.id)
        }
      }
      for (const event of taskEvents) {
        if (event.kind === 'reported' && event.dispatcherConversationId === conversationId) {
          allowed.add(event.taskId)
        }
      }

      for (const event of taskEvents) {
        // 清空上下文后，清空时间之前的任务进展不再出现在 Chief 时间线里。
        if (session.historyClearedAt && event.createdAt <= session.historyClearedAt) continue
        // 只有 Chief 派发 / 汇报的任务进展会折进 Chief 对话。
        if (!allowed.has(event.taskId)) continue
        if (seenEventIds.has(event.id)) continue
        const title = taskById.get(event.taskId)?.title ?? '任务'
        let label: string | null = null
        let clickable = false
        if (event.kind === 'dispatched') {
          label = `Chief → ${event.executorName}：${title}`
          clickable = true
        } else if (event.kind === 'reported') {
          label = `${event.executorName} → Chief：${title}`
          clickable = true
        } else if (event.kind === 'archived' || event.kind === 'user_archived') {
          label = `任务已归档：${title}`
        } else if (event.kind === 'failed') {
          label = `任务失败：${title}`
        }
        if (!label) continue
        raw.push({
          key: `task-event:${event.id}`,
          at: event.createdAt,
          kind: 'task',
          taskId: event.taskId,
          eventId: event.id,
          label,
          clickable
        })
        seenEventIds.add(event.id)
      }
    }

    const ordered = sortTimeline(raw)

    const items: TimelineItem[] = []
    let lastDay = ''
    for (const item of ordered) {
      const day = formatDayLabel(item.at)
      if (day && day !== lastDay) {
        items.push({ key: `day:${day}:${item.at}`, at: item.at, kind: 'day', label: day })
        lastDay = day
      }
      items.push(item)
    }

    return items
  }, [session.messages, session.historyClearedAt, isChief, taskEvents, tasks, chiefBotId, organizationId, conversationId])

  const hasVisibleContent = timeline.some((item) => {
    if (item.kind === 'day') return false
    if (item.kind === 'message') {
      const message = item.message
      if (
        message.role === 'assistant' &&
        message.status === 'cancelled' &&
        !message.text.trim() &&
        !messageHasVisibleContent(message)
      ) {
        return false
      }
    }
    return true
  })
  // 取消是终态：界面落定后回到 ready（气泡自己保留「已取消」标记）。
  const displayPhase = session.phase === 'cancelled' ? 'ready' : session.phase
  // 失败时 runtime 既写入持久 system 消息又设置 session.error：同一文案只展示一次。
  const persistentErrorTexts = new Set(
    session.messages
      .filter((message) => message.role === 'system' && message.status === 'error')
      .map((message) => message.text.trim())
  )
  const sessionErrorText = session.error?.trim() ?? ''
  // 新一轮开始（已有更新的用户消息 / 正在生成）或已经成功回复时，不再展示上一轮的错误。
  const turnMovedPastError =
    lastMessage !== undefined &&
    (lastMessage.role === 'user' ||
      (lastMessage.role === 'assistant' &&
        (lastMessage.status === 'streaming' || lastMessage.status === 'complete')))
  const showSessionError =
    sessionErrorText.length > 0 &&
    !persistentErrorTexts.has(sessionErrorText) &&
    !turnMovedPastError
  // 认证 / 密钥类失败有独立归因：文案点名供应商 + 设置路径，界面再加一枚标记，别和「空回复」混同。
  const authFailed = session.errorCode === 'auth_failed'
  const showLoading = !loaded
  const starters = isMain ? MAIN_STARTERS : isChief ? CHIEF_STARTERS : []

  const headerTitle = subjectName
  const headerSub = isMain
    ? '系统管理，用对话查询模型、保险库与团队'
    : `${organizationName ?? '团队'}的对话入口`

  const composerPlaceholder = isReadOnly
    ? (session.readOnlyReason ?? '当前会话只读')
    : isBusy
      ? `${subjectName} 正在回复…`
      : `给 ${subjectName} 发消息…`

  const composerHint = isMain
    ? '可以直接查询并管理模型提供商、绑定与模型分配；需要密钥时会弹出填写卡片。'
    : null

  const emptyTitle = isMain ? '和系统管家开始工作' : '和 Chief 开始工作'
  const emptyBody = isMain
    ? '用对话查询并管理模型、保险库与团队信息；需要密钥时会弹出填写卡片。'
    : '把要做的事告诉 Chief，它会安排团队里的人来完成。派发和成员的汇报，都会回到这个对话里。'

  return (
    <>
      <div
        className="main"
        data-chat-phase={displayPhase}
        data-chat-loading={showLoading ? 'true' : 'false'}
        data-chat-sending={sending ? 'true' : 'false'}
        data-conversation-id={conversationId}
        data-agent-kind={kind}
        data-message-count={session.messages.length}
        data-chat-error-code={session.errorCode ?? ''}
      >
        <header className="chat-head">
          <div>
            <h1>{headerTitle}</h1>
            <div className="sub">{headerSub}</div>
          </div>
          <div className="grow" />
          {debugMode && session.debugSnapshotAt ? (
            <button
              type="button"
              className="ghost-btn"
              data-debug-open
              title="查看最后一轮的系统提示词与工具定义"
              onClick={() => setDebugOpen(true)}
            >
              调试
            </button>
          ) : null}
          <button
            type="button"
            className="ghost-btn"
            data-clear-context
            title="清空当前对话的历史消息与模型上下文"
            onClick={() => {
              setClearError(null)
              setClearConfirm(true)
            }}
            disabled={clearing}
          >
            {clearing ? '清空中…' : '清空上下文'}
          </button>
        </header>

        <div className="workspace">
          <div className="conversation">
            {showLoading ? (
              <div className="messages" aria-busy="true" ref={scrollRef}>
                <div className="chat-skeleton" data-chat-skeleton aria-hidden="true">
                  <div className="msg-skeleton">
                    <span className="sk-av" />
                    <span className="sk-lines">
                      <span className="sk-line" />
                      <span className="sk-line is-short" />
                    </span>
                  </div>
                  <div className="msg-skeleton is-you">
                    <span className="sk-lines">
                      <span className="sk-line is-mid" />
                    </span>
                  </div>
                </div>
              </div>
            ) : !hasVisibleContent ? (
              <div className="empty" data-empty-state={kind}>
                <h2>{emptyTitle}</h2>
                <p>{emptyBody}</p>
                {starters.length > 0 ? (
                  <div className="starters">
                    {starters.map((item) => (
                      <button
                        type="button"
                        className="starter"
                        key={item}
                        onClick={() => applyStarter(item)}
                      >
                        {item}
                      </button>
                    ))}
                  </div>
                ) : null}
              </div>
            ) : (
              <div className="messages" ref={scrollRef} data-chat-scroller>
                {timeline.map((item) => {
                  if (item.kind === 'day') {
                    return (
                      <div className="day-rule" key={item.key}>
                        {item.label}
                      </div>
                    )
                  }
                  if (item.kind === 'message') {
                    const message = item.message
                    if (message.role === 'system') {
                      const isSessionErrorLine =
                        message.status === 'error' && message.text.trim() === sessionErrorText
                      return (
                        <div
                          className={`hint-line${message.status === 'error' ? ' is-error' : ''}${
                            isSessionErrorLine && authFailed ? ' is-auth' : ''
                          }`}
                          key={item.key}
                          data-role="system"
                          data-status={message.status}
                          data-session-error-code={
                            isSessionErrorLine ? (session.errorCode ?? '') : undefined
                          }
                        >
                          {isSessionErrorLine && authFailed ? (
                            <span className="error-tag">密钥 / 认证</span>
                          ) : null}
                          {message.text}
                        </div>
                      )
                    }
                    return (
                      <MessageRow
                        key={item.key}
                        message={message}
                        conversationId={conversationId}
                        subjectName={subjectName}
                        subjectInitials={subjectInitials}
                        reducedMotion={reducedMotion}
                      />
                    )
                  }
                  if (item.kind === 'task') {
                    if (!item.clickable) {
                      return (
                        <div
                          className="system-task-line is-static"
                          key={item.key}
                          data-task-system="static"
                          data-task-id={item.taskId}
                        >
                          {item.label}
                        </div>
                      )
                    }
                    return (
                      <button
                        type="button"
                        className="system-task-line"
                        key={item.key}
                        data-task-system="open"
                        data-task-id={item.taskId}
                        data-task-event-id={item.eventId ?? ''}
                        title="查看任务会话"
                        onClick={() => onOpenTaskConversation(item.taskId)}
                      >
                        {item.label}
                      </button>
                    )
                  }
                  if (item.kind === 'notice') {
                    return (
                      <div className="system-notice" key={item.key} data-system-notice>
                        {item.text}
                      </div>
                    )
                  }
                  return (
                    <div className="hint-line" key={item.key} data-archive-hint>
                      {item.text}
                    </div>
                  )
                })}

                {showSessionError ? (
                  <div
                    className={`hint-line is-error${authFailed ? ' is-auth' : ''}`}
                    data-session-error
                    data-session-error-code={session.errorCode ?? ''}
                  >
                    {authFailed ? <span className="error-tag">密钥 / 认证</span> : null}
                    {session.error}
                  </div>
                ) : null}
                {commandError ? <div className="hint-line is-error">{commandError}</div> : null}
                {isReadOnly ? (
                  <div className="hint-line">{session.readOnlyReason}</div>
                ) : null}
              </div>
            )}

            <div className="composer">
              {!showLoading && hasVisibleContent && !atBottom ? (
                <button
                  type="button"
                  className={`jump-bottom${isBusy ? ' is-live' : ''}`}
                  data-jump-bottom
                  title="回到底部"
                  aria-label="回到底部"
                  onClick={() => scrollToBottom('smooth')}
                >
                  <svg viewBox="0 0 16 16" aria-hidden="true">
                    <path
                      d="M8 3.5v8.2M4.4 8.2 8 11.8l3.6-3.6"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="1.5"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    />
                  </svg>
                  {isBusy ? <span className="jump-bottom-dot" aria-hidden="true" /> : null}
                </button>
              ) : null}
              <div className="box">
                <textarea
                  ref={textareaRef}
                  rows={1}
                  value={draft}
                  onChange={(event) => setDraft(event.target.value)}
                  onKeyDown={handleKeyDown}
                  placeholder={composerPlaceholder}
                  disabled={isReadOnly}
                  aria-label={`给 ${subjectName} 的消息`}
                />
                {isBusy ? (
                  <button
                    className="send is-stop"
                    type="button"
                    onClick={() => void cancelGeneration()}
                    disabled={session.phase === 'cancelling'}
                    aria-label="停止生成"
                    title="停止生成"
                  >
                    <svg viewBox="0 0 14 14" aria-hidden="true">
                      <rect x="3.5" y="3.5" width="7" height="7" fill="currentColor" />
                    </svg>
                  </button>
                ) : (
                  <button
                    className="send"
                    type="button"
                    onClick={() => void sendMessage()}
                    disabled={!canSend}
                    aria-label="发送"
                  >
                    <svg viewBox="0 0 14 14" aria-hidden="true">
                      <path
                        d="M3 7h7.5M7.2 3.8 11 7l-3.8 3.2"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="1.4"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                      />
                    </svg>
                  </button>
                )}
              </div>
              {composerHint ? <div className="hint">{composerHint}</div> : null}
            </div>
          </div>
        </div>
      </div>
      {clearConfirm ? (
        <ConfirmClearContext
          conversationName={subjectName}
          busy={clearing}
          error={clearError}
          onCancel={() => {
            if (clearing) return
            setClearConfirm(false)
            setClearError(null)
          }}
          onConfirm={() => void clearContext()}
        />
      ) : null}
      {debugOpen ? (
        <SessionDebugDialog
          conversationId={conversationId}
          onClose={() => setDebugOpen(false)}
        />
      ) : null}
    </>
  )
}
