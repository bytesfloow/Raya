import type { JSX } from 'react'
import type { ArchiveDetail } from '@shared/organization'

interface ArchiveModalProps {
  detail: ArchiveDetail
  onClose: () => void
}

export function ArchiveModal({ detail, onClose }: ArchiveModalProps): JSX.Element {
  return (
    <div className="proposal-backdrop" data-archive-overlay>
      <section
        className="proposal-modal archive-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="archive-title"
        data-archive-id={detail.id}
        data-archive-task-id={detail.taskId}
      >
        <header className="proposal-header">
          <div className="proposal-kicker">
            <span className="proposal-pulse" aria-hidden="true" />
            归档正文 · Markdown
          </div>
          <h2 id="archive-title">{detail.title}</h2>
          <p>
            {detail.organizationName} · {detail.dispatcherName} → {detail.executorName} ·{' '}
            {detail.createdAt}
          </p>
          <span className="panel-tag proposal-kind">archive</span>
        </header>

        <div className="proposal-body archive-body">
          <div className="proposal-section-label">索引信息</div>
          <div className="archive-meta">
            <span>
              archiveId：<code>{detail.id}</code>
            </span>
            <span>
              taskId：<code>{detail.taskId}</code>
            </span>
            <span>
              文件：<code>{detail.filePath}</code>
            </span>
          </div>
          <pre className="archive-content" data-archive-content>
            {detail.content}
          </pre>
        </div>

        <footer className="proposal-actions">
          <button className="proposal-button is-confirm" type="button" onClick={onClose}>
            关闭
          </button>
        </footer>
      </section>
    </div>
  )
}
