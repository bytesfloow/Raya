import { useEffect, useMemo, useState, type JSX } from 'react'
import type { AppCatalogEntry } from '@shared/apps'
import type { ChatDebugSnapshot, DebugToolDefinition } from '@shared/debug'
import { formatStamp } from '../lib/format'
import { humanizeIpcError } from '../lib/ipc-error'
import { MarkdownBody } from '../lib/markdown'

interface SessionDebugDialogProps {
  conversationId: string
  onClose: () => void
}

type DebugTab = 'prompt' | 'tools' | 'apps'

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function schemaType(schema: Record<string, unknown>): string {
  const type = schema.type
  if (typeof type === 'string') {
    if (type === 'array') {
      const items = asRecord(schema.items)
      return `array<${items ? schemaType(items) : 'unknown'}>`
    }
    return type
  }
  if (Array.isArray(type)) {
    return type.filter((item): item is string => typeof item === 'string').join(' | ') || '—'
  }
  if (schema.oneOf || schema.anyOf) return '联合类型'
  if (schema.enum) return '枚举'
  return '—'
}

function schemaDescription(schema: Record<string, unknown>): string {
  const description = typeof schema.description === 'string' ? schema.description : ''
  // 「必填 / 可选」已经有独立列，参数说明里不再重复这两个前缀。
  return description.replace(/^(必填|可选)[。：:]\s*/, '')
}

/** 工具参数表：只读 schema.properties / required，复杂结构仍可在完整 JSON 里查看。 */
function ParameterTable({ tool }: { tool: DebugToolDefinition }): JSX.Element {
  const properties = useMemo(() => {
    const schema = asRecord(tool.parameters) ?? {}
    return asRecord(schema.properties) ?? {}
  }, [tool.parameters])
  const required = useMemo(() => {
    const schema = asRecord(tool.parameters) ?? {}
    return new Set(
      Array.isArray(schema.required)
        ? schema.required.filter((item): item is string => typeof item === 'string')
        : []
    )
  }, [tool.parameters])

  const entries = Object.entries(properties)
  if (entries.length === 0) {
    return <p className="debug-empty">这个工具没有声明参数。</p>
  }

  return (
    <div className="debug-param-wrap">
      <table className="debug-params">
        <thead>
          <tr>
            <th>参数</th>
            <th>类型</th>
            <th>必填</th>
            <th>说明</th>
          </tr>
        </thead>
        <tbody>
          {entries.map(([name, raw]) => {
            const schema = asRecord(raw) ?? {}
            return (
              <tr key={name}>
                <td>
                  <code>{name}</code>
                </td>
                <td>{schemaType(schema)}</td>
                <td>{required.has(name) ? '必填' : '可选'}</td>
                <td>{schemaDescription(schema) || '—'}</td>
              </tr>
            )
          })}
        </tbody>
      </table>
    </div>
  )
}

function ToolCard({ tool }: { tool: DebugToolDefinition }): JSX.Element {
  return (
    <article className="debug-tool" data-debug-tool={tool.name}>
      <header className="debug-tool-head">
        <div className="debug-tool-title">
          <span className="debug-tool-label">{tool.label || tool.name}</span>
          <code>{tool.name}</code>
        </div>
        <span className="debug-tool-badge">工具</span>
      </header>
      {tool.description ? <p className="debug-tool-desc">{tool.description}</p> : null}
      <h4>参数</h4>
      <ParameterTable tool={tool} />
      {tool.promptGuidelines && tool.promptGuidelines.length > 0 ? (
        <div className="debug-tool-guidelines">
          <h4>提示补充</h4>
          <ul>
            {tool.promptGuidelines.map((line, index) => (
              <li key={`${index}-${line}`}>{line}</li>
            ))}
          </ul>
        </div>
      ) : null}
      <details className="debug-tool-json">
        <summary>完整 JSON 定义</summary>
        <pre data-debug-tool-schema>{JSON.stringify(tool, null, 2)}</pre>
      </details>
    </article>
  )
}

function AppCard({ app }: { app: AppCatalogEntry }): JSX.Element {
  return (
    <article className="debug-app" data-debug-app={app.id}>
      <header className="debug-app-head">
        <div className="debug-app-title">
          <span className="debug-app-label">{app.name}</span>
          <code>{app.command}</code>
        </div>
        <span className="debug-app-badge">{app.kind === 'builtin' ? '内置' : '自定义'}</span>
      </header>
      {app.description ? <p className="debug-app-desc">{app.description}</p> : null}
      {app.usage ? (
        <p className="debug-app-usage">
          用法：<code>{app.usage}</code>
        </p>
      ) : null}
      {app.guideFile ? (
        <p className="debug-app-usage">
          使用指南：<code>{app.guideFile}</code>
        </p>
      ) : null}
    </article>
  )
}

async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text)
      return true
    }
  } catch {
    // 某些环境禁用 clipboard API，继续尝试兼容路径。
  }
  try {
    const area = document.createElement('textarea')
    area.value = text
    area.style.position = 'fixed'
    area.style.opacity = '0'
    document.body.appendChild(area)
    area.select()
    const ok = document.execCommand('copy')
    area.remove()
    return ok
  } catch {
    return false
  }
}

