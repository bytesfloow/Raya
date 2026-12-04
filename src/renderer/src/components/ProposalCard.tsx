import { useEffect, useState } from 'react'
import type { JSX } from 'react'
import type { ProposalChange, ProposalKind, ProposalView } from '@shared/organization'
import { formatStamp } from '../lib/format'

interface ProposalCardProps {
  proposal: ProposalView
  busy?: boolean
  error?: string | null
  onConfirm?: (proposal: ProposalView, confirmText?: string) => void
  onReject?: (proposal: ProposalView) => void
}

const KIND_TITLE: Record<ProposalKind, string> = {
  create_bot: '创建 bot',
  update_bot: '修改 bot',
  delete_bot: '删除 bot',
  create_organization: '创建团队',
  update_organization: '修改团队',
  move_member: '移动成员',
  copy_member: '复制成员',
  delete_member: '删除成员',
  copy_organization: '复制团队',
  delete_organization: '删除团队',
  model_settings: '模型设置',
  grant_app: '开通应用',
  revoke_app: '移除应用'
}

const CONFIRM_LABEL: Record<ProposalKind, string> = {
  create_bot: '确认创建',
  update_bot: '确认修改',
  delete_bot: '确认删除',
  create_organization: '确认创建',
  update_organization: '确认修改',
  move_member: '确认移动',
  copy_member: '确认复制',
  delete_member: '确认删除',
  copy_organization: '确认复制',
  delete_organization: '确认删除',
  model_settings: '确认保存',
  grant_app: '确认开通',
  revoke_app: '确认移除'
}

const DISPLAY_LABEL: Record<string, string> = {
  团队名称: '名称',
  'Bot 名称': '名称',
  职责说明: '说明',
  其他成员: '成员'
}

const HIDDEN_PLACEHOLDERS = new Set(['（未填写）', '—', ''])

function displayLabel(label: string): string {
  return DISPLAY_LABEL[label] ?? label
}

function visibleChanges(changes: ProposalChange[]): ProposalChange[] {
  return changes.filter((change) => {
    if (change.label === '团队说明' && HIDDEN_PLACEHOLDERS.has((change.after ?? '').trim())) {
      return false
    }
    return true
  })
}

function changeValue(change: ProposalChange): string {
  const after = (change.after ?? '').trim()
  if (change.label === '其他成员' || change.label === '成员') {
    return after.replace(/（新建）/g, '').replace(/（已有未分配 bot）/g, '').trim()
  }
  if (change.label === 'Chief') {
    return after.replace(/（新建）/g, '').replace(/（已有未分配 bot）/g, '').trim()
  }
  return after || '—'
}

function fieldValue(proposal: ProposalView, labels: string[]): string | null {
  const found = proposal.changes.find((change) => labels.includes(change.label))
  return found ? changeValue(found) : null
}

function settledText(proposal: ProposalView): string {
  // 有结果文案就以它为准：它可能带着「后续处理失败」「只完成了一部分」这类必须让用户看见的信息。
  if (proposal.resultText && proposal.resultText.trim()) return proposal.resultText.trim()
  const name =
    fieldValue(proposal, ['团队名称', '名称', 'Bot 名称']) ??
    proposal.title.replace(/^[^：:]*[：:]/, '').trim()
  const chief = fieldValue(proposal, ['Chief'])
  const members = fieldValue(proposal, ['其他成员', '成员'])
  const applied = proposal.status === 'applied'
  const cancelled = proposal.status === 'rejected' || proposal.status === 'cancelled'

  if (proposal.kind === 'create_organization') {
    if (applied) {
      const memberPart = members && members !== '（仅 Chief）' ? `，成员为${members}` : ''
      const chiefPart = chief ? `Chief 为${chief}` : ''
      return `已创建团队「${name}」。${chiefPart}${memberPart}。`.replace('。。', '。')
    }
    if (cancelled) return `未创建团队「${name}」。没有任何变更。`
  }
  if (proposal.kind === 'update_organization') {
    if (applied) return `已修改团队「${name}」。`
    if (cancelled) return `未修改团队「${name}」。没有任何变更。`
  }
  if (proposal.kind === 'create_bot') {
    if (applied) return `已创建 bot「${name}」。`
    if (cancelled) return `未创建 bot「${name}」。没有任何变更。`
  }
  if (proposal.kind === 'update_bot') {
    if (applied) return `已修改 bot「${name}」。`
    if (cancelled) return `未修改 bot「${name}」。没有任何变更。`
  }
  if (proposal.kind === 'delete_bot') {
    if (applied) return `已删除 bot「${name}」。`
    if (cancelled) return `未删除 bot「${name}」。没有任何变更。`
  }
  return proposal.summary
}

