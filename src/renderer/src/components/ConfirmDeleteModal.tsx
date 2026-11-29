import { useEffect, type JSX } from 'react'
import type { TaskView } from '@shared/organization'

interface ConfirmDeleteModalProps {
  task: TaskView
  busy: boolean
  error: string | null
  onCancel: () => void
  onConfirm: () => void
}

/** 删除直达对话前的破坏性操作确认；取消时不做任何改动。 */
export function ConfirmDeleteModal({
  task,
  busy,
  error,
  onCancel,
  onConfirm
}: ConfirmDeleteModalProps): JSX.Element {
  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape' && !busy) onCancel()
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [busy, onCancel])

  return (
    <div className="compose-backdrop" data-delete-confirm-backdrop>
      <section
        className="compose-sheet confirm-sheet"
        role="dialog"
        aria-modal="true"
        aria-labelledby="delete-confirm-title"
        data-delete-confirm
        data-task-id={task.id}
      >
        <h2 id="delete-confirm-title">删除这轮对话？</h2>
        <p className="lead">删除后无法恢复，也不会通知 Chief。</p>
        {error ? <div className="compose-error">{error}</div> : null}
        <div className="compose-actions">
          <button
            className="btn btn-ghost"
            type="button"
            data-action="cancel-delete"
            onClick={onCancel}
            disabled={busy}
          >
            取消
          </button>
          <button
            className="btn btn-danger"
            type="button"
            data-action="confirm-delete"
            onClick={onConfirm}
            disabled={busy}
          >
            {busy ? '删除中…' : '删除'}
          </button>
        </div>
      </section>
    </div>
  )
}