export function SessionDebugDialog({
  conversationId,
  onClose
}: SessionDebugDialogProps): JSX.Element {
  const [snapshot, setSnapshot] = useState<ChatDebugSnapshot | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [tab, setTab] = useState<DebugTab>('prompt')
  const [copied, setCopied] = useState(false)

  useEffect(() => {
    let active = true
    const api = window.raya?.chat
    if (!api) {
      setLoading(false)
      setError('未检测到会话桥接，无法读取调试信息。')
      return
    }
    setLoading(true)
    setError(null)
    void api
      .getDebugSnapshot(conversationId)
      .then((value) => {
        if (!active) return
        setSnapshot(value)
        setLoading(false)
      })
      .catch((failure: unknown) => {
        if (!active) return
        setError(`读取会话调试信息失败：${humanizeIpcError(failure)}`)
        setLoading(false)
      })
    return () => {
      active = false
    }
  }, [conversationId])

  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return
      // 调试弹窗可能叠在只读任务弹窗上：先关最上层，不要把下面那层一起关掉。
      event.preventDefault()
      event.stopPropagation()
      onClose()
    }
    document.addEventListener('keydown', onKey, true)
    return () => document.removeEventListener('keydown', onKey, true)
  }, [onClose])

  useEffect(() => {
    setCopied(false)
  }, [tab])

  const apps = snapshot?.apps ?? []
  const copyValue = snapshot
    ? tab === 'prompt'
      ? snapshot.systemPrompt
      : tab === 'tools'
        ? JSON.stringify(snapshot.tools, null, 2)
        : JSON.stringify(apps, null, 2)
    : ''

  const handleCopy = async (): Promise<void> => {
    if (!copyValue) return
    setCopied(await copyText(copyValue))
  }

  return (
    <div
      className="debug-backdrop"
      data-debug-backdrop
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose()
      }}
    >
      <section
        className="debug-sheet"
        role="dialog"
        aria-modal="true"
        aria-label="会话调试信息"
        data-debug-dialog
      >
        <header className="debug-head">
          <div>
            <div className="kicker">只读 · 最后一轮实际生效</div>
            <h2>会话调试信息</h2>
            <div className="sub">
              {snapshot
                ? `${formatStamp(snapshot.capturedAt) || snapshot.capturedAt}${snapshot.model ? ` · ${snapshot.model}` : ''}`
                : conversationId}
            </div>
          </div>
          <button
            type="button"
            className="ghost-btn"
            data-debug-close
            autoFocus
            onClick={onClose}
          >
            关闭
          </button>
        </header>

        {loading ? (
          <div className="debug-state" data-debug-loading>
            正在读取最后一轮调试信息…
          </div>
        ) : error ? (
          <div className="debug-state is-error" role="status" data-debug-error>
            {error}
          </div>
        ) : !snapshot ? (
          <div className="debug-state" data-debug-empty>
            这个会话还没有可查看的调试信息。
          </div>
        ) : (
          <>
            <div className="debug-tabs" role="tablist" aria-label="调试信息分类">
              <button
                type="button"
                role="tab"
                aria-selected={tab === 'prompt'}
                className={`debug-tab${tab === 'prompt' ? ' active' : ''}`}
                data-debug-tab="prompt"
                onClick={() => setTab('prompt')}
              >
                系统提示词
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={tab === 'tools'}
                className={`debug-tab${tab === 'tools' ? ' active' : ''}`}
                data-debug-tab="tools"
                onClick={() => setTab('tools')}
              >
                工具定义 <span>{snapshot.tools.length}</span>
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={tab === 'apps'}
                className={`debug-tab${tab === 'apps' ? ' active' : ''}`}
                data-debug-tab="apps"
                onClick={() => setTab('apps')}
              >
                工具包 <span>{apps.length}</span>
              </button>
            </div>

            <div className="debug-body" role="tabpanel">
              {tab === 'prompt' ? (
                <div className="debug-prompt" data-debug-prompt>
                  {snapshot.systemPrompt.trim() ? (
                    <MarkdownBody text={snapshot.systemPrompt} />
                  ) : (
                    <div className="debug-empty">这一轮没有系统提示词。</div>
                  )}
                </div>
              ) : tab === 'tools' ? (
                snapshot.tools.length === 0 ? (
                  <div className="debug-empty" data-debug-tools-empty>
                    这一轮没有激活工具。
                  </div>
                ) : (
                  <div className="debug-tools" data-debug-tools>
                    {snapshot.tools.map((tool) => (
                      <ToolCard key={tool.name} tool={tool} />
                    ))}
                  </div>
                )
              ) : apps.length === 0 ? (
                <div className="debug-empty" data-debug-apps-empty>
                  这一轮没有启用任何工具包。
                </div>
              ) : (
                <div className="debug-apps" data-debug-apps>
                  {apps.map((app) => (
                    <AppCard key={app.id} app={app} />
                  ))}
                </div>
              )}
            </div>

            <footer className="debug-foot">
              <span>只读查看，不包含密钥；内容为最后一轮实际使用的版本。</span>
              <button type="button" className="ghost-btn" data-debug-copy onClick={() => void handleCopy()}>
                {copied
                  ? '已复制'
                  : tab === 'prompt'
                    ? '复制提示词'
                    : tab === 'tools'
                      ? '复制工具 JSON'
                      : '复制工具包 JSON'}
              </button>
            </footer>
          </>
        )}
      </section>
    </div>
  )
}
