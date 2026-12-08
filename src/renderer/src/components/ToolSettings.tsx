/**
 * 设置页「工具」：按 bot 调整内置工具授权。
 *
 * 默认授权由工具目录按角色计算；这里只写入与默认不同的 bot 级覆盖。
 * 任何改动都会让运行时重建该 bot 的会话，下一条消息按新工具集启动。
 */
import { useCallback, useEffect, useMemo, useState, type JSX } from 'react'
import type {
  ToolAuthorizationBot,
  ToolAuthorizationView,
  ToolCatalogEntry,
  ToolCategory,
  ToolRole
} from '@shared/tools'
import { humanizeIpcError } from '../lib/ipc-error'

const CATEGORY_ORDER: ToolCategory[] = ['common', 'role', 'system', 'uncommon']

const CATEGORY_LABEL: Record<ToolCategory, string> = {
  common: '常用工具',
  role: '角色工具',
  system: '系统设置',
  uncommon: '非常用工具'
}

const CATEGORY_HINT: Record<ToolCategory, string> = {
  common: '默认授权给所有 bot；取消后只影响当前 bot。',
  role: '按角色默认授权，例如 Chief 的任务派发、成员的汇报。',
  system: '默认只授权给系统管家；系统工具只对系统管家开放。',
  uncommon: '默认不授权给任何 bot；需要时在这里手动开启。'
}

const ROLE_LABEL: Record<ToolRole, string> = {
  system: '系统管家',
  chief: 'Chief',
  worker: '成员'
}

function api() {
  return window.raya?.tools ?? null
}

function errorText(error: unknown): string {
  return humanizeIpcError(error) || '操作失败。'
}

function defaultLabel(tool: ToolCatalogEntry): string {
  if (tool.defaultRoles.length === 0) return '默认：不授权给任何 bot'
  return `默认：${tool.defaultRoles.map((role) => ROLE_LABEL[role]).join(' / ')}`
}

function statusOf(grant: { granted: boolean; defaultGranted: boolean; overridden: boolean }): {
  text: string
  className: string
} {
  if (grant.overridden && grant.granted) return { text: '手动授权', className: 'is-warn' }
  if (grant.overridden && !grant.granted) return { text: '已取消', className: 'is-off' }
  if (grant.defaultGranted) return { text: '默认授权', className: 'is-on' }
  return { text: '未授权', className: 'is-off' }
}

