import {
  Children,
  isValidElement,
  memo,
  useCallback,
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type JSX,
  type MouseEvent,
  type ReactElement,
  type ReactNode
} from 'react'
import Markdown, { type Components } from 'react-markdown'
import rehypeHighlight from 'rehype-highlight'
import rehypeSanitize, { defaultSchema } from 'rehype-sanitize'
import type { Options as SanitizeOptions } from 'rehype-sanitize'
import remarkGfm from 'remark-gfm'
import type { PluggableList } from 'unified'

interface MarkdownBodyProps {
  text: string
  className?: string
  style?: CSSProperties
  /** 是否给代码块做语法高亮；流式过程中正在生长的代码块可以先关掉，避免反复高亮整块。 */
  highlight?: boolean
  /** 流式正文：在最后一个块级元素后追加呼吸光标。 */
  streaming?: boolean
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

/** 从 React 子树里还原纯文本（高亮后正文会变成 span 数组）。 */
function nodeText(node: ReactNode): string {
  if (typeof node === 'string') return node
  if (typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(nodeText).join('')
  if (isValidElement<{ children?: ReactNode }>(node)) return nodeText(node.props.children)
  return ''
}

/** 复制文本：优先 Clipboard API，失败时退回 execCommand（无焦点窗口等场景）。 */
export async function copyTextToClipboard(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text)
    return true
  } catch {
    // 某些环境（无焦点窗口 / 旧内核）拒绝 Clipboard API，退回 execCommand。
  }
  let area: HTMLTextAreaElement | null = null
  try {
    area = document.createElement('textarea')
    area.value = text
    area.setAttribute('readonly', '')
    area.style.position = 'fixed'
    area.style.opacity = '0'
    document.body.appendChild(area)
    area.select()
    return document.execCommand('copy')
  } catch {
    return false
  } finally {
    area?.remove()
  }
}

/**
 * 代码块外壳：语言标签 + 复制按钮。
 *
 * react-markdown 的 `pre` 组件接收的是 `<code>` 元素；这里原样渲染它，
 * 只在外层补上工具条。高亮插件生成的 span 会完整保留。
 */
const CodeBlock: NonNullable<Components['pre']> = ({ children }) => {
  const [copied, setCopied] = useState(false)
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  const codeElement = Children.toArray(children).find((child) =>
    isValidElement(child)
  ) as ReactElement<{ className?: string; children?: ReactNode }> | undefined
  const className = codeElement?.props.className ?? ''
  const language = /language-([\w+#.-]+)/.exec(className)?.[1] ?? ''
  const text = nodeText(codeElement?.props.children ?? children)

  useEffect(
    () => () => {
      if (timerRef.current) clearTimeout(timerRef.current)
    },
    []
  )

  const handleCopy = useCallback((): void => {
    void copyTextToClipboard(text).then((ok) => {
      if (!ok) return
      setCopied(true)
      if (timerRef.current) clearTimeout(timerRef.current)
      timerRef.current = setTimeout(() => setCopied(false), 1400)
    })
  }, [text])

  return (
    <div className="code-block" data-code-lang={language}>
      <div className="code-block-head">
        <span className="code-block-lang">{language || 'text'}</span>
        <button
          type="button"
          className="code-block-copy"
          onClick={handleCopy}
          aria-label={copied ? '已复制代码' : '复制代码'}
        >
          {copied ? '已复制' : '复制'}
        </button>
      </div>
      <pre>{codeElement ?? children}</pre>
    </div>
  )
}

const markdownComponents: Components = {
  a: MarkdownLink,
  pre: CodeBlock
}

/**
 * 把不可信的 Markdown 渲染成安全的文档片段。
 * 不解析原始 HTML，并经过 rehype-sanitize；链接仅允许 http/https，由系统浏览器打开。
 * 高亮插件排在 sanitize 之后，避免把高亮用的 class 又清掉。
 */
function MarkdownBodyView({
  text,
  className,
  style,
  highlight = true,
  streaming = false
}: MarkdownBodyProps): JSX.Element | null {
  if (!text) return null
  const classes = ['md', streaming ? 'is-streaming' : '', className ?? '']
    .filter(Boolean)
    .join(' ')
  const rehypePlugins: PluggableList = [[rehypeSanitize, sanitizeSchema]]
  if (highlight) {
    rehypePlugins.push([rehypeHighlight, { detect: true, ignoreMissing: true }])
  }
  return (
    <div className={classes} style={style} data-streaming={streaming ? 'true' : undefined}>
      <Markdown
        remarkPlugins={[remarkGfm]}
        rehypePlugins={rehypePlugins}
        components={markdownComponents}
      >
        {text}
      </Markdown>
    </div>
  )
}

/**
 * 历史消息的正文在流式期间不应反复重解析：消息对象没变就跳过渲染。
 * 文本是唯一真正影响输出的字段，其余 props 只在静态页面使用。
 */
export const MarkdownBody = memo(
  MarkdownBodyView,
  (prev, next) =>
    prev.text === next.text &&
    prev.className === next.className &&
    prev.style === next.style &&
    prev.highlight === next.highlight &&
    prev.streaming === next.streaming
)
