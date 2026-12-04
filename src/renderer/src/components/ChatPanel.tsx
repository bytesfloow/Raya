import { useCallback, useEffect, useMemo, useRef, useState, type JSX, type KeyboardEvent } from 'react'
import {
  EMPTY_CHAT_STATE,
  legacyTaskNoticeTaskId,
  parseSystemNotice,
  parseTaskNotice,
  type ChatEvent,
  type ChatMessage,
  type ChatSessionState,
  type ChatToolCall
} from '@shared/chat'
import type { ProposalView, TaskEventView, TaskView } from '@shared/organization'
import { formatDayLabel } from '../lib/format'
import { MarkdownBody } from '../lib/markdown'
import { proposalsForConversation, sortTimeline } from '../lib/timeline-order'
import { ProposalCard } from './ProposalCard'
import { SessionDebugDialog } from './SessionDebugDialog'

interface ChatPanelProps {
  conversationId: string
  kind: 'main' | 'chief' | 'task'
  subjectName: string
  subjectTitle: string
  subjectInitials: string
  organizationId: string | null
  organizationName: string | null
  chiefBotId: string | null
  task: TaskView | null
  tasks: TaskView[]
  taskEvents: TaskEventView[]
  proposals: ProposalView[]
  proposalBusy: Record<string, boolean>
  /** 按 proposalId 取错误：卡片之间互不串味。 */
  proposalErrors: Record<string, string>
  onConfirmProposal: (proposal: ProposalView) => void
  onRejectProposal: (proposal: ProposalView) => void
  onArchiveTask: (task: TaskView) => void
  onDeleteTask: (task: TaskView) => void
  archiveLoadingId: string | null
  onOpenTaskConversation: (taskId: string) => void
  /** 通用设置里的调试模式；只在有最后一轮快照时显示入口。 */
  debugMode: boolean
  /** 从空状态入口进入系统管家时预填的一句话。 */
  prefillDraft?: string | null
  /** 预填只消费一次：写进输入框后立刻清掉，避免重挂载时把已删除的文字塞回来。 */
  onPrefillConsumed?: () => void
  /**
   * 尚未正式创建的成员对话窗口。只保留界面草稿：
   * 不读取/写入会话状态、不订阅事件，第一条消息发出时才由外部回调创建正式会话。
   */
  uncreated?: {
    onFirstSend: (text: string) => Promise<void> | void
  } | null
}

/** 发送后这么短的窗口内，同位置的点击按发送处理，不当作「停止」。 */
const STOP_GRACE_MS = 500

const CHIEF_STARTERS = [
  '请 Chief 安排「多级派发与级联汇报验证」',
  '介绍一下这个团队里有谁'
]

const MAIN_STARTERS = ['列出当前团队和 bot', '创建一个新团队，并指定 Chief']

type TimelineItem =
  | { key: string; at: string; kind: 'day'; label: string }
  | { key: string; at: string; kind: 'message'; message: ChatMessage }
  | { key: string; at: string; kind: 'proposal'; proposal: ProposalView }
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
  if (event.type === 'delta') {
    messages[index] = { ...message, text: message.text + event.delta }
  } else if (event.type === 'reasoning') {
    messages[index] = { ...message, reasoning: (message.reasoning ?? '') + event.delta }
  } else {
    // 工具事件会多次抵达（start / update / end），按 id 幂等 upsert。
    const tools = message.tools ? message.tools.slice() : []
    const at = tools.findIndex((tool) => tool.id === event.tool.id)
    if (at === -1) tools.push(event.tool)
    else tools[at] = { ...tools[at], ...event.tool }
    messages[index] = { ...message, tools }
  }
  return { ...current, messages, updatedAt: new Date().toISOString() }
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
 * 思考块：助手气泡内、正文上方。
 *
 * - streaming 时默认展开，标题「思考中…」；完成后自动收起为「思考过程」。
 * - 用户亲自展开 / 收起后就尊重用户的选择（pinned），不再自动开合。
 *   只认 summary 上的点击（鼠标与键盘 Enter / Space 都会走这里）：
 *   改 `open` 属性也会派发 toggle，那条路不能当用户操作。
 */
