import { useEffect, type JSX } from 'react'

interface ConfirmClearContextProps {
  conversationName: string
  busy: boolean
  error: string | null
  onCancel: () => void
  onConfirm: () => void
}

/** 清空当前对话框上下文前的确认；清空后历史消息与待确认卡片都不可恢复。 */
export function ConfirmClearContext({
  conversationName,
  busy,
  error,
  onCancel,
  onConfirm
}: ConfirmClearContextProps): JSX.Element {
  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape' && !busy) onCancel()
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [busy, onCancel])

  return (
    <div
      className="compose-backdrop"
      data-clear-context-backdrop
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !busy) onCancel()
      }}
    >
      <section
        className="compose-sheet confirm-sheet"
        role="dialog"
        aria-modal="true"
        aria-labelledby="clear-context-title"
        data-clear-context-confirm
      >
        <h2 id="clear-context-title">清空与「{conversationName}」的上下文？</h2>
        <p className="lead">
          当前对话的历史消息、模型上下文和待确认卡片都会被清空，且无法恢复。
        </p>
        {error ? <div className="compose-error">{error}</div> : null}
        <div className="compose-actions">
          <button
            className="btn btn-ghost"
            type="button"
            data-action="cancel-clear-context"
            onClick={onCancel}
            disabled={busy}
          >
            取消
          </button>
          <button
            className="btn btn-danger"
            type="button"
            data-action="confirm-clear-context"
            onClick={onConfirm}
            disabled={busy}
          >
            {busy ? '清空中…' : '清空上下文'}
          </button>
        </div>
      </section>
    </div>
  )
}
