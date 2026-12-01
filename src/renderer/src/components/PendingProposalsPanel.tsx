import { useState, type JSX } from 'react'
import {
  MAIN_CONVERSATION_ID,
  isChiefConversationId,
  isTaskConversationId
} from '@shared/chat'
import { APP_DEV_CONVERSATION_ID } from '@shared/apps'
import type { ProposalView } from '@shared/organization'

interface PendingProposalsPanelProps {
  proposals: ProposalView[]
  busy: Record<string, boolean>
  errors: Record<string, string>
  /** 该提案的会话当前能否在界面上打开；打不开时仍可在本列表里直接确认 / 取消。 */
  canOpen: (proposal: ProposalView) => boolean
  onOpen: (proposal: ProposalView) => void
  onConfirm: (proposal: ProposalView) => void
  onReject: (proposal: ProposalView) => void
}

function locationLabel(conversationId: string): string {
  if (conversationId === MAIN_CONVERSATION_ID) return 'Main bot'
  if (conversationId === APP_DEV_CONVERSATION_ID) return '应用开发'
  if (isChiefConversationId(conversationId)) return '团队 Chief'
  if (isTaskConversationId(conversationId)) return '成员会话'
  return '确认面板'
}

/**
 * 全局待确认入口（NEW-A）。
 *
 * 确认卡片此前只渲染在「发起提案的那条会话」里：提案落在后台委派任务会话时，
 * 用户界面上没有任何卡片，也无法进入那条会话，于是所有变更被一张看不见的卡锁死。
 * 这里把所有 pending 无条件列出来，确认 / 取消直接走同一条 IPC；
 * 即使某条会话本身打不开，用户也能在这里把它处理掉。
 */
export function PendingProposalsPanel({
  proposals,
  busy,
  errors,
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
          <span className="nav-sub">{expanded ? '点击收起' : '点击展开处理'}</span>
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
                  <span className="pending-panel-where">
                    {locationLabel(proposal.conversationId)}
                  </span>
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