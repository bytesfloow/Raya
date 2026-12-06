import { useCallback, useState, type JSX } from 'react'
import type { ChatVaultRequestPart } from '@shared/chat'
import { humanizeIpcError } from '../lib/ipc-error'

interface VaultRequestCardProps {
  part: ChatVaultRequestPart
  conversationId: string
}

function grantSummary(part: ChatVaultRequestPart): string {
  const request = part.request
  if (!request.exists) return `提交后将授权给「${request.requesterName}」`
  if (request.grantsTotal === 0) return '当前未授权任何成员'
  const labels = request.grants.map((grant) => grant.label)
  const shown = labels.slice(0, 3).join('、')
  const rest = request.grantsTotal - Math.min(labels.length, 3)
  return `当前授权：${shown}${rest > 0 ? ` 等 ${request.grantsTotal} 项` : ''}`
}

/** 密钥填写卡片：名称 / 用途 / 授权范围只读，用户只输入值。 */
export function VaultRequestCard({
  part,
  conversationId
}: VaultRequestCardProps): JSX.Element {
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
    const bridge = window.raya?.vault
    if (!bridge) {
      setError('未检测到保险库接口，无法保存。')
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
    const bridge = window.raya?.vault
    if (!bridge) {
      setError('未检测到保险库接口，无法取消。')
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
        className={`vault-request-card is-${request.state}`}
        data-vault-request-card={request.requestId}
        data-vault-request-state={request.state}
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
          <span className="vault-request-name">{request.name}</span>
        </div>
        <p className="vault-request-note">
          {request.state === 'submitted'
            ? `已写入保险库并授权给「${request.requesterName}」；值不会显示在对话里。`
            : request.error || '本次填写没有保存任何内容。'}
        </p>
      </div>
    )
  }

  const flags: string[] = []
  if (!request.exists) flags.push('新条目')
  if (request.exists && !request.enabled) flags.push('当前已停用，提交后启用')
  if (request.exists && !request.hasValue) flags.push('当前没有值，提交后补全')
  if (request.exists && !request.authorized) flags.push(`提交后授权给「${request.requesterName}」`)
  if (request.rotate) flags.push('将覆盖现有密钥')

  return (
    <div
      className="vault-request-card is-pending"
      data-vault-request-card={request.requestId}
      data-vault-request-state="pending"
    >
      <div className="vault-request-head">
        <span className="vault-request-mark is-pending" aria-hidden="true">
          钥
        </span>
        <span className="vault-request-title">
          {request.exists ? '更新密钥' : '填写密钥'}
        </span>
        <span className="vault-request-name">{request.name}</span>
      </div>

      {request.description ? (
        <p className="vault-request-description">{request.description}</p>
      ) : null}

      <div className="vault-request-meta">
        <span>请求方：{request.requesterName}</span>
        <span>{grantSummary(part)}</span>
      </div>

      {flags.length > 0 ? (
        <p className="vault-request-flags">{flags.join(' · ')}</p>
      ) : null}

      <div className="vault-request-input-row">
        <input
          className="vault-request-input"
          type={showValue ? 'text' : 'password'}
          value={value}
          placeholder="在这里填写密码 / API Key / 令牌"
          autoComplete="off"
          autoCorrect="off"
          spellCheck={false}
          disabled={busy}
          data-vault-request-input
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
        值只会写入保险库，不会出现在对话、日志或模型上下文中。提交后自动保存并授权；卡片在 30
        分钟内有效。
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
          data-vault-request-cancel
        >
          取消
        </button>
        <button
          type="button"
          className="btn btn-primary"
          onClick={() => void submit()}
          disabled={busy || !value.trim()}
          data-vault-request-submit
        >
          {busy ? '正在保存…' : '保存并授权'}
        </button>
      </div>
    </div>
  )
}
