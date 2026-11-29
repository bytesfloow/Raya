import type { JSX } from 'react'
import type { ProposalView } from '@shared/organization'

interface ProposalModalProps {
  proposal: ProposalView
  pendingCount: number
  busy: boolean
  error: string | null
  onConfirm: () => void
  onReject: () => void
}

const KIND_LABEL: Record<ProposalView['kind'], string> = {
  create_bot: '创建 Bot',
  update_bot: '修改 Bot',
  delete_bot: '删除 Bot',
  create_organization: '创建团队',
  update_organization: '修改团队',
  move_member: '移动成员',
  copy_member: '复制成员',
  delete_member: '删除成员',
  copy_organization: '复制团队',
  delete_organization: '删除团队',
  model_settings: '模型设置',
  grant_app: '开通应用',
  revoke_app: '移除应用',
  create_app: '新建应用',
  update_app: '更新应用'
}

function formatValue(value: string | null | undefined): string {
  if (value === undefined || value === null || value === '') return '—'
  return value
}

export function ProposalModal({
  proposal,
  pendingCount,
  busy,
  error,
  onConfirm,
  onReject
}: ProposalModalProps): JSX.Element {
  return (
    <div className="proposal-backdrop" data-proposal-overlay>
      <section
        className="proposal-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="proposal-title"
        data-proposal-id={proposal.id}
        data-proposal-kind={proposal.kind}
        data-proposal-status={proposal.status}
      >
        <header className="proposal-header">
          <div className="proposal-kicker">
            <span className="proposal-pulse" aria-hidden="true" />
            需要你确认
            {pendingCount > 1 ? <span className="proposal-count">还有 {pendingCount - 1} 项</span> : null}
          </div>
          <h2 id="proposal-title">{proposal.title}</h2>
          <p>{proposal.summary}</p>
          <span className="panel-tag proposal-kind">{KIND_LABEL[proposal.kind]}</span>
        </header>

        <div className="proposal-body">
          <div className="proposal-section-label">变更内容</div>
          <div className="proposal-change-list">
            {proposal.changes.map((change, index) => (
              <div className="proposal-change" key={`${change.label}-${index}`}>
                <span className="proposal-change-label">{change.label}</span>
                <div className="proposal-change-values">
                  {change.before !== undefined && change.before !== null ? (
                    <>
                      <span className="proposal-before">{formatValue(change.before)}</span>
                      <span className="proposal-arrow" aria-hidden="true">
                        →
                      </span>
                    </>
                  ) : null}
                  <span className="proposal-after">{formatValue(change.after)}</span>
                </div>
              </div>
            ))}
          </div>

          {proposal.warnings.length > 0 ? (
            <ul className="proposal-warnings">
              {proposal.warnings.map((warning) => (
                <li key={warning}>{warning}</li>
              ))}
            </ul>
          ) : null}

          <div className="proposal-note">
            只有点击「确认生效」后才会写入本地 SQLite。点击「拒绝」不会修改任何数据，
            Main bot 会收到你的拒绝结果。
          </div>

          {error ? (
            <div className="system-notice is-error proposal-error" data-role="system" data-status="error">
              <span className="system-notice-icon" aria-hidden="true">
                !
              </span>
              <span>{error}</span>
            </div>
          ) : null}
        </div>

        <footer className="proposal-actions">
          <button
            className="proposal-button is-reject"
            type="button"
            data-action="reject"
            onClick={onReject}
            disabled={busy}
          >
            {busy ? '处理中…' : '拒绝'}
          </button>
          <button
            className="proposal-button is-confirm"
            type="button"
            data-action="confirm"
            onClick={onConfirm}
            disabled={busy}
          >
            {busy ? '正在写入…' : '确认生效'}
          </button>
        </footer>
      </section>
    </div>
  )
}
