import { useEffect, useMemo, useRef, useState, type JSX } from 'react'
import { APP_DEV_BOT_INITIALS, type AppAdminView, type AppGrantView } from '@shared/apps'
import type { ModelBlockInfo, ModelSettingsOperation } from '@shared/model-settings'
import type { ModelCatalogView, ModelSettingsView } from '@shared/model-settings'
import type { OrganizationSnapshot } from '@shared/organization'
import { decodeModelRef, encodeModelRef, type KeyDraft } from '../lib/model-settings'

type Category = 'providers' | 'models' | 'apps'
type ProviderView = 'empty' | 'list' | 'add' | 'edit'

interface AddForm {
  providerId: string
  keyText: string
  preselected: string[]
}

interface SettingsPageProps {
  catalog: ModelCatalogView | null
  settings: ModelSettingsView | null
  snapshot: OrganizationSnapshot | null
  busy: boolean
  error: string | null
  /** 密钥草稿由 App 持有：返回列表、切换分类都不丢，只有「关闭设置」才询问。 */
  keyDrafts: Record<string, KeyDraft>
  keyLeaveOpen: boolean
  onKeyDraftChange: (providerId: string, text: string | null) => void
  onApplyOperation: (operation: ModelSettingsOperation) => Promise<boolean>
  onCheckBlock: (
    kind: 'uncheck' | 'remove',
    providerId: string,
    modelId?: string
  ) => Promise<ModelBlockInfo | null>
  /** 关闭「密钥有未保存的更改」确认，留在设置里。 */
  onCancelKeyLeave: () => void
  /** 与「关闭设置」共用同一条离开路径（含未保存密钥确认）。 */
  onRequestClose: () => void
}

function summaryOf(names: string[]): string {
  if (!names.length) return '尚未预选模型'
  if (names.length <= 3) return `预选 ${names.join('、')}`
  return `已预选 ${names.length} 个模型：${names.slice(0, 2).join('、')} 等`
}

/** 自定义应用的中性缩写头像：中文取首字，英文取前两个字母。 */
function appInitials(name: string): string {
  const trimmed = name.trim()
  if (!trimmed) return 'AP'
  const words = trimmed.match(/[A-Za-z0-9]+/g)
  if (words?.length) {
    return words
      .map((word) => word[0])
      .join('')
      .slice(0, 2)
      .toUpperCase()
  }
  return Array.from(trimmed)[0] ?? 'AP'
}

/** 删除确认里的开通对象说明：团队名 + bot 名，不包含任何密钥。 */
function grantSummary(grants: AppGrantView[]): string {
  if (!grants.length) return '当前没有已开通的 bot，这个应用仍会从系统中移除。'
  const parts = grants.map(
    (grant) => `「${grant.organizationName ?? '系统'}」的${grant.botName}`
  )
  if (parts.length === 1) return `当前已授权给${parts[0]}。`
  return `当前已授权给${parts.slice(0, -1).join('、')}、以及${parts[parts.length - 1]}。`
}

