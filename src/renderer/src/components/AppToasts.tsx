import type { JSX } from 'react'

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
  return (
    <>
      {taskConversationError ? (
        <Toast text={taskConversationError} error onClose={() => onDismiss('taskConversation')} />
      ) : null}
      {archiveError ? (
        <Toast text={archiveError} error onClose={() => onDismiss('archiveError')} />
      ) : null}
      {archiveNotice ? (
        <Toast text={archiveNotice} onClose={() => onDismiss('archiveNotice')} />
      ) : null}
      {deleteNotice ? (
        <Toast text={deleteNotice} onClose={() => onDismiss('deleteNotice')} />
      ) : null}
      {(actionError || taskError) && !pendingDeleteTask ? (
        <Toast text={taskError ?? actionError ?? ''} error onClose={() => onDismiss('action')} />
      ) : null}
    </>
  )
}