function ChangesList({ proposal }: { proposal: ProposalView }): JSX.Element | null {
  const changes = visibleChanges(proposal.changes)
  if (changes.length === 0) return null
  return (
    <dl className="kv">
      {changes.map((change, index) => (
        <div key={`${change.label}-${index}`} style={{ display: 'contents' }}>
          <dt>{displayLabel(change.label)}</dt>
          <dd>{change.before ? `${change.before} → ${changeValue(change)}` : changeValue(change)}</dd>
        </div>
      ))}
    </dl>
  )
}

/** 风险提示必须看得见：删除后无法恢复、还有多少未归档任务会被一并删除等。 */
function WarningList({ warnings }: { warnings: string[] }): JSX.Element | null {
  if (warnings.length === 0) return null
  return (
    <ul className="card-warnings" data-proposal-warnings>
      {warnings.map((warning, index) => (
        <li key={index}>{warning}</li>
      ))}
    </ul>
  )
}

export function ProposalCard({
  proposal,
  busy = false,
  error = null,
  onConfirm,
  onReject
}: ProposalCardProps): JSX.Element {
  const pending = proposal.status === 'pending'
  const failed = proposal.status === 'failed'
  const stamp = formatStamp(proposal.resolvedAt ?? proposal.createdAt)
  const [phrase, setPhrase] = useState('')
  useEffect(() => {
    setPhrase('')
  }, [proposal.id, proposal.status])

  if (!pending) {
    const resultText = settledText(proposal)
    // 重试失败时 IPC 的错误文案与卡片结果文案通常相同，只展示一处。
    const extraError =
      failed && error && error.trim() && !resultText.includes(error.trim()) ? error : null
    return (
      <div
        className={`card settled${failed ? ' is-failed' : ''}`}
        role="region"
        aria-label={kickerFor(proposal.status)}
        data-proposal-id={proposal.id}
        data-proposal-kind={proposal.kind}
        data-proposal-status={proposal.status}
        data-proposal-failed={failed ? 'true' : 'false'}
      >
        <div className="kicker">{kickerFor(proposal.status)}</div>
        <div className={failed ? 'result is-error' : 'result'} data-proposal-result>
          {resultText}
        </div>
        {/* 已处理的卡片也保留变更明细，方便回溯当时到底改了什么。 */}
        <ChangesList proposal={proposal} />
        {extraError ? (
          <div className="card-error" data-proposal-error>
            {extraError}
          </div>
        ) : null}
        {failed && proposal.retryable ? (
          <div className="card-actions">
            <button
              className="btn btn-primary"
              type="button"
              data-action="retry"
              onClick={() => onConfirm?.(proposal)}
              disabled={busy}
            >
              {busy ? '正在重新校验…' : '重新确认'}
            </button>
          </div>
        ) : null}
        {stamp ? <div className="stamp">{stamp}</div> : null}
      </div>
    )
  }

  const required = proposal.confirmText ?? null
  const phraseOk = !required || phrase.trim() === required

  return (
    <div
      className="card"
      role="region"
      aria-label={`确认${KIND_TITLE[proposal.kind]}`}
      data-proposal-id={proposal.id}
      data-proposal-kind={proposal.kind}
      data-proposal-status={proposal.status}
      data-proposal-card
    >
      <div className="kicker">待确认</div>
      <h2>{KIND_TITLE[proposal.kind]}</h2>
      <ChangesList proposal={proposal} />
      <WarningList warnings={proposal.warnings} />
      {required ? (
        <label className="card-phrase">
          <span>这是不可恢复的操作：请原样输入「{required}」后才能确认。</span>
          <input
            type="text"
            value={phrase}
            placeholder={required}
            disabled={busy}
            data-proposal-phrase
            onChange={(event) => setPhrase(event.target.value)}
          />
        </label>
      ) : null}
      {error ? <div className="card-error">{error}</div> : null}
      <div className="card-actions">
        <button
          className="btn btn-ghost"
          type="button"
          data-action="reject"
          onClick={() => onReject?.(proposal)}
          disabled={busy}
        >
          {busy ? '处理中…' : '取消'}
        </button>
        <button
          className="btn btn-primary"
          type="button"
          data-action="confirm"
          onClick={() => onConfirm?.(proposal, required ? phrase : undefined)}
          disabled={busy || !phraseOk}
        >
          {busy ? '正在写入…' : CONFIRM_LABEL[proposal.kind]}
        </button>
      </div>
    </div>
  )
}

function kickerFor(status: ProposalView['status']): string {
  if (status === 'pending') return '待确认'
  if (status === 'applied') return '已确认'
  if (status === 'rejected' || status === 'cancelled') return '已取消'
  if (status === 'failed') return '未生效'
  return '变更'
}
