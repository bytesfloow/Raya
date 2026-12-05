import { useEffect, useMemo, useRef, useState, type JSX } from 'react'
import type { AppAdminView, AppGrantView } from '@shared/apps'
import type { ModelBlockInfo, ModelSettingsOperation } from '@shared/model-settings'
import type { ModelCatalogView, ModelSettingsView } from '@shared/model-settings'
import type { OrganizationSnapshot } from '@shared/organization'
import type { GeneralSettingsView } from '@shared/general-settings'
import { decodeModelRef, encodeModelRef, type KeyDraft } from '../lib/model-settings'
import { SkillsSettings } from './SkillsSettings'
import { VaultSettings } from './VaultSettings'

type Category = 'general' | 'providers' | 'models' | 'vault' | 'apps' | 'skills'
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
  general: GeneralSettingsView | null
  generalBusy: boolean
  generalError: string | null
  onSetDebugMode: (enabled: boolean) => Promise<boolean>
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

/** 没有可用密钥的模型：标注出来并禁止选中，避免把默认模型指向必然失败的供应商。 */
function candidateLabel(item: ModelSettingsView['candidates'][number]): string {
  return item.available ? item.label : `${item.label}（密钥未配置）`
}

function summaryOf(names: string[]): string {
  if (!names.length) return '尚未预选模型'
  if (names.length <= 3) return `预选 ${names.join('、')}`
  return `已预选 ${names.length} 个模型：${names.slice(0, 2).join('、')} 等`
}

/** 自定义工具包的中性缩写头像：中文取首字，英文取前两个字母。 */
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

/**
 * 阻断文案里「系统 bot」由运行时空格拼接（如「系统管家 正在用它作为覆盖」），
 * 团队 bot 则是直接拼接（「团队」的开发正在用它作为覆盖）。展示前统一成不留空格的形式。
 */
function displayBlockText(text: string): string {
  return text.replace(/([^\s，、。])\s+(正在用它作为覆盖|覆盖为|正在使用)/g, '$1$2')
}

