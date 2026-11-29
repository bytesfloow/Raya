import type { JSX } from 'react'
import type { ArchiveDetail } from '@shared/organization'
import { formatArchiveWhen } from '../lib/format'
import { MarkdownBody } from '../lib/markdown'

interface ArchiveViewProps {
  detail: ArchiveDetail
  onBack: () => void
  kicker?: string
}

interface Section {
  title: string | null
  kind: 'paragraph' | 'quote' | 'heading'
  text: string
}

const META_LINE =
  /^(组织|团队|派发者|执行者|任务状态|创建时间|归档时间|归档人|任务会话|archiveId|taskId|文件)[：:]/

function shouldSkipLine(line: string): boolean {
  const trimmed = line.trim()
  if (!trimmed) return false
  if (trimmed.startsWith('任务会话：') || trimmed.startsWith('任务会话:')) return true
  if (/task:task-/.test(trimmed)) return true
  if (META_LINE.test(trimmed)) return true
  if (/^[-*]\s+/.test(trimmed) && META_LINE.test(trimmed.replace(/^[-*]\s+/, ''))) return true
  if (/任务状态/.test(trimmed) && /归档/.test(trimmed)) return true
  return false
}

function cleanLine(line: string): string {
  return line.replace(/task:task-[a-z0-9-]+/gi, '').trimEnd()
}

function parseSections(content: string): Section[] {
  const lines = content.replace(/\r\n/g, '\n').split('\n')
  const sections: Section[] = []
  let heading: string | null = null
  let buffer: string[] = []

  const flush = (): void => {
    const text = buffer.join('\n').trim()
    buffer = []
    if (!text) return
    sections.push({ title: heading, kind: 'paragraph', text })
  }

  let skippedTitle = false
  for (const raw of lines) {
    const line = raw
    const trimmed = line.trim()
    if (!skippedTitle && trimmed.startsWith('# ')) {
      skippedTitle = true
      continue
    }
    if (/^##\s+/.test(trimmed)) {
      flush()
      heading = trimmed.replace(/^##\s+/, '').trim()
      continue
    }
    if (shouldSkipLine(line)) continue
    buffer.push(cleanLine(line))
  }
  flush()
  return sections
}

function sectionLabel(title: string | null): string | null {
  if (!title) return null
  if (title === '任务会话记录' || title === '派发 / 汇报 / 归档事件' || title === '归档备注') {
    return title === '任务会话记录' || title === '派发 / 汇报 / 归档事件' ? '记录' : title
  }
  if (title.startsWith('结论')) return '结论'
  return title
}

export function ArchiveView({ detail, onBack, kicker = '归档' }: ArchiveViewProps): JSX.Element {
  const sections = parseSections(detail.content)
  const when = formatArchiveWhen(detail.createdAt)
  const byline = [detail.executorName, detail.organizationName, when].filter(Boolean).join('  ·  ')

  return (
    <div className="archive" data-archive-id={detail.id} data-archive-task-id={detail.taskId}>
      <div className="arch-head">
        <button className="back" type="button" onClick={onBack} data-archive-back>
          ← 返回对话
        </button>
      </div>
      <div className="arch-body">
        <article className="doc">
          <div className="kicker">{kicker}</div>
          <h1>{detail.title}</h1>
          <div className="byline">{byline}</div>
          <div className="prose" data-archive-content>
            {sections.length === 0 ? (
              <p>{detail.summary || '这份归档没有正文。'}</p>
            ) : (
              sections.map((section, index) => {
                const label = sectionLabel(section.title)
                const isConclusion = label === '结论'
                return (
                  <section key={`${label ?? 'body'}-${index}`}>
                    {label ? <h2>{label}</h2> : null}
                    {isConclusion ? (
                      <blockquote>
                        <MarkdownBody text={section.text} />
                      </blockquote>
                    ) : (
                      <MarkdownBody text={section.text} />
                    )}
                  </section>
                )
              })
            )}
          </div>
        </article>
      </div>
    </div>
  )
}
