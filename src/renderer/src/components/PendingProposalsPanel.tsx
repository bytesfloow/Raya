import { useState, type JSX } from 'react'
import type { ProposalView } from '@shared/organization'

interface PendingProposalsPanelProps {
  proposals: ProposalView[]
  busy: Record<string, boolean>
  errors: Record<string, string>
  /** 这条提案所属会话 / 团队的可读归属（由侧栏根据快照解析）。 */
  locationOf: (proposal: ProposalView) => string
  /** 该提案的会话当前能否在界面上打开；打不开时仍可在本列表里直接确认 / 取消。 */
  canOpen: (proposal: ProposalView) => boolean
  onOpen: (proposal: ProposalView) => void
  onConfirm: (proposal: ProposalView) => void
  onReject: (proposal: ProposalView) => void
}

/**
 * 跨会话的待确认索引。
 *
 * 卡片本身各自渲染在自己的会话窗口里（每条会话最多一张），这里只是索引：
 * 列出所有会话的 pending、归属会话 / 团队，并给出跳转与就地处理的入口。
 * 它不是唯一入口：在会话里同样可以直接确认 / 取消。
 */
export function PendingProposalsPanel({
  proposals,
  busy,
  errors,
  locationOf,
  canOpen,
  onOpen,
  onConfirm,
  onReject
}: PendingProposalsPanelProps): JSX.Element | null {
  const [expanded, setExpanded] = useState(true)
  if (proposals.length === 0) return null

  return (
    <div className="pending-panel" data-pending-panel data-pending-count={proposals.length}>
      <button
        type="button"
        className="nav-item pending-panel-head"
        data-pending-panel-toggle
        aria-expanded={expanded ? 'true' : 'false'}
        onClick={() => setExpanded((current) => !current)}
      >
        <span className="label">
          <span>待确认变更</span>
          <span className="nav-sub">{expanded ? '跨会话索引 · 点击收起' : '跨会话索引 · 点击展开'}</span>
        </span>
        <span className="pending-count" aria-label={`${proposals.length} 项待确认`}>
          {proposals.length}
        </span>
        <span className="pending-dot" />
      </button>
      {expanded ? (
        <ul className="pending-panel-list" aria-label="待确认的变更">
          {proposals.map((proposal) => {
            const isBusy = Boolean(busy[proposal.id])
            const error = errors[proposal.id] ?? null
            const openable = canOpen(proposal)
            return (
              <li
                key={proposal.id}
                className="pending-panel-item"
                data-pending-item={proposal.id}
                data-pending-kind={proposal.kind}
                data-pending-conversation={proposal.conversationId}
              >
                <div className="pending-panel-meta">
                  <span className="pending-panel-title" title={proposal.title}>
                    {proposal.title}
                  </span>
                  <span className="pending-panel-where">{locationOf(proposal)}</span>
                </div>
                {error ? (
                  <div className="pending-panel-error" data-pending-error>
                    {error}
                  </div>
                ) : null}
                <div className="pending-panel-actions">
                  {openable ? (
                    <button
                      type="button"
                      className="btn btn-ghost pending-panel-open"
                      data-pending-open
                      disabled={isBusy}
                      onClick={() => onOpen(proposal)}
                    >
                      去处理
                    </button>
                  ) : null}
                  <button
                    type="button"
                    className="btn btn-ghost"
                    data-pending-reject
                    disabled={isBusy}
                    onClick={() => onReject(proposal)}
                  >
                    取消
                  </button>
                  <button
                    type="button"
                    className="btn btn-primary"
                    data-pending-confirm
                    disabled={isBusy}
                    onClick={() => onConfirm(proposal)}
                  >
                    {isBusy ? '处理中…' : '确认'}
                  </button>
                </div>
              </li>
            )
          })}
        </ul>
      ) : null}
    </div>
  )
}