import type { JSX } from 'react'
import type { SessionStatus, SessionView } from '@shared/organization'
import { formatStamp } from '../lib/format'

interface SessionListProps {
  sessions: SessionView[]
  /** 打开只读会话弹窗。 */
  onOpenSession: (session: SessionView) => void
  /** 手动关闭仍开启的会话（幕僚长忘记关闭时的兜底）。 */
  onCloseSession: (session: SessionView) => void
  /** 正在关闭中的会话 id；用于禁用按钮。 */
  closingSessionId: string | null
  /** 打开该会话的归档正文。 */
  onOpenArchive: (session: SessionView) => void
}

const STATUS_TEXT: Record<SessionStatus, string> = {
  open: '开启',
  closed: '已关闭',
  failed: '失败'
}

/**
 * 成员会话列表：标题、成员、幕僚长、状态、轮次与创建 / 关闭时间。
 * 数据来自快照的 sessions，与工作区无关。
 */
export function SessionList({
  sessions,
  onOpenSession,
  onCloseSession,
  closingSessionId,
  onOpenArchive
}: SessionListProps): JSX.Element {
  if (sessions.length === 0) {
    return (
      <div className="session-empty" data-session-empty>
        这个团队还没有会话。
      </div>
    )
  }

  return (
    <div className="session-list" data-session-list>
      {sessions.map((session) => (
        <div className="session-row" key={session.id} data-session-row={session.id}>
          <button
            type="button"
            className="text"
            data-session-open={session.id}
            onClick={() => onOpenSession(session)}
          >
            <span className="row1">
              <span className="title">{session.title}</span>
              <span className={`session-state is-${session.status}`}>
                {STATUS_TEXT[session.status]}
              </span>
            </span>
            <span className="row2">
              <span className="member">{session.memberName}</span>
              <span className="sep">·</span>
              <span className="chief">{session.chiefName}</span>
              <span className="sep">·</span>
              <span className="rounds">{session.rounds} 轮</span>
            </span>
            <span className="row3">
              <span className="time">创建 {formatStamp(session.createdAt)}</span>
              {session.closedAt ? (
                <span className="time">关闭 {formatStamp(session.closedAt)}</span>
              ) : null}
            </span>
          </button>
          <span className="session-actions">
            {session.status === 'open' ? (
              <button
                type="button"
                className="ghost-btn"
                data-session-close={session.id}
                disabled={closingSessionId === session.id}
                onClick={() => onCloseSession(session)}
              >
                {closingSessionId === session.id ? '关闭中…' : '关闭会话'}
              </button>
            ) : null}
            {session.status === 'closed' && session.archiveId ? (
              <button
                type="button"
                className="ghost-btn"
                data-session-archive={session.id}
                onClick={() => onOpenArchive(session)}
              >
                归档
              </button>
            ) : null}
          </span>
        </div>
      ))}
    </div>
  )
}
