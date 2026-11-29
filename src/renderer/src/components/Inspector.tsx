import { useState, type JSX } from 'react'
import type { AppInfo, RuntimeHealth } from '@shared/ipc'
import type {
  ArchiveView,
  OrganizationSnapshot,
  ProposalStatus,
  TaskStatus,
  TaskView
} from '@shared/organization'
import { formatClock, RUNTIME_STATUS_TEXT } from '../lib/format'

interface InspectorProps {
  health: RuntimeHealth
  appInfo: AppInfo | null
  snapshot: OrganizationSnapshot | null
  onCheckHealth: () => Promise<void>
  onOpenTask: (task: TaskView) => void
  onArchiveTask: (task: TaskView) => void
  onViewArchive: (archive: ArchiveView) => void
  archiveLoadingId: string | null
  taskBusy: boolean
}

type CheckState = 'done' | 'pending' | 'error'

const TASK_STATUS_TEXT: Record<TaskStatus, string> = {
  dispatched: '已派发',
  working: '执行中',
  reported: '已汇报',
  failed: '失败',
  archived: '已归档'
}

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
  onCheckHealth,
  onOpenTask,
  onArchiveTask,
  onViewArchive,
  archiveLoadingId,
  taskBusy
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
  const currentOrganizationId = snapshot?.currentOrganizationId ?? null
  const currentTasks =
    snapshot?.tasks.filter((task) => task.organizationId === currentOrganizationId) ?? []
  const currentArchives =
    snapshot?.archives.filter((archive) => archive.organizationId === currentOrganizationId) ??
    []
  const archiveReminderCount = currentTasks.filter((task) => task.archiveReminder).length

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
            <span>团队与会话</span>
            <span className="panel-tag">Main bot</span>
          </div>
          <ul className="checklist">
            <li data-state={snapshot ? 'done' : runtimeCheckState}>
              <span className="check-icon" aria-hidden="true">
                {snapshot ? '✓' : runtimeCheckState === 'error' ? '!' : '·'}
              </span>
              <span>团队数据已加载</span>
              <em>{snapshot ? `${snapshot.organizations.length} 个团队` : '等待中'}</em>
            </li>
            <li data-state={snapshot ? 'done' : 'pending'}>
              <span className="check-icon" aria-hidden="true">
                {snapshot ? '✓' : '·'}
              </span>
              <span>当前团队</span>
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
                  '团队与 bot 将在 runtime 启动后写入 SQLite。'}
              </p>
              {snapshot?.storage.databasePath ? (
                <code className="storage-path">{snapshot.storage.databasePath}</code>
              ) : null}
            </div>
          </div>
        </section>

        <section className="inspector-panel task-panel" data-task-panel>
          <div className="panel-heading">
            <span>任务与归档</span>
            <span className="panel-tag">dispatch</span>
          </div>

          <div className="task-summary">
            <span>{currentTasks.length} 个任务</span>
            <span className={archiveReminderCount > 0 ? 'task-reminder is-active' : 'task-reminder'}>
              {archiveReminderCount > 0 ? `${archiveReminderCount} 个待归档提醒` : '暂无待归档提醒'}
            </span>
          </div>

          {currentTasks.length === 0 ? (
            <p className="task-empty">还没有任务。向 Chief 提出工作目标，或在角色席位点「新任务」。</p>
          ) : (
            <div className="task-list">
              {currentTasks.slice(0, 7).map((task) => {
                const archive = task.archiveId
                  ? snapshot?.archives.find((item) => item.id === task.archiveId) ?? null
                  : null
                return (
                  <div
                    className={`task-row is-${task.status}`}
                    key={task.id}
                    data-task-id={task.id}
                    data-task-status={task.status}
                    data-task-dispatcher={task.dispatcherName}
                    data-task-executor={task.executorName}
                  >
                    <div className="task-row-title">
                      <span>{task.title}</span>
                      <span className={`task-status is-${task.status}`}>
                        {TASK_STATUS_TEXT[task.status]}
                      </span>
                    </div>
                    <div className="task-row-meta">
                      {task.dispatcherName} → {task.executorName} · {task.organizationName}
                    </div>
                    {task.archiveReminder ? (
                      <div className="task-row-reminder">已汇报，等待派发者决定是否归档</div>
                    ) : null}
                    <div className="task-row-actions">
                      {task.canOpen ? (
                        <button type="button" onClick={() => onOpenTask(task)}>
                          打开任务
                        </button>
                      ) : (
                        <span className="task-row-locked">
                          由「{task.dispatcherName}」开启，用户不可进入
                        </span>
                      )}
                      {task.canArchiveByUser ? (
                        <button
                          type="button"
                          onClick={() => onArchiveTask(task)}
                          disabled={taskBusy}
                          data-action="archive-task"
                        >
                          归档
                        </button>
                      ) : task.status !== 'archived' ? (
                        <span className="task-row-locked">归档由派发者决定</span>
                      ) : null}
                      {archive ? (
                        <button
                          type="button"
                          onClick={() => onViewArchive(archive)}
                          disabled={archiveLoadingId === archive.id}
                          data-action="view-archive"
                        >
                          {archiveLoadingId === archive.id ? '读取中…' : '查看归档'}
                        </button>
                      ) : null}
                    </div>
                  </div>
                )
              })}
            </div>
          )}
        </section>

        {currentArchives.length > 0 ? (
          <section className="inspector-panel archive-panel" data-archive-panel>
            <div className="panel-heading">
              <span>归档索引</span>
              <span className="panel-tag">markdown</span>
            </div>
            <div className="archive-index-list">
              {currentArchives.slice(0, 5).map((archive) => (
                <button
                  type="button"
                  key={archive.id}
                  data-archive-id={archive.id}
                  data-archive-task-id={archive.taskId}
                  onClick={() => onViewArchive(archive)}
                  disabled={archiveLoadingId === archive.id}
                >
                  <span className="archive-index-title">{archive.title}</span>
                  <span className="archive-index-meta">
                    {archive.dispatcherName} → {archive.executorName} ·{' '}
                    {archive.createdAt.slice(0, 19).replace('T', ' ')}
                  </span>
                </button>
              ))}
            </div>
          </section>
        ) : null}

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
