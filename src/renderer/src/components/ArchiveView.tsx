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

/**
 * 归档正文开头的元信息行：团队、幕僚长、成员、状态、轮次与时间，
 * 正文里已由页头展示，这里跳过。
 */
const META_LINE =
  /^(组织|团队|幕僚长|执行者|成员|会话状态|完成轮次|创建时间|关闭时间|归档时间|归档人|关闭人|会话|archiveId|sessionId|文件)[^：:]*[：:]/

function shouldSkipLine(line: string): boolean {
  const trimmed = line.trim()
  if (!trimmed) return false
  if (trimmed.startsWith('会话：') || trimmed.startsWith('会话:')) return true
  if (/session-[0-9a-z-]+/i.test(trimmed)) return true
  if (META_LINE.test(trimmed)) return true
  if (/^[-*]\s+/.test(trimmed) && META_LINE.test(trimmed.replace(/^[-*]\s+/, ''))) return true
  return false
}

function cleanLine(line: string): string {
  return line.replace(/session-[0-9a-z-]+/gi, '').trimEnd()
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
  // 会话记录与会话事件合到同一节：同一件事既在消息里、又在事件里写了一遍。
  if (title === '会话记录' || title === '会话事件') return '记录'
  if (title.startsWith('结论')) return '结论'
  return title
}

/** 把一段正文拆成段落块（空行分隔）。 */
function splitBlocks(text: string): string[] {
  return text
    .split(/\n\s*\n/)
    .map((block) => block.trim())
    .filter(Boolean)
}

/**
 * 段落去重用的归一化键：归档正文里同一条内容会出现两次
 * （会话记录里的消息 + 事件列表里的「[汇报] 时间戳：同一段文字」），
 * 去掉小标题 / 列表符号 / 事件标签 / 时间戳之后应当得到同一个键。
 */
function blockKey(text: string): string {
  return text
    .replace(/^#{1,6}\s+.*$/gm, '')
    .replace(/^\s*[-*]\s+/gm, '')
    .replace(/^\s*\[[^\]]+\]\s*/gm, '')
    .replace(/\d{4}-\d{2}-\d{2}[T ][\d:.]+Z?/g, '')
    .replace(/^\s*[：:]\s*/gm, '')
    .replace(/\s+/g, ' ')
    .trim()
}

/**
 * 归档正文里的时间戳来自 Markdown / 事件记录，原样是 ISO（2026-12-01T16:56:48.033Z）。
 * 页头用本地化日期，正文也必须一致；只改展示，不改归档文件本身。
 */
const ISO_TIMESTAMP = /\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z\b/g

function localizeTimestamps(text: string): string {
  return text.replace(ISO_TIMESTAMP, (iso) => formatArchiveWhen(iso))
}

/** 每类分节只保留一个，并在合并后的正文里去掉重复段落。 */
function mergeSections(sections: Section[]): Section[] {
  const merged: Section[] = []
  const seen = new Set<string>()
  for (const section of sections) {
    const label = sectionLabel(section.title)
    const kept: string[] = []
    for (const block of splitBlocks(section.text)) {
      const key = blockKey(block)
      if (key) {
        if (seen.has(key)) continue
        seen.add(key)
      }
      kept.push(block)
    }
    if (kept.length === 0) continue
    const text = kept.join('\n\n')
    const existing = merged.findIndex((item) => sectionLabel(item.title) === label)
    if (existing === -1) merged.push({ ...section, text })
    else merged[existing] = { ...merged[existing], text: `${merged[existing].text}\n\n${text}` }
  }
  return merged
}

export function ArchiveView({ detail, onBack, kicker = '归档' }: ArchiveViewProps): JSX.Element {
  const sections = mergeSections(parseSections(detail.content))
  const when = formatArchiveWhen(detail.createdAt)
  const byline = [detail.memberName, detail.chiefName, detail.organizationName, when]
    .filter(Boolean)
    .join('  ·  ')

  return (
    <div className="archive" data-archive-id={detail.id} data-archive-session-id={detail.sessionId}>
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
                const text = localizeTimestamps(section.text)
                return (
                  <section key={`${label ?? 'body'}-${index}`}>
                    {label ? <h2>{label}</h2> : null}
                    {isConclusion ? (
                      <blockquote>
                        <MarkdownBody text={text} />
                      </blockquote>
                    ) : (
                      <MarkdownBody text={text} />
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
