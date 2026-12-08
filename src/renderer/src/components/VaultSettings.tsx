import { useCallback, useEffect, useMemo, useState, type JSX } from 'react'
import type { OrganizationSnapshot } from '@shared/organization'
import {
  VAULT_NAME_PATTERN,
  type VaultEntryView,
  type VaultGrant,
  type VaultView
} from '@shared/vault'
import { formatStamp } from '../lib/format'
import { humanizeIpcError } from '../lib/ipc-error'

interface VaultSettingsProps {
  snapshot: OrganizationSnapshot | null
}

type Mode = 'list' | 'create' | 'edit'

interface VaultFormState {
  name: string
  description: string
  value: string
  enabled: boolean
  grants: VaultGrant[]
  multiline: boolean
}

interface GrantGroup {
  key: string
  label: string
  /** 团队授权用的 id；系统管家 / 未分配成员组没有团队级授权。 */
  organizationId: string | null
  bots: Array<{ id: string; name: string; title: string }>
}

const EMPTY_FORM: VaultFormState = {
  name: '',
  description: '',
  value: '',
  enabled: true,
  grants: [],
  multiline: false
}

function api() {
  return window.raya?.vault ?? null
}

function errorText(error: unknown): string {
  return humanizeIpcError(error) || '操作失败。'
}

function sameGrant(a: VaultGrant, b: VaultGrant): boolean {
  if (a.type === 'all' || b.type === 'all') return a.type === b.type
  return a.type === b.type && a.id === b.id
}

function hasGrant(grants: VaultGrant[], grant: VaultGrant): boolean {
  return grants.some((item) => sameGrant(item, grant))
}

function setGrant(grants: VaultGrant[], grant: VaultGrant, checked: boolean): VaultGrant[] {
  const without = grants.filter((item) => !sameGrant(item, grant))
  return checked ? [...without, grant] : without
}