/** 删除确认里的开通对象说明：团队名 + bot 名，不包含任何密钥。 */
function grantSummary(grants: AppGrantView[]): string {
  if (!grants.length) return '当前没有已开通的 bot，这个工具包仍会从系统中移除。'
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
  general,
  generalBusy,
  generalError,
  onSetDebugMode,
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
  const [removeKeyId, setRemoveKeyId] = useState<string | null>(null)
  const [keyNotice, setKeyNotice] = useState<string | null>(null)
  const keyNoticeRef = useRef<string | null>(null)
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
      setAppsError('未检测到工具包列表接口，无法读取工具包。')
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
  const removeKeyTarget = bound.find((item) => item.providerId === removeKeyId) ?? null

  const available = useMemo(
    () => allProviders.filter((item) => !bound.some((b) => b.providerId === item.id)),
    [allProviders, bound]
  )

  const groups = useMemo(() => {
    const list: Array<{ label: string; bots: Array<{ id: string; name: string; initials: string }> }> = []
    if (snapshot?.mainBot) {
      list.push({
        label: '系统',
        bots: [
          {
            id: snapshot.mainBot.id,
            name: snapshot.mainBot.name,
            initials: snapshot.mainBot.initials
          }
        ]
      })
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
      if (removeKeyTarget) {
        if (busy) return
        event.preventDefault()
        event.stopImmediatePropagation()
        setRemoveKeyId(null)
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
    removeKeyTarget,
    deleteAppTarget,
    deleteAppBusy,
    busy,
    keyLeaveOpen,
    onCancelKeyLeave,
    onRequestClose
  ])

  const defaultLabel = (view: ModelSettingsView | null): string | null => {
    if (!view?.defaultProviderId || !view?.defaultModelId) return null
    const found = view.candidates.find(
      (item) =>
        item.providerId === view.defaultProviderId && item.modelId === view.defaultModelId
    )
    return found?.label ?? `${view.defaultProviderId} / ${view.defaultModelId}`
  }

  // 移除密钥是显式操作：结果要看得到（默认模型是否回落 / 现在是否可用）。
  useEffect(() => {
    if (keyNoticeRef.current === null) return
    const before = keyNoticeRef.current
    keyNoticeRef.current = null
    if (!settings) return
    const after = defaultLabel(settings)
    if (after && after !== before) {
      setKeyNotice(`密钥已移除，默认模型已回落到「${after}」。`)
      return
    }
    if (!settings.defaultAvailable) {
      setKeyNotice('密钥已移除。当前默认模型现在不可用，请先在「供应商」里填写密钥。')
      return
    }
    setKeyNotice('密钥已移除。')
  }, [settings])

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
    // 空值保存不再是「删除密钥」的隐式路径：没有实际内容就不发保存请求。
    if (!draft?.dirty || !draft.text.trim()) return
    const ok = await apply({
      kind: 'save_key',
      providerId: editing.providerId,
      apiKey: draft.text
    })
    if (ok) {
      onKeyDraftChange(editing.providerId, null)
      setKeyNotice('密钥已保存。')
    }
  }

  const requestRemoveKey = (): void => {
    if (!editing || busy || !editing.keyConfigured) return
    setKeyNotice(null)
    setRemoveKeyId(editing.providerId)
  }

  const confirmRemoveKey = async (): Promise<void> => {
    const target = removeKeyTarget
    if (!target || busy) return
    keyNoticeRef.current = defaultLabel(settings) ?? ''
    const ok = await apply({ kind: 'remove_key', providerId: target.providerId })
    if (ok) {
      onKeyDraftChange(target.providerId, null)
      setRemoveKeyId(null)
    } else {
      keyNoticeRef.current = null
    }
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
      setDeleteAppError('未检测到工具包列表接口，无法删除工具包。')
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

  const modelReady = ready(catalog, settings)
  const baseView =
    category === 'general'
      ? 'general'
      : category === 'vault'
        ? 'vault'
        : category === 'skills'
          ? 'skills'
          : category === 'apps'
            ? 'apps'
            : !modelReady
              ? 'loading'
              : category === 'models'
                ? candidates.some((item) => item.available)
                  ? 'models'
                  : 'models-empty'
                : `providers-${providerView}`

  // 内置系统命令也是已安装的工具包：展示、不可删除。
  const builtinApps = apps?.filter((app) => app.kind === 'builtin') ?? []
  const customApps = apps?.filter((app) => app.kind !== 'builtin') ?? []

  return (
    <div className="settings-page" data-settings-page>
      <nav className="settings-nav" aria-label="设置分类" data-settings-nav>
        <button
          type="button"
          className={`settings-cat${category === 'general' ? ' active' : ''}`}
          aria-current={category === 'general' ? 'page' : undefined}
          data-settings-cat="general"
          onClick={() => switchCategory('general')}
        >
          通用
        </button>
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
          className={`settings-cat${category === 'vault' ? ' active' : ''}`}
          aria-current={category === 'vault' ? 'page' : undefined}
          data-settings-cat="vault"
          onClick={() => switchCategory('vault')}
        >
          保险库
        </button>
        <button
          type="button"
          className={`settings-cat${category === 'apps' ? ' active' : ''}`}
          aria-current={category === 'apps' ? 'page' : undefined}
          data-settings-cat="apps"
          onClick={() => switchCategory('apps')}
        >
          工具包
        </button>
        <button
          type="button"
          className={`settings-cat${category === 'skills' ? ' active' : ''}`}
          aria-current={category === 'skills' ? 'page' : undefined}
          data-settings-cat="skills"
          onClick={() => switchCategory('skills')}
        >
          技能
        </button>
        <div className="settings-nav-space" aria-hidden="true" />
      </nav>

      <div className="settings-main">
        <div className="settings-content">
          {category === 'general' && generalError ? (
            <p className="settings-error" role="status" data-general-error>
              {generalError}
            </p>
          ) : null}
          {(category === 'providers' || category === 'models') && error ? (
            <p className="settings-error" role="status" data-settings-error>
              {error}
            </p>
          ) : null}

          {baseView === 'vault' ? <VaultSettings snapshot={snapshot} /> : null}
          {baseView === 'skills' ? <SkillsSettings snapshot={snapshot} /> : null}

          {baseView === 'general' ? (
            <section className="settings-view" data-settings-view="general">
              <div className="settings-inner">
                <h2>通用</h2>
                <p className="settings-lead">
                  所有会话共用的基础设置。这里的改动会立即生效。
                </p>
                <div className="set-section">
                  <div className="setting-toggle-row">
                    <div className="setting-toggle-copy">
                      <h3 className="setting-toggle-title">
                        调试模式
                        <span
                          className="setting-info"
                          tabIndex={0}
                          aria-label="调试模式说明"
                          aria-describedby="debug-mode-help"
                        >
                          i
                          <span
                            className="setting-info-tip"
                            id="debug-mode-help"
                            role="tooltip"
                          >
                            开启后，主对话、团队 Chief、任务会话以及只读任务会话弹窗会显示调试按钮，可查看当前会话最后一轮实际使用的系统提示词和工具定义。
                            关闭期间仍会保留最近一轮快照，重新开启即可查看。
                          </span>
                        </span>
                      </h3>
                    </div>
                    <button
                      type="button"
                      role="switch"
                      aria-checked={general?.debugMode === true}
                      aria-label="调试模式"
                      className={`switch${general?.debugMode ? ' is-on' : ''}`}
                      data-settings-debug-toggle
                      disabled={generalBusy || general === null}
                      onClick={() => void onSetDebugMode(!(general?.debugMode === true))}
                    >
                      <span className="switch-knob" aria-hidden="true" />
                    </button>
                  </div>
                </div>
              </div>
            </section>
          ) : null}

          {baseView === 'loading' ? (
            <section className="settings-view" data-settings-view="loading">
              <div className="settings-loading" data-settings-loading>
                <h2>正在读取供应商与模型…</h2>
                <p>正在从本机 PI 读取已支持的提供商与模型目录，不会修改任何 PI 配置。</p>
              </div>
            </section>
          ) : null}

          {baseView === 'providers-empty' ? (
            <section className="settings-view" data-settings-view="providers-empty">
              <div className="settings-inner empty-state">
                <h2>还没有绑定供应商</h2>
                <p className="settings-lead">
                  先绑定要用的服务商，填写密钥，再勾选准备在 Raya 里使用的模型。之后就可以在「模型」里设置默认和按 bot 覆盖。
                </p>
                <p className="settings-hint">
                  没有绑定时，对话沿用本机已有的模型凭据，所以不绑定也能聊天；绑定之后才由 Raya 管理密钥与模型分配。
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
                <p className="settings-lead">
                  预选模型勾选后立即生效。密钥改完后，需点「保存密钥」；输入框留空不会删除密钥，移除请用「移除密钥」。
                </p>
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
                        disabled={
                          !keyDrafts[editing.providerId]?.dirty ||
                          !keyDrafts[editing.providerId]?.text.trim() ||
                          busy
                        }
                        onClick={() => void saveKey()}
                      >
                        保存密钥
                      </button>
                      <span className="key-status" data-settings-edit-key-status>
                        {editing.keyConfigured ? '已配置' : '未配置'}
                      </span>
                      <button
                        type="button"
                        className="btn btn-text-danger btn-remove-key"
                        data-settings-remove-key
                        disabled={!editing.keyConfigured || busy}
                        onClick={() => requestRemoveKey()}
                      >
                        移除密钥
                      </button>
                    </span>
                  </label>
                  {editing.keyConfigured && !editing.available ? (
                    <p className="settings-hint" data-settings-key-unavailable>
                      这家供应商的密钥不可用于生效（可能来自本机 PI 登录），模型暂时不可用。
                    </p>
                  ) : null}
                  {keyDrafts[editing.providerId]?.dirty &&
                  !keyDrafts[editing.providerId]?.text.trim() ? (
                    <p className="settings-hint" data-settings-key-empty>
                      输入框是空的：保存不会删除已有密钥。要移除请点「移除密钥」。
                    </p>
                  ) : null}
                  {keyNotice ? (
                    <p className="settings-hint" data-settings-key-notice role="status">
                      {keyNotice}
                    </p>
                  ) : null}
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
                <h2>工具包</h2>
                <p className="settings-lead">
                  这里列出已经装到系统里的工具包，系统内置的工具包不可删除。要新增工具包，请和系统管家对话，让它把命令程序写进工具包目录；出现合法清单后会自动出现在这里。设置里不提供创建入口。
                </p>
                {appsError ? (
                  <p className="settings-error" role="status" data-apps-error>
                    {appsError}
                  </p>
                ) : null}
                {appsLoading && !apps ? (
                  <p className="settings-hint" data-apps-loading>
                    正在读取工具包…
                  </p>
                ) : null}
                {!appsLoading && apps && apps.length === 0 ? (
                  <p className="settings-hint" data-apps-empty>
                    还没有安装任何工具包。
                  </p>
                ) : null}
                <div className="app-list" data-apps-list>
                  {builtinApps.map((app) => (
                    <div
                      className="app-row"
                      key={app.id}
                      data-app-row={app.id}
                      data-app-kind="builtin"
                      data-app-name={app.command}
                    >
                      <span className="avatar" aria-hidden="true">
                        {appInitials(app.command)}
                      </span>
                      <span className="ainfo">
                        <span className="aname">
                          <span className="name">{app.command}</span>
                          <span className="app-badge" data-app-badge>
                            系统内置
                          </span>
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
                        <span className="ameta">{app.name} · 始终可用，无法删除</span>
                      </span>
                    </div>
                  ))}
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
                    <span>全局默认</span>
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
                        <option
                          key={`${item.providerId}|${item.modelId}`}
                          value={encodeModelRef(item)}
                          disabled={!item.available}
                        >
                          {candidateLabel(item)}
                        </option>
                      ))}
                    </select>
                  </label>
                  {settings?.defaultAvailable === false ? (
                    <p className="settings-hint" data-settings-default-unavailable>
                      当前默认模型现在不可用：这家供应商还没有可用的密钥。请先在「供应商」里填写密钥后再选择。
                    </p>
                  ) : null}
                  {candidates.some((item) => !item.available) ? (
                    <p className="settings-hint" data-settings-models-unavailable>
                      标有「密钥未配置」的模型暂时不能选；在「供应商」里填好密钥后即可选择。
                    </p>
                  ) : null}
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
                                  disabled={!item.available}
                                >
                                  {candidateLabel(item)}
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
                  {candidates.length
                    ? '已绑定的供应商还没有可用密钥，配置后这里会出现可选模型。先在「供应商」里填写密钥。'
                    : '先在「供应商」里绑定服务商，并勾选要用的模型。没有预选的模型时，这里不会列出全部目录。'}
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
            <p className="lead" data-settings-blocked-text>
              {displayBlockText(blocked.text)}
            </p>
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

      {removeKeyTarget ? (
        <div className="compose-backdrop" data-settings-backdrop>
          <section
            className="compose-sheet confirm-sheet settings-confirm"
            role="dialog"
            aria-modal="true"
            data-settings-remove-key-confirm
          >
            <h2>移除「{removeKeyTarget.name}」的密钥？</h2>
            <p className="lead">
              只会删除 Raya 里保存的密钥，供应商与预选模型都保留。移除后这家供应商的模型会变成不可用，除非本机 PI 里另有登录凭据。
            </p>
            <div className="compose-actions">
              <button
                type="button"
                className="btn btn-ghost"
                data-settings-remove-key-cancel
                disabled={busy}
                onClick={() => setRemoveKeyId(null)}
              >
                取消
              </button>
              <button
                type="button"
                className="btn btn-danger"
                data-settings-remove-key-ok
                disabled={busy}
                onClick={() => void confirmRemoveKey()}
              >
                移除密钥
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
              删除后，这个工具包将从系统中移除，并取消它已开通给各个 bot 的授权。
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