export function SettingsPage({
  catalog,
  settings,
  snapshot,
  busy,
  error,
  keyDrafts,
  keyLeaveOpen,
  onKeyDraftChange,
  onApplyOperation,
  onCheckBlock,
  onCancelKeyLeave,
  onRequestClose
}: SettingsPageProps): JSX.Element {
  const [category, setCategory] = useState<Category>('providers')
  const [providerView, setProviderView] = useState<ProviderView>('list')
  const [editingId, setEditingId] = useState<string | null>(null)
  const [addForm, setAddForm] = useState<AddForm | null>(null)
  const [blocked, setBlocked] = useState<ModelBlockInfo | null>(null)
  const [removeId, setRemoveId] = useState<string | null>(null)
  const [apps, setApps] = useState<AppAdminView[] | null>(null)
  const [appsError, setAppsError] = useState<string | null>(null)
  const [appsLoading, setAppsLoading] = useState(false)
  const [deleteAppTarget, setDeleteAppTarget] = useState<AppAdminView | null>(null)
  const [deleteAppBusy, setDeleteAppBusy] = useState(false)
  const [deleteAppError, setDeleteAppError] = useState<string | null>(null)
  const initialized = useRef(false)

  useEffect(() => {
    if (!settings || initialized.current) return
    initialized.current = true
    setProviderView(settings.boundProviders.length ? 'list' : 'empty')
  }, [settings])

  useEffect(() => {
    if (category !== 'apps') return
    const api = window.raya?.apps
    if (!api) {
      setAppsError('未检测到应用列表桥接，无法读取应用。')
      return
    }
    let active = true
    setAppsLoading(true)
    setAppsError(null)
    void api
      .list()
      .then((list) => {
        if (active) setApps(list)
      })
      .catch((error: unknown) => {
        if (!active) return
        const raw = error instanceof Error ? error.message : String(error)
        setAppsError(
          raw
            .replace(/^Error invoking remote method '[^']+':\s*/i, '')
            .replace(/^Error:\s*/i, '')
            .trim()
        )
      })
      .finally(() => {
        if (active) setAppsLoading(false)
      })
    return () => {
      active = false
    }
  }, [category])

  const bound = settings?.boundProviders ?? []
  const allProviders = catalog?.providers ?? []
  const candidates = settings?.candidates ?? []
  const editing = bound.find((item) => item.providerId === editingId) ?? null
  const removeTarget = bound.find((item) => item.providerId === removeId) ?? null

  const available = useMemo(
    () => allProviders.filter((item) => !bound.some((b) => b.providerId === item.id)),
    [allProviders, bound]
  )

  const groups = useMemo(() => {
    const list: Array<{ label: string; bots: Array<{ id: string; name: string; initials: string }> }> = []
    if (snapshot?.mainBot) {
      // 系统团队只出现一次：「系统」分组同时容纳系统首席、三位系统管理员与「应用开发」。
      const systemOrg = snapshot.organizations.find((org) => org.isSystem) ?? null
      const systemAdmins = (systemOrg?.bots ?? [])
        .filter((bot) => !bot.isMain)
        .map((bot) => ({ id: bot.id, name: bot.name, initials: bot.initials }))
      const systemBots = [
        { id: snapshot.mainBot.id, name: snapshot.mainBot.name, initials: snapshot.mainBot.initials },
        ...systemAdmins,
        ...(snapshot.appDevBot
          ? [
              {
                id: snapshot.appDevBot.id,
                name: snapshot.appDevBot.name,
                initials: APP_DEV_BOT_INITIALS
              }
            ]
          : [])
      ]
      list.push({ label: '系统', bots: systemBots })
    }
    for (const org of snapshot?.organizations ?? []) {
      if (org.isSystem) continue
      list.push({
        label: org.name,
        bots: org.bots.map((bot) => ({
          id: bot.id,
          name: bot.isChief && bot.name !== 'Chief' ? `Chief · ${bot.name}` : bot.name,
          initials: bot.initials
        }))
      })
    }
    return list
  }, [snapshot])

  // Esc 与「关闭设置」走同一条路径：先关当前确认框，再让输入框失焦，最后才离开设置。
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape' || event.repeat) return
      if (blocked) {
        event.preventDefault()
        event.stopImmediatePropagation()
        setBlocked(null)
        return
      }
      if (removeTarget) {
        if (busy) return
        event.preventDefault()
        event.stopImmediatePropagation()
        setRemoveId(null)
        return
      }
      if (deleteAppTarget) {
        if (deleteAppBusy) return
        event.preventDefault()
        event.stopImmediatePropagation()
        setDeleteAppTarget(null)
        setDeleteAppError(null)
        return
      }
      if (keyLeaveOpen) {
        event.preventDefault()
        event.stopImmediatePropagation()
        onCancelKeyLeave()
        return
      }
      const active = document.activeElement
      if (
        active instanceof HTMLElement &&
        (active.tagName === 'INPUT' || active.tagName === 'TEXTAREA' || active.tagName === 'SELECT')
      ) {
        event.preventDefault()
        event.stopImmediatePropagation()
        active.blur()
        return
      }
      event.preventDefault()
      event.stopImmediatePropagation()
      onRequestClose()
    }
    document.addEventListener('keydown', onKeyDown)
    return () => document.removeEventListener('keydown', onKeyDown)
  }, [
    blocked,
    removeTarget,
    deleteAppTarget,
    deleteAppBusy,
    busy,
    keyLeaveOpen,
    onCancelKeyLeave,
    onRequestClose
  ])

  const apply = async (operation: ModelSettingsOperation): Promise<boolean> => {
    setBlocked(null)
    return onApplyOperation(operation)
  }

  const switchCategory = (next: Category): void => {
    setCategory(next)
    setBlocked(null)
    if (next === 'providers' && !bound.length && providerView === 'add') setProviderView('empty')
  }

  const startAdd = (): void => {
    setAddForm({ providerId: '', keyText: '', preselected: [] })
    setEditingId(null)
    setProviderView('add')
  }

  const cancelAdd = (): void => {
    setAddForm(null)
    setProviderView(bound.length ? 'list' : 'empty')
  }

  const commitAdd = async (): Promise<void> => {
    if (!addForm?.providerId || busy) return
    const ok = await apply({
      kind: 'bind_provider',
      providerId: addForm.providerId,
      apiKey: addForm.keyText.length ? addForm.keyText : null,
      preselected: [...addForm.preselected]
    })
    if (ok) {
      setAddForm(null)
      setProviderView('list')
    }
  }

  const togglePreset = async (modelId: string, checked: boolean): Promise<void> => {
    if (!editing || busy) return
    const next = checked
      ? [...editing.preselected, modelId]
      : editing.preselected.filter((id) => id !== modelId)
    if (!checked) {
      const info = await onCheckBlock('uncheck', editing.providerId, modelId)
      if (info) {
        setBlocked(info)
        return
      }
    }
    await apply({ kind: 'set_preselected', providerId: editing.providerId, preselected: next })
  }

  const saveKey = async (): Promise<void> => {
    if (!editing || busy) return
    const draft = keyDrafts[editing.providerId]
    if (!draft?.dirty) return
    const ok = await apply({
      kind: 'save_key',
      providerId: editing.providerId,
      apiKey: draft.text
    })
    if (ok) onKeyDraftChange(editing.providerId, null)
  }

  const requestRemove = async (): Promise<void> => {
    if (!editing || busy) return
    const info = await onCheckBlock('remove', editing.providerId)
    if (info) {
      setBlocked(info)
      return
    }
    setRemoveId(editing.providerId)
  }

  const confirmRemove = async (): Promise<void> => {
    if (!removeTarget || busy) return
    const ok = await apply({ kind: 'remove_provider', providerId: removeTarget.providerId })
    if (ok) {
      setRemoveId(null)
      setEditingId(null)
      setProviderView(bound.length > 1 ? 'list' : 'empty')
    }
  }

  const confirmDeleteApp = async (): Promise<void> => {
    const target = deleteAppTarget
    if (!target || deleteAppBusy) return
    const api = window.raya?.apps
    if (!api) {
      setDeleteAppError('未检测到应用列表桥接，无法删除应用。')
      return
    }
    setDeleteAppBusy(true)
    setDeleteAppError(null)
    try {
      const next = await api.delete(target.id)
      setApps(next)
      setDeleteAppTarget(null)
    } catch (error) {
      const raw = error instanceof Error ? error.message : String(error)
      setDeleteAppError(
        raw
          .replace(/^Error invoking remote method '[^']+':\s*/i, '')
          .replace(/^Error:\s*/i, '')
          .trim()
      )
    } finally {
      setDeleteAppBusy(false)
    }
  }

  const setDefault = async (value: string): Promise<void> => {
    const ref = decodeModelRef(value)
    if (!ref || busy) return
    await apply({ kind: 'set_default', providerId: ref.providerId, modelId: ref.modelId })
  }

  const setOverride = async (botId: string, value: string): Promise<void> => {
    if (busy) return
    await apply({ kind: 'set_override', botId, ref: decodeModelRef(value) })
  }

  if (!ready(catalog, settings)) {
    return (
      <div className="settings-loading" data-settings-loading>
        <h2>正在读取供应商与模型…</h2>
        <p>正在从本机 PI 读取已支持的提供商与模型目录，不会修改任何 PI 配置。</p>
        {error ? <p className="settings-error">{error}</p> : null}
      </div>
    )
  }

  const baseView =
    category === 'apps'
      ? 'apps'
      : category === 'models'
        ? candidates.length
          ? 'models'
          : 'models-empty'
        : `providers-${providerView}`

  const officialApp = apps?.find((app) => app.kind === 'official') ?? null
  const customApps = apps?.filter((app) => app.kind !== 'official') ?? []

  return (
    <div className="settings-page" data-settings-page>
      <nav className="settings-nav" aria-label="设置分类" data-settings-nav>
        <button
          type="button"
          className={`settings-cat${category === 'providers' ? ' active' : ''}`}
          aria-current={category === 'providers' ? 'page' : undefined}
          data-settings-cat="providers"
          onClick={() => switchCategory('providers')}
        >
          供应商
        </button>
        <button
          type="button"
          className={`settings-cat${category === 'models' ? ' active' : ''}`}
          aria-current={category === 'models' ? 'page' : undefined}
          data-settings-cat="models"
          onClick={() => switchCategory('models')}
        >
          模型
        </button>
        <button
          type="button"
          className={`settings-cat${category === 'apps' ? ' active' : ''}`}
          aria-current={category === 'apps' ? 'page' : undefined}
          data-settings-cat="apps"
          onClick={() => switchCategory('apps')}
        >
          应用
        </button>
        <div className="settings-nav-space" aria-hidden="true" />
      </nav>

      <div className="settings-main">
        <div className="settings-content">
          {error ? (
            <p className="settings-error" role="status" data-settings-error>
              {error}
            </p>
          ) : null}

          {baseView === 'providers-empty' ? (
            <section className="settings-view" data-settings-view="providers-empty">
              <div className="settings-inner empty-state">
                <h2>还没有绑定供应商</h2>
                <p className="settings-lead">
                  先绑定要用的服务商，填写密钥，再勾选准备在应用里使用的模型。之后就可以在「模型」里设置默认和按 bot 覆盖。
                </p>
                <div className="set-actions">
                  <button type="button" className="btn btn-primary" data-settings-add-start onClick={startAdd}>
                    添加供应商
                  </button>
                </div>
              </div>
            </section>
          ) : null}

          {baseView === 'providers-list' ? (
            <section className="settings-view" data-settings-view="providers-list">
              <div className="settings-inner">
                <h2>供应商</h2>
                <p className="settings-lead">
                  点击一家可以改密钥或调整预选模型。预选改完立即生效，密钥需单独保存。
                </p>
                <div className="provider-list" data-settings-provider-list>
                  {bound.map((item) => (
                    <button
                      type="button"
                      className="provider-row"
                      key={item.providerId}
                      data-settings-provider-row={item.providerId}
                      onClick={() => {
                        setEditingId(item.providerId)
                        setProviderView('edit')
                      }}
                    >
                      <span className="avatar">{item.abbr}</span>
                      <span className="pinfo">
                        <span className="pname">{item.name}</span>
                        <span className="pmeta">
                          密钥 {item.keyConfigured ? '已配置' : '未配置'} ·{' '}
                          {summaryOf(item.preselectedModels.map((model) => model.name))}
                        </span>
                      </span>
                      <span className="row-chev" aria-hidden="true">›</span>
                    </button>
                  ))}
                </div>
                <div className="set-actions">
                  <button type="button" className="btn btn-ghost" data-settings-add-start onClick={startAdd}>
                    添加供应商
                  </button>
                </div>
              </div>
            </section>
          ) : null}

          {baseView === 'providers-add' ? (
            <section className="settings-view" data-settings-view="providers-add">
              <div className="settings-inner">
                <h2>添加供应商</h2>
                <p className="settings-lead">
                  选择要绑定的服务商，填写密钥，并勾选你想用的模型。名单来自本机已支持的目录。
                </p>
                <div className="set-section">
                  <h3>服务商</h3>
                  <label className="set-field">
                    <span>选择服务商</span>
                    <select
                      data-settings-add-provider
                      value={addForm?.providerId ?? ''}
                      onChange={(event) => {
                        const id = event.target.value
                        setAddForm(id ? { providerId: id, keyText: '', preselected: [] } : null)
                      }}
                    >
                      <option value="">请选择服务商</option>
                      {available.map((item) => (
                        <option key={item.id} value={item.id}>
                          {item.name}
                        </option>
                      ))}
                    </select>
                  </label>
                </div>
                {addForm?.providerId ? (
                  <div data-settings-add-extra>
                    <div className="set-section">
                      <h3>API 密钥</h3>
                      <label className="set-field">
                        <span>API 密钥</span>
                        <span className="key-line">
                          <input
                            type="password"
                            autoComplete="off"
                            spellCheck={false}
                            data-settings-add-key
                            value={addForm.keyText}
                            placeholder="填写 API 密钥"
                            onChange={(event) =>
                              setAddForm((current) =>
                                current ? { ...current, keyText: event.target.value } : current
                              )
                            }
                          />
                          <span className="key-status" data-settings-add-key-status>
                            {addForm.keyText.length ? '已配置' : '未配置'}
                          </span>
                        </span>
                      </label>
                    </div>
                    <div className="set-section">
                      <h3>预选模型</h3>
                      <p className="settings-hint">
                        勾选后，这些模型会出现在「模型」页里，供设置默认和按 bot 覆盖。不会默认全选。
                      </p>
                      <div className="model-checks" data-settings-add-models>
                        {(allProviders.find((item) => item.id === addForm.providerId)?.models ?? []).map(
                          (model) => (
                            <label className="check-row" key={model.id}>
                              <input
                                type="checkbox"
                                data-settings-add-model={model.id}
                                checked={addForm.preselected.includes(model.id)}
                                onChange={(event) =>
                                  setAddForm((current) => {
                                    if (!current) return current
                                    return {
                                      ...current,
                                      preselected: event.target.checked
                                        ? [...current.preselected, model.id]
                                        : current.preselected.filter((id) => id !== model.id)
                                    }
                                  })
                                }
                              />
                              <span>{model.name}</span>
                            </label>
                          )
                        )}
                      </div>
                    </div>
                  </div>
                ) : null}
                <div className="set-actions">
                  <button type="button" className="btn btn-ghost" data-settings-add-cancel onClick={cancelAdd}>
                    取消
                  </button>
                  <button
                    type="button"
                    className="btn btn-primary"
                    data-settings-add-commit
                    disabled={!addForm?.providerId || busy}
                    onClick={() => void commitAdd()}
                  >
                    加入列表
                  </button>
                </div>
              </div>
            </section>
          ) : null}

          {baseView === 'providers-edit' && editing ? (
            <section className="settings-view" data-settings-view="providers-edit">
              <div className="settings-inner">
                <h2 data-settings-edit-title>{editing.name}</h2>
                <p className="settings-lead">预选模型勾选后立即生效。密钥改完后，需点「保存密钥」。</p>
                <div className="set-section">
                  <h3>API 密钥</h3>
                  <label className="set-field">
                    <span>API 密钥</span>
                    <span className="key-line">
                      <input
                        type="password"
                        autoComplete="off"
                        spellCheck={false}
                        data-settings-edit-key
                        value={keyDrafts[editing.providerId]?.text ?? ''}
                        placeholder={editing.keyConfigured ? '已配置，填写则替换' : '填写 API 密钥'}
                        onChange={(event) => onKeyDraftChange(editing.providerId, event.target.value)}
                      />
                      <button
                        type="button"
                        className="btn btn-primary btn-save-key"
                        data-settings-save-key
                        disabled={!keyDrafts[editing.providerId]?.dirty || busy}
                        onClick={() => void saveKey()}
                      >
                        保存密钥
                      </button>
                      <span className="key-status" data-settings-edit-key-status>
                        {editing.keyConfigured ? '已配置' : '未配置'}
                      </span>
                    </span>
                  </label>
                </div>
                <div className="set-section">
                  <h3>预选模型</h3>
                  <p className="settings-hint">
                    勾选后，这些模型会出现在「模型」页里，供设置默认和按 bot 覆盖。不会默认全选。
                  </p>
                  <div className="model-checks" data-settings-edit-models>
                    {editing.models.map((model) => (
                      <label className="check-row" key={model.id}>
                        <input
                          type="checkbox"
                          data-settings-preselect={model.id}
                          checked={editing.preselected.includes(model.id)}
                          onChange={(event) => void togglePreset(model.id, event.target.checked)}
                        />
                        <span>{model.name}</span>
                      </label>
                    ))}
                  </div>
                </div>
                <div className="set-actions">
                  <button
                    type="button"
                    className="btn btn-ghost"
                    data-settings-edit-back
                    onClick={() => {
                      setEditingId(null)
                      setProviderView('list')
                    }}
                  >
                    返回列表
                  </button>
                  <button
                    type="button"
                    className="btn btn-text-danger"
                    data-settings-remove
                    onClick={() => void requestRemove()}
                  >
                    移除这家供应商
                  </button>
                </div>
              </div>
            </section>
          ) : null}

          {baseView === 'apps' ? (
            <section className="settings-view" data-settings-view="apps">
              <div className="settings-inner">
                <h2>应用</h2>
                <p className="settings-lead">
                  这里列出已经装到系统里的应用。官方内置的 raya 不能删除。要绑定新的自定义应用，请和侧栏里的「应用开发」对话。设置里不提供创建入口。
                </p>
                {appsError ? (
                  <p className="settings-error" role="status" data-apps-error>
                    {appsError}
                  </p>
                ) : null}
                {appsLoading && !apps ? (
                  <p className="settings-hint" data-apps-loading>
                    正在读取应用…
                  </p>
                ) : null}
                <div className="app-list" data-apps-list>
                  {officialApp ? (
                    <div
                      className="app-row"
                      data-app-row={officialApp.id}
                      data-app-kind="official"
                      data-app-name="raya"
                    >
                      <span className="avatar" aria-hidden="true">
                        RY
                      </span>
                      <span className="ainfo">
                        <span className="aname">
                          <span className="name">raya</span>
                          <span className="app-badge" data-app-badge>
                            官方内置
                          </span>
                        </span>
                        {officialApp.description?.trim() ? (
                          <span
                            className="adesc"
                            data-app-description
                            title={officialApp.description.trim()}
                          >
                            {officialApp.description.trim()}
                          </span>
                        ) : null}
                        <span className="ameta">始终可用，无法删除</span>
                      </span>
                    </div>
                  ) : null}
                  {customApps.map((app) => (
                    <div
                      className="app-row"
                      key={app.id}
                      data-app-row={app.id}
                      data-app-kind="custom"
                      data-app-name={app.name}
                    >
                      <span className="avatar" aria-hidden="true">
                        {appInitials(app.name)}
                      </span>
                      <span className="ainfo">
                        <span className="aname">
                          <span className="name">{app.name}</span>
                        </span>
                        {app.description?.trim() ? (
                          <span
                            className="adesc"
                            data-app-description
                            title={app.description.trim()}
                          >
                            {app.description.trim()}
                          </span>
                        ) : null}
                        <span className="ameta">
                          自定义 · 已授权给 {app.activeGrantCount} 个 bot
                        </span>
                      </span>
                      <button
                        type="button"
                        className="btn btn-text-danger"
                        data-app-delete={app.id}
                        onClick={() => {
                          setDeleteAppError(null)
                          setDeleteAppTarget(app)
                        }}
                      >
                        删除
                      </button>
                    </div>
                  ))}
                </div>
              </div>
            </section>
          ) : null}

          {baseView === 'models' ? (
            <section className="settings-view" data-settings-view="models">
              <div className="settings-inner">
                <h2>模型</h2>
                <p className="settings-lead">
                  默认模型和按 bot 覆盖只从已预选的模型里选择，改完立即生效。密钥在「供应商」里填写，需单独保存，不会出现在确认或通知里。
                </p>
                <div className="set-section">
                  <h3>默认模型</h3>
                  <label className="set-field">
                    <span>应用默认</span>
                    <select
                      data-settings-default
                      value={
                        settings?.defaultProviderId && settings?.defaultModelId
                          ? encodeModelRef({
                              providerId: settings.defaultProviderId,
                              modelId: settings.defaultModelId
                            })
                          : ''
                      }
                      onChange={(event) => void setDefault(event.target.value)}
                    >
                      {candidates.map((item) => (
                        <option key={`${item.providerId}|${item.modelId}`} value={encodeModelRef(item)}>
                          {item.label}
                        </option>
                      ))}
                    </select>
                  </label>
                </div>
                <div className="set-section">
                  <h3>按 bot 覆盖</h3>
                  <div data-settings-overrides>
                    {groups.map((group) => (
                      <div className="override-group" key={group.label}>
                        <div className="override-team">{group.label}</div>
                        {group.bots.map((bot) => (
                          <div className="override-row" key={bot.id}>
                            <span className="override-who">
                              <span className="avatar">{bot.initials}</span>
                              <span>{bot.name}</span>
                            </span>
                            <select
                              data-settings-override={bot.id}
                              aria-label={`${bot.name} 的模型`}
                              value={
                                settings?.overrides[bot.id]
                                  ? encodeModelRef(settings.overrides[bot.id])
                                  : ''
                              }
                              onChange={(event) => void setOverride(bot.id, event.target.value)}
                            >
                              <option value="">使用系统默认</option>
                              {candidates.map((item) => (
                                <option
                                  key={`${item.providerId}|${item.modelId}`}
                                  value={encodeModelRef(item)}
                                >
                                  {item.label}
                                </option>
                              ))}
                            </select>
                          </div>
                        ))}
                      </div>
                    ))}
                  </div>
                </div>
              </div>
            </section>
          ) : null}

          {baseView === 'models-empty' ? (
            <section className="settings-view" data-settings-view="models-empty">
              <div className="settings-inner empty-state">
                <h2>还没有可用的模型</h2>
                <p className="settings-lead">
                  先在「供应商」里绑定服务商，并勾选要用的模型。没有预选的模型时，这里不会列出全部目录。
                </p>
                <div className="set-actions">
                  <button
                    type="button"
                    className="btn btn-primary"
                    data-settings-go-providers
                    onClick={() => switchCategory('providers')}
                  >
                    去绑定供应商
                  </button>
                </div>
              </div>
            </section>
          ) : null}
        </div>
      </div>

      {blocked ? (
        <div className="compose-backdrop" data-settings-backdrop>
          <section
            className="compose-sheet confirm-sheet settings-confirm"
            role="dialog"
            aria-modal="true"
            data-settings-blocked
          >
            <h2>{blocked.title}</h2>
            <p className="lead">{blocked.text}</p>
            <div className="compose-actions">
              <button
                type="button"
                className="btn btn-primary"
                data-settings-blocked-ack
                onClick={() => setBlocked(null)}
              >
                知道了
              </button>
            </div>
          </section>
        </div>
      ) : null}

      {removeTarget ? (
        <div className="compose-backdrop" data-settings-backdrop>
          <section
            className="compose-sheet confirm-sheet settings-confirm"
            role="dialog"
            aria-modal="true"
            data-settings-remove-confirm
          >
            <h2>移除「{removeTarget.name}」？</h2>
            <p className="lead">
              将解除这家供应商的绑定，包括已配置的密钥和已预选的模型。此操作无法恢复。
            </p>
            <div className="compose-actions">
              <button
                type="button"
                className="btn btn-ghost"
                data-settings-remove-cancel
                onClick={() => setRemoveId(null)}
              >
                取消
              </button>
              <button
                type="button"
                className="btn btn-danger"
                data-settings-remove-ok
                disabled={busy}
                onClick={() => void confirmRemove()}
              >
                移除
              </button>
            </div>
          </section>
        </div>
      ) : null}

      {deleteAppTarget ? (
        <div className="compose-backdrop" data-settings-backdrop>
          <section
            className="compose-sheet confirm-sheet settings-confirm app-delete-confirm"
            role="dialog"
            aria-modal="true"
            data-app-delete-confirm
          >
            <h2>删除「{deleteAppTarget.name}」？</h2>
            <p className="lead">
              删除后，这个应用将从系统中移除，并取消它已开通给各个 bot 的授权。
              {grantSummary(deleteAppTarget.activeGrants)}此操作无法恢复。
            </p>
            {deleteAppError ? (
              <p className="settings-error" role="status" data-app-delete-error>
                {deleteAppError}
              </p>
            ) : null}
            <div className="compose-actions">
              <button
                type="button"
                className="btn btn-ghost"
                data-app-delete-cancel
                disabled={deleteAppBusy}
                onClick={() => {
                  setDeleteAppTarget(null)
                  setDeleteAppError(null)
                }}
              >
                取消
              </button>
              <button
                type="button"
                className="btn btn-danger"
                data-app-delete-ok
                disabled={deleteAppBusy}
                onClick={() => void confirmDeleteApp()}
              >
                删除
              </button>
            </div>
          </section>
        </div>
      ) : null}
    </div>
  )
}

function ready(catalog: ModelCatalogView | null, settings: ModelSettingsView | null): boolean {
  return Boolean(catalog && settings)
}
