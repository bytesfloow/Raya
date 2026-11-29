import type { CSSProperties, JSX, MouseEvent, ReactNode } from 'react'
import Markdown from 'react-markdown'
import rehypeSanitize, { defaultSchema } from 'rehype-sanitize'
import type { Options as SanitizeOptions } from 'rehype-sanitize'
import remarkGfm from 'remark-gfm'

interface MarkdownBodyProps {
  text: string
  className?: string
  style?: CSSProperties
}

const BLOCKED_TAGS = new Set([
  'img',
  'iframe',
  'object',
  'embed',
  'video',
  'audio',
  'source',
  'script',
  'style',
  'form',
  'input'
])

/** 只保留常见文档标签，去掉图片、媒体和表单，避免远程加载或可执行内容。 */
const sanitizeSchema: SanitizeOptions = {
  ...defaultSchema,
  tagNames: (defaultSchema.tagNames ?? []).filter((tag) => !BLOCKED_TAGS.has(tag)),
  protocols: {
    ...defaultSchema.protocols,
    href: ['http', 'https']
  }
}

export function isSafeHttpUrl(href: string): boolean {
  try {
    const url = new URL(href)
    return url.protocol === 'https:' || url.protocol === 'http:'
  } catch {
    return false
  }
}

function MarkdownLink({
  href,
  children
}: {
  href?: string
  children?: ReactNode
}): JSX.Element {
  const safe = href && isSafeHttpUrl(href) ? href : null
  if (!safe) {
    return <span>{children}</span>
  }

  const handleClick = (event: MouseEvent<HTMLAnchorElement>): void => {
    event.preventDefault()
    event.stopPropagation()
    void window.raya.app.openExternal(safe).catch(() => undefined)
  }

  return (
    <a href={safe} target="_blank" rel="noopener noreferrer" onClick={handleClick}>
      {children}
    </a>
  )
}

/**
 * 把不可信的 Markdown 渲染成安全的文档片段。
 * 不解析原始 HTML，并经过 rehype-sanitize；链接仅允许 http/https，由系统浏览器打开。
 */
export function MarkdownBody({ text, className, style }: MarkdownBodyProps): JSX.Element | null {
  if (!text) return null
  const classes = className ? `md ${className}` : 'md'
  return (
    <div className={classes} style={style}>
      <Markdown
        remarkPlugins={[remarkGfm]}
        rehypePlugins={[[rehypeSanitize, sanitizeSchema]]}
        components={{ a: MarkdownLink }}
      >
        {text}
      </Markdown>
    </div>
  )
}
