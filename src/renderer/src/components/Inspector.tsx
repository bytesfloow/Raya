import { useState, type JSX } from 'react'
import type { AppInfo, RuntimeHealth } from '@shared/ipc'
import type { OrganizationSnapshot, ProposalStatus } from '@shared/organization'
import { formatClock, RUNTIME_STATUS_TEXT } from '../lib/format'

interface InspectorProps {
  health: RuntimeHealth
  appInfo: AppInfo | null
  snapshot: OrganizationSnapshot | null
  onCheckHealth: () => Promise<void>
}

type CheckState = 'done' | 'pending' | 'error'

const STATUS_TEXT: Record<ProposalStatus, string> = {
  pending: '待确认',
  applied: '已生效',
  rejected: '已拒绝',
  failed: '执行失败',
  cancelled: '已取消'
}

export function Inspector({
  health,
  appInfo,
  snapshot,
  onCheckHealth
}: InspectorProps): JSX.Element {
  const [checking, setChecking] = useState(false)
  const isReady = health.status === 'ready'

  const runtimeCheckState: CheckState = isReady
    ? 'done'
    : health.status === 'error' || health.status === 'stopped'
      ? 'error'
      : 'pending'

  const handleCheck = async (): Promise<void> => {
    setChecking(true)
    try {
      await onCheckHealth()
    } finally {
      setChecking(false)
    }
  }

  const storageReady = snapshot?.storage.status === 'ready'
  const pendingCount = snapshot?.pendingProposals.length ?? 0
  const recent = snapshot?.recentProposals.slice(0, 3) ?? []

  return (
    <aside className="inspector" aria-label="运行概览">
      <div className="inspector-scroll">
        <section className="inspector-panel runtime-panel">
          <div className="panel-heading">
            <span>后台运行时</span>
            <span className="panel-tag">utilityProcess</span>
          </div>

          <div className={`runtime-hero status-${health.status}`}>
            <span className="runtime-orb" aria-hidden="true">
              <span />
            </span>
            <div className="runtime-hero-copy">
              <strong>{RUNTIME_STATUS_TEXT[health.status]}</strong>
              <p>{health.detail}</p>
            </div>
          </div>

          <div className="metric-grid">
            <div className="metric">
              <span>进程 PID</span>
              <strong>{health.pid ?? '—'}</strong>
            </div>
            <div className="metric">
              <span>往返延迟</span>
              <strong>{health.latencyMs === null ? '—' : `${health.latencyMs} ms`}</strong>
            </div>
            <div className="metric">
              <span>通过次数</span>
              <strong>{health.checkCount}</strong>
            </div>
            <div className="metric">
              <span>最近检查</span>
              <strong>{formatClock(health.lastCheckedAt)}</strong>
            </div>
          </div>

          <div className="method-note">
            <span>检查方式</span>
            <code>握手 → ping / pong</code>
          </div>

          <button className="check-button" type="button" onClick={handleCheck} disabled={checking}>
            <span className={`refresh-icon${checking ? ' is-spinning' : ''}`} aria-hidden="true">
              ↻
            </span>
            {checking ? '正在执行健康检查…' : '重新执行健康检查'}
          </button>
        </section>

        <section className="inspector-panel">
          <div className="panel-heading">
            <span>组织与会话</span>
            <span className="panel-tag">Main bot</span>
          </div>
          <ul className="checklist">
            <li data-state={snapshot ? 'done' : runtimeCheckState}>
              <span className="check-icon" aria-hidden="true">
                {snapshot ? '✓' : runtimeCheckState === 'error' ? '!' : '·'}
              </span>
              <span>组织数据已加载</span>
              <em>{snapshot ? `${snapshot.organizations.length} 个组织` : '等待中'}</em>
            </li>
            <li data-state={snapshot ? 'done' : 'pending'}>
              <span className="check-icon" aria-hidden="true">
                {snapshot ? '✓' : '·'}
              </span>
              <span>当前组织</span>
              <em>
                {snapshot?.organizations.find((org) => org.id === snapshot.currentOrganizationId)
                  ?.name ?? '—'}
              </em>
            </li>
            <li data-state={pendingCount > 0 ? 'pending' : 'done'}>
              <span className="check-icon" aria-hidden="true">
                {pendingCount > 0 ? '·' : '✓'}
              </span>
              <span>待确认变更</span>
              <em data-pending-count={pendingCount}>{pendingCount} 项</em>
            </li>
            <li data-state={runtimeCheckState}>
              <span className="check-icon" aria-hidden="true">
                {runtimeCheckState === 'done' ? '✓' : runtimeCheckState === 'error' ? '!' : '·'}
              </span>
              <span>运行时 ping / pong</span>
              <em>{isReady ? `${health.checkCount} 次` : '等待中'}</em>
            </li>
          </ul>
        </section>

        <section className="inspector-panel storage-panel">
          <div className="panel-heading">
            <span>持久化</span>
            <span className="panel-tag">node:sqlite</span>
          </div>
          <div className="storage-row" data-storage-status={snapshot?.storage.status ?? 'pending'}>
            <span className="storage-icon" aria-hidden="true">
              ◫
            </span>
            <div>
              <strong>{storageReady ? 'SQLite 已连接' : 'SQLite 状态未知'}</strong>
              <p>
                {snapshot?.storage.message ??
                  '组织、bot 与派发关系将在 runtime 启动后写入 SQLite。'}
              </p>
              {snapshot?.storage.databasePath ? (
                <code className="storage-path">{snapshot.storage.databasePath}</code>
              ) : null}
            </div>
          </div>
        </section>

        {recent.length > 0 ? (
          <section className="inspector-panel">
            <div className="panel-heading">
              <span>最近变更</span>
              <span className="panel-tag">确认结果</span>
            </div>
            <ul className="recent-proposal-list">
              {recent.map((proposal) => (
                <li key={proposal.id} data-proposal-status={proposal.status}>
                  <span className={`recent-status is-${proposal.status}`}>
                    {STATUS_TEXT[proposal.status]}
                  </span>
                  <span className="recent-title">{proposal.title}</span>
                  <span className="recent-result">{proposal.resultText ?? ''}</span>
                </li>
              ))}
            </ul>
          </section>
        ) : null}

        <div className="inspector-footnote">
          <span>Raya {appInfo?.version ?? '0.1.0'}</span>
          <span className="footnote-separator">·</span>
          <span>Electron {appInfo?.electronVersion ?? '—'}</span>
        </div>
      </div>
    </aside>
  )
}