export function ToolSettings(): JSX.Element {
  const [view, setView] = useState<ToolAuthorizationView | null>(null)
  const [botId, setBotId] = useState('')
  const [loading, setLoading] = useState(true)
  const [busyToolId, setBusyToolId] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)

  const load = useCallback(async (): Promise<void> => {
    const bridge = api()
    if (!bridge) {
      setError('未检测到工具授权桥接，无法读取工具设置。')
      setLoading(false)
      return
    }
    setLoading(true)
    setError(null)
    try {
      setView(await bridge.getAuthorization())
    } catch (loadError) {
      setError(`读取工具授权失败：${errorText(loadError)}`)
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  useEffect(() => {
    if (!view) return
    if (view.bots.some((bot) => bot.id === botId)) return
    setBotId(view.bots[0]?.id ?? '')
  }, [botId, view])

  const bot = useMemo(
    () => view?.bots.find((item) => item.id === botId) ?? null,
    [botId, view]
  )

  const grantMap = useMemo(() => {
    const map = new Map<string, { granted: boolean; defaultGranted: boolean; overridden: boolean }>()
    if (!view || !bot) return map
    for (const grant of view.grants) {
      if (grant.botId !== bot.id) continue
      map.set(grant.toolId, grant)
    }
    return map
  }, [bot, view])

  const groups = useMemo(() => {
    if (!view || !bot) return []
    return CATEGORY_ORDER.map((category) => ({
      category,
      tools: view.tools.filter(
        (tool) => tool.category === category && tool.allowedRoles.includes(bot.role)
      )
    })).filter((group) => group.tools.length > 0 || group.category === 'uncommon')
  }, [bot, view])

  const botGroups = useMemo(() => {
    const groups = new Map<string, ToolAuthorizationBot[]>()
    for (const item of view?.bots ?? []) {
      const list = groups.get(item.organizationName) ?? []
      list.push(item)
      groups.set(item.organizationName, list)
    }
    return Array.from(groups.entries())
  }, [view])

  const grantedCount = useMemo(
    () => Array.from(grantMap.values()).filter((grant) => grant.granted).length,
    [grantMap]
  )

  const setGrant = async (tool: ToolCatalogEntry, granted: boolean): Promise<void> => {
    if (!bot || busyToolId) return
    const bridge = api()
    if (!bridge) return
    setBusyToolId(tool.id)
    setError(null)
    setNotice(null)
    try {
      setView(await bridge.setGrant(bot.id, tool.id, granted))
      setNotice(
        granted
          ? `已把「${tool.label}」授权给「${bot.name}」，相关会话会重建。`
          : `已取消「${tool.label}」对「${bot.name}」的授权，相关会话会重建。`
      )
    } catch (saveError) {
      setError(`保存「${tool.label}」的授权失败：${errorText(saveError)}`)
    } finally {
      setBusyToolId(null)
    }
  }

  const renderTool = (tool: ToolCatalogEntry): JSX.Element => {
    const grant = grantMap.get(tool.id) ?? {
      granted: false,
      defaultGranted: false,
      overridden: false
    }
    const status = statusOf(grant)
    const busy = busyToolId === tool.id
    const disabled = Boolean(busyToolId)
    return (
      <div
        className={`vault-row tool-row${grant.granted ? ' is-granted' : ''}`}
        key={tool.id}
        data-tool-row={tool.id}
        data-tool-granted={grant.granted ? 'true' : 'false'}
        data-tool-overridden={grant.overridden ? 'true' : 'false'}
      >
        <div className="vault-row-main">
          <div className="vault-name-line">
            <span className="vault-name tool-label">{tool.label}</span>
            <code className="tool-id">{tool.id}</code>
            <span className={`vault-badge ${status.className}`} data-tool-status={status.text}>
              {status.text}
            </span>
            {tool.exposure === 'deferred' ? (
              <span className="vault-badge">按需加载</span>
            ) : null}
          </div>
          <div className="vault-desc">{tool.summary}</div>
          <div className="vault-meta">{defaultLabel(tool)}</div>
        </div>
        <div className="vault-actions tool-row-actions">
          {grant.overridden ? (
            <button
              type="button"
              className="btn btn-ghost"
              data-tool-reset={tool.id}
              disabled={disabled}
              onClick={() => void setGrant(tool, grant.defaultGranted)}
            >
              恢复默认
            </button>
          ) : null}
          <label className="check-row tool-toggle">
            <input
              type="checkbox"
              data-tool-toggle={tool.id}
              checked={grant.granted}
              disabled={disabled}
              onChange={(event) => void setGrant(tool, event.target.checked)}
            />
            <span>{busy ? '保存中…' : grant.granted ? '已授权' : '未授权'}</span>
          </label>
        </div>
      </div>
    )
  }

  return (
    <section className="settings-view tool-settings" data-settings-view="tools">
      <div className="settings-inner vault-inner">
        <h2 className="vault-title">工具</h2>
        <p className="settings-lead">
          工具默认按角色授权；这里的调整只作用于当前 bot。取消常用工具或手动开启非常用工具后，
          对应会话会自动重建。
        </p>
        <p className="settings-hint">
          新增 bot 会自动获得所属角色的默认工具，不需要再手工配置。系统设置工具只对系统管家开放。
        </p>

        {loading ? <p className="settings-hint">正在读取工具授权…</p> : null}

        {error ? (
          <>
            <p className="settings-error" role="status" data-tools-error>
              {error}
            </p>
            <button
              type="button"
              className="btn btn-ghost"
              data-tools-retry
              disabled={loading}
              onClick={() => void load()}
            >
              重试
            </button>
          </>
        ) : null}
        {notice ? (
          <p className="settings-hint" role="status" data-tools-notice>
            {notice}
          </p>
        ) : null}

        {!loading && view && view.bots.length === 0 ? (
          <div className="vault-empty" data-tools-empty>
            <h3>还没有可配置的 bot</h3>
            <p className="settings-lead">先在团队里创建成员，再回来分配工具。</p>
          </div>
        ) : null}

        {bot ? (
          <>
            <div className="tool-bot-bar">
              <label className="set-field tool-bot-field">
                <span>选择 bot</span>
                <select
                  data-tool-bot
                  value={bot.id}
                  disabled={Boolean(busyToolId)}
                  onChange={(event) => {
                    setBotId(event.target.value)
                    setNotice(null)
                    setError(null)
                  }}
                >
                  {botGroups.map(([groupName, bots]) => (
                    <optgroup key={groupName} label={groupName}>
                      {bots.map((item) => (
                        <option key={item.id} value={item.id}>
                          {item.name} · {ROLE_LABEL[item.role]}
                        </option>
                      ))}
                    </optgroup>
                  ))}
                </select>
              </label>
              <div className="tool-bot-summary" data-tool-bot-summary>
                <span>{bot.organizationName}</span>
                <span>{ROLE_LABEL[bot.role]}</span>
                <span>
                  已授权 {grantedCount} / {grantMap.size}
                </span>
              </div>
            </div>

            {groups.map((group) => (
              <div className="tool-group" key={group.category} data-tool-group={group.category}>
                <div className="tool-group-head">
                  <h3 className="skill-group-title">{CATEGORY_LABEL[group.category]}</h3>
                  <span className="vault-count">{group.tools.length} 个</span>
                </div>
                <p className="settings-hint">{CATEGORY_HINT[group.category]}</p>
                {group.tools.length > 0 ? (
                  <div className="vault-list">{group.tools.map(renderTool)}</div>
                ) : (
                  <p className="settings-hint" data-tool-group-empty={group.category}>
                    暂无。以后新增的非常用工具会默认不授权，需要在这里手动开启。
                  </p>
                )}
              </div>
            ))}
          </>
        ) : null}
      </div>
    </section>
  )
}