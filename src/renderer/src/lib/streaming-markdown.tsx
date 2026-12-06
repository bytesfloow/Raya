import { memo, useMemo, type JSX } from 'react'
import { MarkdownBody } from './markdown'

interface StreamingMarkdownProps {
  text: string
  /** 是否仍在流式生成；影响最后一块的高亮与光标。 */
  streaming: boolean
  className?: string
  /** 末尾呼吸光标；思考过程等辅助区域可以不显示。 */
  caret?: boolean
}

function firstMeaningfulLine(lines: string[]): string {
  for (const line of lines) {
    const trimmed = line.trim()
    if (trimmed) return trimmed
  }
  return ''
}

/**
 * 把 Markdown 按块边界切开，供流式渲染逐块缓存。
 *
 * 只在「空行 + 下一个非空行不再是同一结构」处切：
 * - 代码围栏内部不切（未闭合的围栏会一直延续到最后）；
 * - 列表 / 引用 / 缩进续行之间的空行不切，避免编号重新开始或引用断层。
 *
 * 返回的每一块都可以独立交给 react-markdown 解析；拼接后的视觉效果与整段解析一致。
 */
export function splitMarkdownBlocks(text: string): string[] {
  if (!text) return []
  const lines = text.split('\n')
  const blocks: string[] = []
  let current: string[] = []
  let fence: { char: string; length: number } | null = null

  const flush = (): void => {
    if (current.length === 0) return
    while (current.length > 1 && current[current.length - 1].trim() === '') current.pop()
    if (current.length > 0) blocks.push(current.join('\n'))
    current = []
  }

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]
    const trimmed = line.trim()
    const fenceMatch = /^(`{3,}|~{3,})/.exec(trimmed)

    if (fence) {
      current.push(line)
      if (
        fenceMatch &&
        fenceMatch[1][0] === fence.char &&
        fenceMatch[1].length >= fence.length
      ) {
        fence = null
      }
      continue
    }

    if (fenceMatch) {
      fence = { char: fenceMatch[1][0], length: fenceMatch[1].length }
      current.push(line)
      continue
    }

    if (trimmed === '') {
      let next = index + 1
      while (next < lines.length && lines[next].trim() === '') next += 1
      const nextLine = next < lines.length ? lines[next] : null
      const start = firstMeaningfulLine(current)
      const inList = /^([-*+]|\d+[.)])\s+/.test(start)
      const inQuote = /^>/.test(start)
      const keepsList =
        inList && nextLine !== null && /^([-*+]|\d+[.)])\s+/.test(nextLine.trim())
      const keepsQuote = inQuote && nextLine !== null && /^>/.test(nextLine.trim())
      const keepsIndent = nextLine !== null && /^\s{2,}\S/.test(nextLine)
      if (nextLine !== null && (keepsList || keepsQuote || keepsIndent)) {
        current.push(line)
        continue
      }
      flush()
      continue
    }

    current.push(line)
  }

  flush()
  return blocks
}

/**
 * 流式尾部修复：模型还没写完的 `**粗体` / `` `行内代码 `` 如果直接渲染，
 * 会露出半截标记；这里在显示层把标记补全（不改模型原文）。
 * 代码围栏块整体跳过，避免把代码内容当成 Markdown 标记处理。
 */
export function healStreamingInline(text: string): string {
  if (!text) return text
  if (/^\s*(```|~~~)/.test(text)) return text

  let healed = text

  // 行内代码：找到最后一个未闭合的反引号串，补上等长结尾。
  let openTicks = 0
  for (let index = 0; index < healed.length; ) {
    if (healed[index] !== '`') {
      index += 1
      continue
    }
    let end = index
    while (end < healed.length && healed[end] === '`') end += 1
    const run = end - index
    if (openTicks === 0) openTicks = run
    else if (run === openTicks) openTicks = 0
    index = end
  }
  if (openTicks > 0) healed += '`'.repeat(openTicks)

  // 粗体：忽略行内代码后，未配对的 ** 在末尾补一个。
  const withoutCode = healed.replace(/`[^`\n]*`/g, '')
  const strongMarkers = (withoutCode.match(/(^|[^\\])\*\*/g) ?? []).length
  if (strongMarkers % 2 === 1) healed += '**'

  return healed
}

interface BlockProps {
  text: string
  highlight: boolean
  caret: boolean
}

/**
 * 已经稳定的块只解析一次。流式期间每帧只有最后一块在变，
 * 其余块命中 memo，长回复也不会随字数线性变卡。
 */
const MarkdownBlock = memo(
  function MarkdownBlock({ text, highlight, caret }: BlockProps): JSX.Element {
    return <MarkdownBody text={text} highlight={highlight} streaming={caret} />
  },
  (prev, next) =>
    prev.text === next.text && prev.highlight === next.highlight && prev.caret === next.caret
)

/**
 * 流式正文：按块增量解析 + 只在最后一块追加光标。
 * 流式结束后由调用方切回完整的 MarkdownBody（一次性高亮整段）。
 */
export function StreamingMarkdown({
  text,
  streaming,
  className,
  caret = true
}: StreamingMarkdownProps): JSX.Element {
  const blocks = useMemo(() => {
    const parts = splitMarkdownBlocks(text)
    // 只有正在生长的尾块需要修复未闭合标记；已稳定的块保持原样。
    if (streaming && parts.length > 0) {
      parts[parts.length - 1] = healStreamingInline(parts[parts.length - 1])
    }
    return parts
  }, [text, streaming])
  const classes = className ? `md-stream ${className}` : 'md-stream'

  return (
    <div className={classes} data-streaming={streaming ? 'true' : undefined}>
      {blocks.map((block, index) => {
        const isLast = index === blocks.length - 1
        return (
          <MarkdownBlock
            key={index}
            text={block}
            // 正在生长的最后一块可能是未闭合代码围栏：先关掉高亮，
            // 等它稳定（新块出现）或流式结束后一次性高亮。
            highlight={!streaming || !isLast}
            caret={streaming && isLast && caret}
          />
        )
      })}
    </div>
  )
}