export function VaultSettings({ snapshot }: VaultSettingsProps): JSX.Element {
  const [view, setView] = useState<VaultView | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [mode, setMode] = useState<Mode>('list')
  const [editingId, setEditingId] = useState<string | null>(null)
  const [form, setForm] = useState<VaultFormState>(EMPTY_FORM)
  const [formError, setFormError] = useState<string | null>(null)
  const [showValue, setShowValue] = useState(false)
  const [deleteTarget, setDeleteTarget] = useState<VaultEntryView | null>(null)
  const [resetOpen, setResetOpen] = useState(false)

  const load = useCallback(async (): Promise<void> => {
    const bridge = api()
    if (!bridge) {
      setError('未检测到保险库桥接，无法读取条目。')
      setLoading(false)
      return
    }
    setLoading(true)
    setError(null)
    try {
      setView(await bridge.list())
    } catch (loadError) {
      setError(`读取保险库失败：${errorText(loadError)}`)
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  // 设置页有自己的 Esc 关闭逻辑；保险库的表单 / 确认框先截住 Esc。
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape' || event.repeat) return
      if (deleteTarget) {
        event.preventDefault()
        event.stopImmediatePropagation()
        if (!busy) setDeleteTarget(null)
        return
      }
      if (resetOpen) {
        event.preventDefault()
        event.stopImmediatePropagation()
        if (!busy) setResetOpen(false)
        return
      }
      if (mode !== 'list') {
        event.preventDefault()
        event.stopImmediatePropagation()
        if (!busy) cancelForm()
      }
    }
    document.addEventListener('keydown', onKeyDown, true)
    return () => document.removeEventListener('keydown', onKeyDown, true)
  }, [busy, deleteTarget, mode, resetOpen])

  const groups = useMemo<GrantGroup[]>(() => {
    const list: GrantGroup[] = []
    if (snapshot?.mainBot) {
      list.push({
        key: 'system',
        label: '系统',
        organizationId: null,
        bots: [
          {
            id: snapshot.mainBot.id,
            name: snapshot.mainBot.name,
            title: snapshot.mainBot.title
          }
        ]
      })
    }
    for (const organization of snapshot?.organizations ?? []) {
      if (organization.isSystem) continue
      list.push({
        key: organization.id,
        label: organization.name,
        organizationId: organization.id,
        bots: organization.bots.map((bot) => ({
          id: bot.id,
          name: bot.isChief && bot.name !== 'Chief' ? `Chief · ${bot.name}` : bot.name,
          title: bot.title
        }))
      })
    }
    if (snapshot?.unassignedBots?.length) {
      list.push({
        key: 'unassigned',
        label: '未分配成员',
        organizationId: null,
        bots: snapshot.unassignedBots.map((bot) => ({
          id: bot.id,
          name: bot.name,
          title: bot.title
        }))
      })
    }
    return list
  }, [snapshot])

  const botNames = useMemo(() => {
    const map = new Map<string, string>()
    for (const group of groups) {
      for (const bot of group.bots) map.set(bot.id, bot.name)
    }
    return map
  }, [groups])

  const orgNames = useMemo(() => {
    const map = new Map<string, string>()
    for (const group of groups) {
      if (group.organizationId) map.set(group.organizationId, group.label)
    }
    return map
  }, [groups])

  const grantSummary = useCallback(
    (grants: VaultGrant[]): string => {
      if (grants.some((grant) => grant.type === 'all')) return '所有成员'
      const parts: string[] = []
      for (const grant of grants) {
        if (grant.type === 'organization') {
          parts.push(`团队「${orgNames.get(grant.id) ?? '已删除团队'}」`)
          continue
        }
        if (grant.type === 'bot') {
          parts.push(botNames.get(grant.id) ?? '已删除成员')
        }
      }
      if (parts.length === 0) return '未授权任何成员'
      if (parts.length <= 2) return `已授权：${parts.join('、')}`
      return `已授权：${parts.slice(0, 2).join('、')} 等 ${parts.length} 项`
    },
    [botNames, orgNames]
  )

  const editing = view?.entries.find((entry) => entry.id === editingId) ?? null

  const startCreate = (): void => {
    setForm({ ...EMPTY_FORM })
    setEditingId(null)
    setError(null)
    setFormError(null)
    setShowValue(false)
    setNotice(null)
    setMode('create')
  }

  const startEdit = (entry: VaultEntryView): void => {
    setForm({
      name: entry.name,
      description: entry.description,
      value: '',
      enabled: entry.enabled,
      grants: entry.grants.map((grant) => ({ ...grant })),
      multiline: false
    })
    setEditingId(entry.id)
    setError(null)
    setFormError(null)
    setShowValue(false)
    setNotice(null)
    setMode('edit')
  }

  const cancelForm = (): void => {
    setMode('list')
    setEditingId(null)
    setForm({ ...EMPTY_FORM })
    setFormError(null)
    setShowValue(false)
  }

  const save = async (): Promise<void> => {
    const bridge = api()
    if (!bridge || busy) return
    const name = form.name.trim().toUpperCase()
    if (mode === 'create' && !VAULT_NAME_PATTERN.test(name)) {
      setFormError('引用名只能使用大写字母、数字和下划线，必须以字母开头，长度不超过 64。')
      return
    }
    if (mode === 'create' && form.value.length === 0) {
      setFormError('密钥值不能为空。')
      return
    }
    setBusy(true)
    setFormError(null)
    setError(null)
    setNotice(null)
    try {
      if (mode === 'create') {
        setView(
          await bridge.create({
            name,
            description: form.description.trim(),
            value: form.value,
            grants: form.grants,
            enabled: form.enabled
          })
        )
        setNotice(`已创建「${name}」。`)
      } else if (editing) {
        setView(
          await bridge.update({
            id: editing.id,
            description: form.description.trim(),
            grants: form.grants,
            enabled: form.enabled,
            ...(form.value.length > 0 ? { value: form.value } : {})
          })
        )
        setNotice(`已更新「${editing.name}」。`)
      }
      cancelForm()
    } catch (saveError) {
      setFormError(errorText(saveError))
    } finally {
      setBusy(false)
    }
  }

  const confirmDelete = async (): Promise<void> => {
    const bridge = api()
    if (!bridge || !deleteTarget || busy) return
    setBusy(true)
    setError(null)
    setNotice(null)
    try {
      setView(await bridge.remove(deleteTarget.id))
      setNotice(`已删除「${deleteTarget.name}」。`)
      setDeleteTarget(null)
      if (editingId === deleteTarget.id) cancelForm()
    } catch (deleteError) {
      setError(`删除失败：${errorText(deleteError)}`)
    } finally {
      setBusy(false)
    }
  }

  const toggleEnabled = async (entry: VaultEntryView): Promise<void> => {
    const bridge = api()
    if (!bridge || busy) return
    setBusy(true)
    setError(null)
    setNotice(null)
    try {
      setView(await bridge.setEnabled(entry.id, !entry.enabled))
      setNotice(entry.enabled ? `已停用「${entry.name}」。` : `已启用「${entry.name}」。`)
    } catch (toggleError) {
      setError(`修改状态失败：${errorText(toggleError)}`)
    } finally {
      setBusy(false)
    }
  }

  const copyReference = async (name: string): Promise<void> => {
    const reference = `{{vault:${name}}}`
    const fallbackCopy = (): boolean => {
      try {
        const area = document.createElement('textarea')
        area.value = reference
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
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(reference)
      } else if (!fallbackCopy()) {
        throw new Error('剪贴板不可用。')
      }
      setNotice(`已复制 ${reference}，可以粘贴到对话里。`)
      setError(null)
    } catch (copyError) {
      if (fallbackCopy()) {
        setNotice(`已复制 ${reference}，可以粘贴到对话里。`)
        setError(null)
        return
      }
      setError(`复制失败，请手动输入 ${reference}。${errorText(copyError)}`)
    }
  }

  const confirmReset = async (): Promise<void> => {
    const bridge = api()
    if (!bridge || busy) return
    setBusy(true)
    setError(null)
    setNotice(null)
    try {
      setView(await bridge.reset())
      setResetOpen(false)
      cancelForm()
      setNotice('保险库已清空，可以重新录入条目。')
    } catch (resetError) {
      setError(`清空保险库失败：${errorText(resetError)}`)
    } finally {
      setBusy(false)
    }
  }

  const renderGrantEditor = (): JSX.Element => {
    const allChecked = form.grants.some((grant) => grant.type === 'all')
    const update = (next: VaultGrant[]): void => {
      setForm((current) => ({ ...current, grants: next }))
    }
    return (
      <div className="vault-grants" data-vault-grants>
        <label className="check-row vault-grant-all">
          <input
            type="checkbox"
            data-vault-grant-all
            checked={allChecked}
            onChange={(event) => update(event.target.checked ? [{ type: 'all' }] : [])}
          />
          <span>所有成员（含以后新增的成员）</span>
        </label>
        <div className={`vault-grant-groups${allChecked ? ' is-disabled' : ''}`}>
          {groups.length === 0 ? (
            <p className="settings-hint">还没有可授权的成员。可以先在系统管家对话里创建团队和成员。</p>
          ) : null}
          {groups.map((group) => {
            const teamChecked = group.organizationId
              ? hasGrant(form.grants, {
                  type: 'organization',
                  id: group.organizationId
                })
              : false
            return (
              <div className="vault-grant-group" key={group.key}>
                {group.organizationId ? (
                  <label className="check-row vault-grant-team">
                    <input
                      type="checkbox"
                      data-vault-grant-org={group.organizationId}
                      disabled={allChecked}
                      checked={teamChecked}
                      onChange={(event) =>
                        update(
                          setGrant(
                            form.grants,
                            { type: 'organization', id: group.organizationId! },
                            event.target.checked
                          )
                        )
                      }
                    />
                    <span>{group.label} · 整个团队</span>
                  </label>
                ) : (
                  <div className="vault-grant-team is-static">{group.label}</div>
                )}
                <div className="vault-grant-members">
                  {group.bots.map((bot) => {
                    const checked = hasGrant(form.grants, {
                      type: 'bot',
                      id: bot.id
                    })
                    return (
                      <label className="check-row" key={bot.id}>
                        <input
                          type="checkbox"
                          data-vault-grant-bot={bot.id}
                          disabled={allChecked}
                          checked={checked}
                          onChange={(event) =>
                            update(
                              setGrant(
                                form.grants,
                                { type: 'bot', id: bot.id },
                                event.target.checked
                              )
                            )
                          }
                        />
                        <span title={bot.title}>{bot.name}</span>
                      </label>
                    )
                  })}
                </div>
              </div>
            )
          })}
        </div>
      </div>
    )
  }

  const renderList = (): JSX.Element => {
    const entries = view?.entries ?? []
    return (
      <>
        {entries.length === 0 ? (
          <div className="vault-empty" data-vault-empty>
            <h3>还没有保险库条目</h3>
            <button
              type="button"
              className="btn btn-primary"
              data-vault-create
              onClick={startCreate}
            >
              添加第一个条目
            </button>
          </div>
        ) : (
          <>
            <div className="vault-toolbar">
              <span className="vault-count">共 {entries.length} 个条目</span>
              <button
                type="button"
                className="btn btn-primary"
                data-vault-create
                onClick={startCreate}
              >
                新建条目
              </button>
            </div>
            <div className="vault-list" data-vault-list>
            {entries.map((entry) => (
              <div className="vault-row" key={entry.id} data-vault-row={entry.id}>
                <div className="vault-row-main">
                  <div className="vault-name-line">
                    <span className="vault-name" data-vault-entry-name>
                      {entry.name}
                    </span>
                    {entry.enabled ? (
                      <span className="vault-badge is-on">已启用</span>
                    ) : (
                      <span className="vault-badge is-off">已停用</span>
                    )}
                  </div>
                  {entry.description ? (
                    <div className="vault-desc">{entry.description}</div>
                  ) : null}
                  <div className="vault-meta">
                    {grantSummary(entry.grants)}
                    {' · '}
                    最近使用{' '}
                    {entry.lastUsedAt
                      ? `${formatStamp(entry.lastUsedAt)}${
                          entry.lastUsedByBotId
                            ? ` · ${botNames.get(entry.lastUsedByBotId) ?? '已删除成员'}`
                            : ''
                        }`
                      : '尚未使用'}
                  </div>
                </div>
                <div className="vault-actions">
                  <button
                    type="button"
                    className="btn btn-ghost"
                    data-vault-copy={entry.name}
                    onClick={() => void copyReference(entry.name)}
                  >
                    复制引用
                  </button>
                  <button
                    type="button"
                    className="btn btn-ghost"
                    data-vault-toggle={entry.id}
                    disabled={busy}
                    onClick={() => void toggleEnabled(entry)}
                  >
                    {entry.enabled ? '停用' : '启用'}
                  </button>
                  <button
                    type="button"
                    className="btn btn-ghost"
                    data-vault-edit={entry.id}
                    onClick={() => startEdit(entry)}
                  >
                    编辑
                  </button>
                  <button
                    type="button"
                    className="btn btn-text-danger"
                    data-vault-delete={entry.id}
                    onClick={() => {
                      setError(null)
                      setDeleteTarget(entry)
                    }}
                  >
                    删除
                  </button>
                </div>
              </div>
            ))}
            </div>
          </>
        )}
      </>
    )
  }

  const renderForm = (): JSX.Element => {
    const creating = mode === 'create'
    return (
      <form
        className="vault-form"
        data-vault-form={mode}
        onSubmit={(event) => {
          event.preventDefault()
          void save()
        }}
      >
        <div className="vault-form-head">
          <h3>{creating ? '新建保险库条目' : `编辑「${editing?.name ?? ''}」`}</h3>
          <button type="button" className="btn btn-ghost" onClick={cancelForm}>
            返回列表
          </button>
        </div>

        <div className="set-section">
          <label className="set-field">
            <span className="set-field-label">
              引用名
              <span
                className="setting-info"
                tabIndex={0}
                aria-label="引用名说明"
                aria-describedby="vault-name-help"
              >
                i
                <span className="setting-info-tip" id="vault-name-help" role="tooltip">
                  智能体通过这个名称引用条目，创建后不可修改。名称和用途会提供给被授权的智能体，
                  不要在这里写密钥。
                </span>
              </span>
            </span>
            <input
              data-vault-name
              value={form.name}
              readOnly={!creating}
              autoFocus={creating}
              spellCheck={false}
              maxLength={64}
              placeholder="例如 GITHUB_TOKEN"
              onChange={(event) =>
                setForm((current) => ({
                  ...current,
                  name: event.target.value.toUpperCase()
                }))
              }
            />
          </label>
        </div>

        <label className="set-field">
          <span>用途说明</span>
          <textarea
            data-vault-description
            value={form.description}
            maxLength={500}
            rows={2}
            placeholder="这个凭据用来做什么、可以用在哪些服务；不要写密钥本身"
            onChange={(event) =>
              setForm((current) => ({ ...current, description: event.target.value }))
            }
          />
        </label>

        <div className="set-section">
          <label className="set-field">
            <span className="set-field-label">
              {creating ? '密钥值' : '替换密钥值'}
              <span
                className="setting-info"
                tabIndex={0}
                aria-label="密钥值说明"
                aria-describedby="vault-value-help"
              >
                i
                <span className="setting-info-tip" id="vault-value-help" role="tooltip">
                  值只保存在本机加密文件里，保存后不再展示。少于 6 个字符的密钥无法可靠打码，
                  建议使用足够长的随机值。
                </span>
              </span>
            </span>
            {form.multiline ? (
              <textarea
                data-vault-value
                value={form.value}
                rows={4}
                spellCheck={false}
                autoComplete="off"
                placeholder={
                  creating ? '粘贴密码 / API Key / 令牌' : '留空表示保持原值；填写则替换'
                }
                onChange={(event) =>
                  setForm((current) => ({ ...current, value: event.target.value }))
                }
              />
            ) : (
              <input
                data-vault-value
                type={showValue ? 'text' : 'password'}
                value={form.value}
                spellCheck={false}
                autoComplete="off"
                placeholder={
                  creating ? '粘贴密码 / API Key / 令牌' : '留空表示保持原值；填写则替换'
                }
                onChange={(event) =>
                  setForm((current) => ({ ...current, value: event.target.value }))
                }
              />
            )}
          </label>
          <div className="vault-value-actions">
            <button
              type="button"
              className="btn btn-ghost"
              data-vault-reveal
              onClick={() => setShowValue((current) => !current)}
              disabled={form.multiline}
            >
              {showValue ? '隐藏输入' : '显示输入'}
            </button>
            <label className="check-row vault-multiline">
              <input
                type="checkbox"
                checked={form.multiline}
                onChange={(event) => {
                  setForm((current) => ({
                    ...current,
                    multiline: event.target.checked
                  }))
                  setShowValue(false)
                }}
              />
              <span>多行文本（证书 / 私钥）</span>
            </label>
          </div>
        </div>

        <div className="set-section">
          <h3 className="vault-section-title">
            授权范围
            <span
              className="setting-info"
              tabIndex={0}
              aria-label="授权范围说明"
              aria-describedby="vault-grant-help"
            >
              i
              <span className="setting-info-tip" id="vault-grant-help" role="tooltip">
                {form.grants.some((grant) => grant.type === 'all')
                  ? '所有成员都可以使用。新增成员会自动获得授权。'
                  : '只授权给确实需要这个凭据的成员；撤销后下一次工具调用就会失效。'}
              </span>
            </span>
          </h3>
          {renderGrantEditor()}
        </div>

        <label className="check-row vault-enabled-row">
          <input
            type="checkbox"
            data-vault-enabled
            checked={form.enabled}
            onChange={(event) =>
              setForm((current) => ({ ...current, enabled: event.target.checked }))
            }
          />
          <span>启用（被授权的成员可以在对话中使用）</span>
        </label>

        {formError ? (
          <p className="settings-error" role="status" data-vault-form-error>
            {formError}
          </p>
        ) : null}

        <div className="set-actions">
          <button
            type="button"
            className="btn btn-ghost"
            data-vault-cancel
            disabled={busy}
            onClick={cancelForm}
          >
            取消
          </button>
          <button
            type="submit"
            className="btn btn-primary"
            data-vault-save
            disabled={busy || (creating && (!form.name.trim() || !form.value))}
          >
            {busy ? '正在保存…' : '保存'}
          </button>
        </div>
      </form>
    )
  }

  return (
    <section className="settings-view" data-settings-view="vault">
      <div className="settings-inner vault-inner">
        <h2 className="vault-title">
          <span>保险库</span>
          <span
            className="setting-info"
            tabIndex={0}
            aria-label="保险库说明"
            aria-describedby="vault-help"
          >
            i
            <span className="setting-info-tip" id="vault-help" role="tooltip">
              存放密码、API Key 和令牌。智能体只能按名称引用，拿不到明文；值由主进程按授权注入，
              工具输出会统一打码。保险库只能在这里管理，也不要在对话里直接粘贴密钥。
            </span>
          </span>
        </h2>

        {error ? (
          <p className="settings-error" role="status" data-vault-error>
            {error}
          </p>
        ) : null}
        {notice ? (
          <p className="settings-hint" role="status" data-vault-notice>
            {notice}
          </p>
        ) : null}

        {view?.error ? (
          <div className="vault-load-error" data-vault-load-error>
            <p className="settings-error" role="status">
              {view.error}
            </p>
            <button
              type="button"
              className="btn btn-text-danger"
              data-vault-reset
              onClick={() => {
                setError(null)
                setResetOpen(true)
              }}
            >
              清空保险库后重新开始
            </button>
          </div>
        ) : null}

        {loading ? (
          <p className="settings-hint" data-vault-loading>
            正在读取保险库…
          </p>
        ) : view?.error ? null : mode === 'list' ? (
          renderList()
        ) : (
          renderForm()
        )}
      </div>

      {deleteTarget ? (
        <div className="compose-backdrop" data-settings-backdrop>
          <section
            className="compose-sheet confirm-sheet settings-confirm"
            role="dialog"
            aria-modal="true"
            data-vault-delete-confirm
          >
            <h2>删除「{deleteTarget.name}」？</h2>
            <p className="lead">
              密钥值、授权关系和最近使用记录都会一起删除，无法恢复。已经授权过的成员下一次
              工具调用将无法再使用这个条目。
            </p>
            {error ? (
              <p className="settings-error" role="status">
                {error}
              </p>
            ) : null}
            <div className="compose-actions">
              <button
                type="button"
                className="btn btn-ghost"
                disabled={busy}
                onClick={() => setDeleteTarget(null)}
              >
                取消
              </button>
              <button
                type="button"
                className="btn btn-danger"
                data-vault-delete-ok
                disabled={busy}
                onClick={() => void confirmDelete()}
              >
                {busy ? '正在删除…' : '删除'}
              </button>
            </div>
          </section>
        </div>
      ) : null}

      {resetOpen ? (
        <div className="compose-backdrop" data-settings-backdrop>
          <section
            className="compose-sheet confirm-sheet settings-confirm"
            role="dialog"
            aria-modal="true"
            data-vault-reset-confirm
          >
            <h2>清空保险库？</h2>
            <p className="lead">
              所有条目、密钥和授权都会被删除，无法恢复。只有在保险库文件无法解密或损坏时
              才需要这样做。
            </p>
            {error ? (
              <p className="settings-error" role="status">
                {error}
              </p>
            ) : null}
            <div className="compose-actions">
              <button
                type="button"
                className="btn btn-ghost"
                disabled={busy}
                onClick={() => setResetOpen(false)}
              >
                取消
              </button>
              <button
                type="button"
                className="btn btn-danger"
                data-vault-reset-ok
                disabled={busy}
                onClick={() => void confirmReset()}
              >
                {busy ? '正在清空…' : '清空保险库'}
              </button>
            </div>
          </section>
        </div>
      ) : null}
    </section>
  )
}