function ThinkingBlock({ text, streaming }: { text: string; streaming: boolean }): JSX.Element {
  const [pinned, setPinned] = useState<boolean | null>(null)
  const open = pinned ?? streaming
  return (
    <details
      className="thinking"
      data-thinking
      data-thinking-streaming={streaming ? 'true' : 'false'}
      data-thinking-length={text.length}
      open={open}
    >
      <summary
        aria-label={streaming ? '思考中，展开或收起思考过程' : '思考过程'}
        onClick={(event) => {
          // 让浏览器先把默认的 open 翻转做完，再记下用户想要的状态。
          // 若在这里先 setPinned，React 会先把 open 写成新值，随后浏览器的默认动作
          // 再从那个值翻一次，用户看到的就是「点了等于没点」。
          const details = event.currentTarget.parentElement as HTMLDetailsElement | null
          if (!details) return
          setTimeout(() => setPinned(details.open), 0)
        }}
        onKeyDown={(event) => {
          // summary 的原生触发键是 Space；Enter 在 Chromium 上不会翻转，这里补上。
          if (event.key !== 'Enter') return
          event.preventDefault()
          const details = event.currentTarget.parentElement as HTMLDetailsElement | null
          if (!details) return
          details.open = !details.open
          setPinned(details.open)
        }}
      >
        {streaming ? '思考中…' : '思考过程'}
      </summary>
      <div className="thinking-body">{text}</div>
    </details>
  )
}

const TOOL_STATUS_TEXT: Record<ChatToolCall['status'], string> = {
  running: '执行中',
  ok: '已完成',
  error: '失败'
}

/** 工具行：按发生顺序排列，点击 summary 展开输出（输出已在 runtime 限长）。 */
function ToolRow({ tool }: { tool: ChatToolCall }): JSX.Element {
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
        <span className="tool-label">{label}</span>
        {tool.summary ? <span className="tool-args">{tool.summary}</span> : null}
        <span className="tool-meta">
          {tool.status === 'running' ? statusText : durationText ? `${statusText} · ${durationText}` : statusText}
        </span>
      </summary>
      {output ? <pre className="tool-output">{output}</pre> : <div className="tool-output is-empty">还没有输出</div>}
    </details>
  )
}

