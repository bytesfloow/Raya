import type { JSX } from 'react'
import type { WorkspaceFileResult } from '@shared/workspace'
import { MarkdownBody } from '../lib/markdown'

interface WorkspaceFileViewProps {
  detail: WorkspaceFileResult
  onBack: () => void
}

function isMarkdownPath(filePath: string): boolean {
  return /\.(md|markdown)$/i.test(filePath)
}

export function WorkspaceFileView({ detail, onBack }: WorkspaceFileViewProps): JSX.Element {
  const useMarkdown = isMarkdownPath(detail.path)

  return (
    <div
      className="archive workspace-file"
      data-workspace-task-id={detail.taskId}
      data-workspace-file={detail.path}
    >
      <div className="arch-head">
        <button className="back" type="button" onClick={onBack} data-workspace-back>
          ← 返回对话
        </button>
      </div>
      <div className="arch-body">
        <article className="doc">
          <div className="kicker">工作区</div>
          <h1>{detail.path}</h1>
          <div className="byline">
            {detail.taskTitle}  ·  {detail.lineCount} 行
          </div>
          <div className="prose" data-workspace-content>
            {useMarkdown ? (
              <MarkdownBody text={detail.content} />
            ) : (
              <pre className="workspace-file-pre">
                <code>{detail.content}</code>
              </pre>
            )}
          </div>
        </article>
      </div>
    </div>
  )
}
