import { useCallback, useState, type JSX } from 'react'
import type { ChatProviderKeyRequestPart } from '@shared/chat'
import { humanizeIpcError } from '../lib/ipc-error'

interface ProviderKeyCardProps {
  part: ChatProviderKeyRequestPart
  conversationId: string
}

/** 供应商密钥卡片：供应商 / 用途 / 是否覆盖只读，用户只输入值。 */
export function ProviderKeyCard({
  part,
  conversationId
}: ProviderKeyCardProps): JSX.Element {
  const request = part.request
  const [value, setValue] = useState('')
  const [showValue, setShowValue] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const submit = useCallback(async (): Promise<void> => {
    if (busy || request.state !== 'pending') return
    if (!value.trim()) {
      setError('请先填写密钥值。')
      return
    }
    const bridge = window.raya?.providerKey
    if (!bridge) {
      setError('未检测到供应商密钥接口，无法保存。')
      return
    }
    setBusy(true)
    setError(null)
    try {
      const result = await bridge.submitRequest({
        requestId: request.requestId,
        conversationId,
        value
      })
      if (!result.ok) {
        setError(result.error || '保存失败。')
        return
      }
      // 值不再保留在界面内存里；卡片状态由 runtime 的 part 事件更新。
      setValue('')
    } catch (submitError) {
      setError(humanizeIpcError(submitError) || '保存失败。')
    } finally {
      setBusy(false)
    }
  }, [busy, conversationId, request.requestId, request.state, value])

  const cancel = useCallback(async (): Promise<void> => {
    if (busy || request.state !== 'pending') return
    const bridge = window.raya?.providerKey
    if (!bridge) {
      setError('未检测到供应商密钥接口，无法取消。')
      return
    }
    setBusy(true)
    setError(null)
    try {
      const result = await bridge.cancelRequest({
        requestId: request.requestId,
        conversationId
      })
      if (!result.ok) setError(result.error || '取消失败。')
    } catch (cancelError) {
      setError(humanizeIpcError(cancelError) || '取消失败。')
    } finally {
      setBusy(false)
    }
  }, [busy, conversationId, request.requestId, request.state])

  if (request.state !== 'pending') {
    const failed = request.state === 'cancelled' || request.state === 'expired'
    return (
      <div
        className={`vault-request-card provider-key-card is-${request.state}`}
        data-provider-key-card={request.requestId}
        data-provider-key-state={request.state}
      >
        <div className="vault-request-head">
          <span className="vault-request-mark" aria-hidden="true">
            {failed ? '×' : '✓'}
          </span>
          <span className="vault-request-title">
            {request.state === 'submitted'
              ? '密钥已保存'
              : request.state === 'cancelled'
                ? '密钥填写已取消'
                : '密钥填写已失效'}
          </span>
          <span className="vault-request-name">{request.providerName}</span>
        </div>
        <p className="vault-request-note">
          {request.state === 'submitted'
            ? `已写入 Raya 的模型密钥存储；值不会显示在对话里。`
            : request.error || '本次填写没有保存任何内容。'}
        </p>
      </div>
    )
  }

  const flags: string[] = []
  if (request.replacing) flags.push('将覆盖 Raya 已保存的密钥')

  return (
    <div
      className="vault-request-card provider-key-card is-pending"
      data-provider-key-card={request.requestId}
      data-provider-key-state="pending"
    >
      <div className="vault-request-head">
        <span className="vault-request-mark is-pending" aria-hidden="true">
          钥
        </span>
        <span className="vault-request-title">
          {request.replacing ? '替换供应商密钥' : '填写供应商密钥'}
        </span>
        <span className="vault-request-name">{request.providerName}</span>
      </div>

      <p className="vault-request-description">{request.purpose}</p>

      <div className="vault-request-meta">
        <span>供应商：{request.providerName}</span>
        <span>请求方：{request.requesterName}</span>
      </div>

      {flags.length > 0 ? <p className="vault-request-flags">{flags.join(' · ')}</p> : null}

      <div className="vault-request-input-row">
        <input
          className="vault-request-input"
          type={showValue ? 'text' : 'password'}
          value={value}
          placeholder="在这里填写 API Key / 令牌"
          autoComplete="off"
          autoCorrect="off"
          spellCheck={false}
          disabled={busy}
          data-provider-key-input
          onChange={(event) => {
            setValue(event.target.value)
            if (error) setError(null)
          }}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
              event.preventDefault()
              void submit()
            }
          }}
        />
        <button
          type="button"
          className="vault-request-reveal"
          onClick={() => setShowValue((current) => !current)}
          disabled={busy}
          aria-label={showValue ? '隐藏密钥' : '显示密钥'}
          title={showValue ? '隐藏密钥' : '显示密钥'}
        >
          {showValue ? '隐藏' : '显示'}
        </button>
      </div>

      <p className="vault-request-note">
        值只会写入 Raya 的模型密钥存储，不会出现在对话、日志或模型上下文中。提交后自动生效；卡片在
        30 分钟内有效。
      </p>

      {error ? (
        <p className="vault-request-error" role="alert">
          {error}
        </p>
      ) : null}

      <div className="vault-request-actions">
        <button
          type="button"
          className="btn btn-ghost"
          onClick={() => void cancel()}
          disabled={busy}
          data-provider-key-cancel
        >
          取消
        </button>
        <button
          type="button"
          className="btn btn-primary"
          onClick={() => void submit()}
          disabled={busy || !value.trim()}
          data-provider-key-submit
        >
          {busy ? '正在保存…' : '保存密钥'}
        </button>
      </div>
    </div>
  )
}