export function ChatPanel({
  conversationId,
  kind,
  subjectName,
  subjectTitle,
  subjectInitials,
  organizationId,
  organizationName,
  chiefBotId,
  task,
  tasks,
  taskEvents,
  proposals,
  proposalBusy,
  proposalErrors,
  onConfirmProposal,
  onRejectProposal,
  onArchiveTask,
  onDeleteTask,
  archiveLoadingId,
  onOpenTaskConversation,
  debugMode,
  prefillDraft = null,
  onPrefillConsumed,
  uncreated = null
}: ChatPanelProps): JSX.Element {
  const uncreatedActive = Boolean(uncreated)
  const uncreatedSendRef = useRef(uncreated?.onFirstSend ?? null)
  uncreatedSendRef.current = uncreated?.onFirstSend ?? null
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
  const scrollRef = useRef<HTMLDivElement>(null)
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const activeRef = useRef(true)
  const hasLiveStateRef = useRef(false)
  const lastSendAtRef = useRef(0)

  const isBusy = session.phase === 'streaming' || session.phase === 'cancelling'
  const isMain = kind === 'main'
  const isSystem = isMain
  const isTask = kind === 'task'
  const isChief = kind === 'chief'
  // 成员被删除后会话成孤儿（orphaned）：历史仍可读，但不能再发消息。
  const orphaned = Boolean(task?.orphaned)
  const isReadOnly = Boolean(session.readOnlyReason) || orphaned
  // 审批门禁严格按会话粒度：只有卡片就挂在这条窗口里的会话才锁，别的会话不受影响。
  // 卡片本身仍然渲染，确认 / 取消就在下面；处理完快照更新，输入区立刻恢复。
  const pendingApproval = useMemo(
    () =>
      proposals.some(
        (proposal) => proposal.status === 'pending' && proposal.conversationId === conversationId
      ),
    [proposals, conversationId]
  )
  // 已有只读原因（归档 / 只读会话）优先，提示文案不能被待确认门禁盖掉。
  const approvalLocked = pendingApproval && !isReadOnly
  const canSend =
    draft.trim().length > 0 && !isBusy && !sending && !isReadOnly && !pendingApproval
  const lastMessage = session.messages[session.messages.length - 1]
  const lastMessageText = lastMessage?.text ?? ''
  // 思考 / 工具也在长：自动滚动要跟着它们的长度走，否则思考或工具行会被截在视野外。
  const lastMessageReasoning = lastMessage?.reasoning ?? ''
  const lastMessageTools = lastMessage?.tools
  const lastToolOutputLength = useMemo(
    () => (lastMessageTools ?? []).reduce((sum, tool) => sum + (tool.output?.length ?? 0), 0),
    [lastMessageTools]
  )

  useEffect(() => {
    activeRef.current = true
    hasLiveStateRef.current = false
    const api = window.raya

    if (uncreatedActive) {
      // 草稿窗口完全走本地状态：不读取会话、不订阅事件，数据库里不会留下任何记录。
      setSession({
        ...EMPTY_CHAT_STATE,
        conversationId,
        kind,
        subjectName,
        subjectTitle,
        organizationId,
        statusText: '尚未正式创建，发送第一条消息后建立会话。'
      })
      setLoaded(true)
      return () => {
        activeRef.current = false
      }
    }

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
        setSession(event.state)
        return
      }
      if (event.conversationId !== conversationId) return
      setSession((current) => applyDelta(current, event))
    })

    // 界面真的打开了这条会话 = 用户的显式导航：只有这里写「上次活动会话」。
    // 侧栏预览 / 后台预热一律不调 setActive，否则多会话时会被最后返回的预览抢走。
    if (!uncreatedActive) void api.chat.setActive(conversationId).catch(() => undefined)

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
  }, [conversationId, kind, organizationId, subjectName, subjectTitle, uncreatedActive])

  useEffect(() => {
    const scroller = scrollRef.current
    if (!scroller) return
    scroller.scrollTo({
      top: scroller.scrollHeight,
      behavior: isBusy ? 'auto' : 'smooth'
    })
  }, [
    session.messages.length,
    lastMessageText,
    lastMessageReasoning.length,
    lastMessageTools?.length,
    lastToolOutputLength,
    session.phase,
    commandError,
    proposals,
    taskEvents,
    isBusy
  ])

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
    if (!text || sending || isReadOnly || pendingApproval) return
    // 按钮会在状态变成 streaming 后变成「停止」；记下发送时刻，让紧随其后的点击不被当成停止。
    lastSendAtRef.current = Date.now()
    setSending(true)
    setCommandError(null)
    setDraft('')
    try {
      if (uncreatedActive) {
        // 第一条真正发出的消息才触发正式会话创建；在此之前什么也不写库。
        await uncreatedSendRef.current?.(text)
        return
      }
      const next = await window.raya.chat.send(conversationId, text)
      if (!hasLiveStateRef.current) setSession(next)
    } catch (error) {
      setCommandError(humanizeIpcError(error))
    } finally {
      setSending(false)
      textareaRef.current?.focus()
    }
  }, [conversationId, draft, sending, isReadOnly, pendingApproval, uncreatedActive])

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

    // 确认卡片按时间插进它所属的会话窗口：系统管家、团队 Chief，
    // 以及用户直达任务会话（卡片归属就是那条会话，必须能看到并处理，否则会被門禁锁死）。
    if (isSystem || isChief || isTask) {
      for (const proposal of proposalsForConversation(proposals, conversationId)) {
        const at = proposal.status === 'pending' ? proposal.createdAt : (proposal.resolvedAt ?? proposal.createdAt)
        raw.push({ key: `proposal:${proposal.id}`, at, kind: 'proposal', proposal })
      }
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
        // 用户直达任务只留在左侧会话列表，不折进 Chief 对话。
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
  }, [session.messages, isSystem, isChief, proposals, taskEvents, tasks, chiefBotId, organizationId, conversationId])

  const hasVisibleContent = timeline.some((item) => {
    if (item.kind === 'day') return false
    if (item.kind === 'message') {
      const message = item.message
      if (
        message.role === 'assistant' &&
        message.status === 'cancelled' &&
        !message.text.trim() &&
        !message.reasoning &&
        !(message.tools && message.tools.length > 0)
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
  const showLoading = !loaded && !uncreatedActive
  const starters = isMain ? MAIN_STARTERS : isChief ? CHIEF_STARTERS : []

  const headerTitle = isMain
    ? '主对话'
    : isTask
      ? (task?.title ?? `与${subjectName}的对话`)
      : subjectName
  const headerSub = isMain
    ? '系统管理，用对话调整应用、模型与团队'
    : isTask
      ? '由你直接发起'
      : `${organizationName ?? '团队'}的对话入口`

  const composerPlaceholder = orphaned
    ? '成员已被删除，不能再发送消息'
    : isReadOnly
      ? (session.readOnlyReason ?? '当前任务只读')
      : approvalLocked
        ? '请先确认或取消下方的待确认变更'
        : isBusy
          ? `${subjectName} 正在回复…`
          : `给 ${subjectName} 发消息…`

  const composerHint = isMain
    ? '创建或调整团队、bot，确认后才会生效。'
    : isTask
      ? '这类任务不会出现在和 Chief 的对话里。'
      : null

  const emptyTitle = isMain
    ? '和系统管家开始工作'
    : isTask
      ? `与 ${subjectName} 的对话`
      : '和 Chief 开始工作'
  const emptyBody = isMain
    ? '用对话调整应用、模型与团队。所有变更都会先出现确认卡片，你确认后才会生效。'
    : isTask
      ? '直接把要做的事写在下面。完成后只向你汇报，不会出现在和 Chief 的对话里。'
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
      data-uncreated={uncreatedActive ? 'true' : 'false'}
      data-message-count={session.messages.length}
      data-pending-proposals={
        proposals.filter(
          (item) => item.status === 'pending' && item.conversationId === conversationId
        ).length
      }
      data-task-id={task?.id ?? ''}
      data-task-status={task?.status ?? ''}
      data-chat-error-code={session.errorCode ?? ''}
      data-approval-gate={approvalLocked ? 'true' : 'false'}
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
        {isTask && task?.canArchiveByUser ? (
          <button
            type="button"
            className="ghost-btn"
            data-user-archive
            onClick={() => onArchiveTask(task)}
            disabled={archiveLoadingId !== null || task.status === 'archived'}
          >
            {archiveLoadingId === task.id ? '归档中…' : '归档'}
          </button>
        ) : null}
        {isTask && task?.dispatcherKind === 'user' ? (
          <button
            type="button"
            className="ghost-btn danger-ghost"
            data-user-delete
            onClick={() => onDeleteTask(task)}
            disabled={archiveLoadingId !== null}
            title="删除这条对话"
          >
            删除
          </button>
        ) : null}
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
            <div className="messages" ref={scrollRef}>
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
                  const isAssistant = message.role === 'assistant'
                  const reasoning = isAssistant ? (message.reasoning ?? '') : ''
                  const tools = isAssistant && message.tools ? message.tools : []
                  // 首个 token 之前就取消，且什么都没有生成：不渲染空气泡（消息本身仍留在会话状态里）。
                  if (
                    isAssistant &&
                    message.status === 'cancelled' &&
                    !message.text.trim() &&
                    !reasoning &&
                    tools.length === 0
                  ) {
                    return null
                  }
                  const streaming = message.status === 'streaming'
                  // 有思考就展示思考流，有工具就展示工具行；两者都无才回「正在生成…」。
                  const hasProcess = reasoning.length > 0 || tools.length > 0
                  return (
                    <div
                      className={`msg${isAssistant ? '' : ' you'}`}
                      key={item.key}
                      data-message-id={message.id}
                      data-role={message.role}
                      data-status={message.status}
                      data-reasoning-length={reasoning.length}
                      data-tool-count={tools.length}
                    >
                      <div className="av" aria-hidden="true">
                        {isAssistant ? subjectInitials : '你'}
                      </div>
                      <div className="body">
                        <div className="who">{isAssistant ? subjectName : '你'}</div>
                        <div className="bubble">
                          {reasoning ? <ThinkingBlock text={reasoning} streaming={streaming} /> : null}
                          {tools.length > 0 ? (
                            <div className="tool-list" data-tool-list>
                              {tools.map((tool) => (
                                <ToolRow key={tool.id} tool={tool} />
                              ))}
                            </div>
                          ) : null}
                          {message.text ? (
                            isAssistant ? (
                              <MarkdownBody text={message.text} />
                            ) : (
                              message.text
                            )
                          ) : streaming && !hasProcess ? (
                            '正在生成…'
                          ) : (
                            ''
                          )}
                          {streaming && message.text ? (
                            <span className="streaming-caret" aria-hidden="true" />
                          ) : null}
                        </div>
                        {message.status === 'cancelled' ? <span className="message-flag">已取消</span> : null}
                        {message.status === 'error' ? (
                          <span className="message-flag is-error">生成失败</span>
                        ) : null}
                      </div>
                    </div>
                  )
                }
                if (item.kind === 'proposal') {
                  return (
                    <ProposalCard
                      key={item.key}
                      proposal={item.proposal}
                      busy={Boolean(proposalBusy[item.proposal.id])}
                      error={
                        item.proposal.status === 'pending'
                          ? (proposalErrors[item.proposal.id] ?? null)
                          : null
                      }
                      onConfirm={onConfirmProposal}
                      onReject={onRejectProposal}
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
              {orphaned ? (
                <div className="hint-line is-error" data-task-orphaned>
                  这个会话的成员已被删除，不能再发送消息；历史消息仍可查看。
                </div>
              ) : isReadOnly ? (
                <div className="hint-line">{session.readOnlyReason}</div>
              ) : null}
            </div>
          )}

          <div className="composer">
            {approvalLocked ? (
              <div className="approval-gate-notice" data-approval-gate-hint role="status">
                请先确认或取消下方的待确认变更。
              </div>
            ) : null}
            {uncreatedActive && session.statusText ? (
              <div className="draft-notice" data-uncreated-notice>
                {session.statusText}
              </div>
            ) : null}
            <div className="box">
              <textarea
                ref={textareaRef}
                rows={1}
                value={draft}
                onChange={(event) => setDraft(event.target.value)}
                onKeyDown={handleKeyDown}
                placeholder={composerPlaceholder}
                disabled={isReadOnly || pendingApproval}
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
      {debugOpen ? (
        <SessionDebugDialog
          conversationId={conversationId}
          onClose={() => setDebugOpen(false)}
        />
      ) : null}
    </>
  )
}
