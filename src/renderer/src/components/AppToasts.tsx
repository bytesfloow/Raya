import { useCallback, useEffect, useMemo, useRef, useState, type JSX } from 'react'

export type AppToastScope =
  | 'taskConversation'
  | 'archiveError'
  | 'archiveNotice'
  | 'deleteNotice'
  | 'action'

interface AppToastsProps {
  taskConversationError: string | null
  archiveError: string | null
  archiveNotice: string | null
  deleteNotice: string | null
  actionError: string | null
  taskError: string | null
  pendingDeleteTask: boolean
  onDismiss: (scope: AppToastScope) => void
}

interface ToastEntry {
  key: string
  scope: AppToastScope
  text: string
  error: boolean
}

/** 同时最多三条，超出的先丢最早的。 */
const TOAST_LIMIT = 3
/** 普通提示 4s、错误 8s 自动消失。 */
const TOAST_TTL_MS = 4_000
const TOAST_ERROR_TTL_MS = 8_000

interface ToastProps {
  text: string
  error?: boolean
  onClose: () => void
}

function Toast({ text, error, onClose }: ToastProps): JSX.Element {
  return (
    <div className={error ? 'app-toast is-error' : 'app-toast'} role="status">
      {text}
      <button type="button" onClick={onClose}>
        关闭
      </button>
    </div>
  )
}

export function AppToasts({
  taskConversationError,
  archiveError,
  archiveNotice,
  deleteNotice,
  actionError,
  taskError,
  pendingDeleteTask,
  onDismiss
}: AppToastsProps): JSX.Element {
  /** 当前应当显示的通知；同一 scope 换文案时按新通知处理。 */
  const present = useMemo((): ToastEntry[] => {
    const list: ToastEntry[] = []
    const push = (scope: AppToastScope, text: string | null, error = false): void => {
      if (!text) return
      list.push({ key: `${scope}:${text}`, scope, text, error })
    }
    push('taskConversation', taskConversationError, true)
    push('archiveError', archiveError, true)
    push('archiveNotice', archiveNotice)
    push('deleteNotice', deleteNotice)
    if (!pendingDeleteTask) push('action', taskError ?? actionError, true)
    return list
  }, [
    taskConversationError,
    archiveError,
    archiveNotice,
    deleteNotice,
    actionError,
    taskError,
    pendingDeleteTask
  ])

  const [entries, setEntries] = useState<ToastEntry[]>([])
  const timersRef = useRef<Map<string, number>>(new Map())
  const onDismissRef = useRef(onDismiss)
  onDismissRef.current = onDismiss

  // 入栈 / 出栈：外部状态消失时同步移出，新出现的追加在末尾（视觉上在最下方）。
  useEffect(() => {
    setEntries((current) => {
      const next = current.filter((entry) => present.some((item) => item.key === entry.key))
      for (const item of present) {
        if (!next.some((entry) => entry.key === item.key)) next.push(item)
      }
      while (next.length > TOAST_LIMIT) next.shift()
      const unchanged =
        next.length === current.length && next.every((entry, index) => entry.key === current[index].key)
      return unchanged ? current : next
    })
  }, [present])

  // 自动消失：普通 4s、错误 8s；手动关闭或外部清空时清掉定时器。
  useEffect(() => {
    const timers = timersRef.current
    for (const entry of entries) {
      if (timers.has(entry.key)) continue
      const timer = window.setTimeout(
        () => {
          timers.delete(entry.key)
          setEntries((current) => current.filter((item) => item.key !== entry.key))
          onDismissRef.current(entry.scope)
        },
        entry.error ? TOAST_ERROR_TTL_MS : TOAST_TTL_MS
      )
      timers.set(entry.key, timer)
    }
    for (const [key, timer] of timers) {
      if (!entries.some((entry) => entry.key === key)) {
        window.clearTimeout(timer)
        timers.delete(key)
      }
    }
  }, [entries])

  useEffect(() => {
    const timers = timersRef.current
    return () => {
      for (const timer of timers.values()) window.clearTimeout(timer)
      timers.clear()
    }
  }, [])

  const close = useCallback((entry: ToastEntry): void => {
    const timer = timersRef.current.get(entry.key)
    if (timer !== undefined) {
      window.clearTimeout(timer)
      timersRef.current.delete(entry.key)
    }
    setEntries((current) => current.filter((item) => item.key !== entry.key))
    onDismissRef.current(entry.scope)
  }, [])

  // 通知栈贴在输入区上方，避免盖住输入框与发送按钮；没有输入区时贴窗口底部。
  const [bottom, setBottom] = useState(24)
  useEffect(() => {
    if (entries.length === 0) return
    const measure = (): void => {
      const composer = document.querySelector('.composer')
      const top = composer?.getBoundingClientRect().top
      const next = top && top > 0 ? Math.max(24, Math.round(window.innerHeight - top + 12)) : 24
      setBottom((current) => (current === next ? current : next))
    }
    measure()
    const timer = window.setInterval(measure, 250)
    window.addEventListener('resize', measure)
    return () => {
      window.clearInterval(timer)
      window.removeEventListener('resize', measure)
    }
  }, [entries.length])

  if (entries.length === 0) return <></>

  return (
    <div
      className="app-toast-stack"
      style={{ bottom: `${bottom}px` }}
      data-toast-stack
      data-toast-count={entries.length}
    >
      {entries.map((entry) => (
        <Toast
          key={entry.key}
          text={entry.text}
          error={entry.error}
          onClose={() => close(entry)}
        />
      ))}
    </div>
  )
}