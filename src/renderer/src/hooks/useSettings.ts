import { useCallback, useEffect, useRef, useState } from 'react'
import type { RefObject } from 'react'
import type { OrganizationSnapshot } from '@shared/organization'
import type {
  ModelBlockInfo,
  ModelCatalogView,
  ModelSettingsOperation,
  ModelSettingsView
} from '@shared/model-settings'
import type { KeyDraft } from '../lib/model-settings'
import { fallbackView, type ActiveView } from '../lib/organization-view'
import { humanizeIpcError } from '../lib/ipc-error'

interface SettingsOptions {
  snapshot: OrganizationSnapshot | null
  activeViewRef: RefObject<ActiveView | null>
  setActiveView: (view: ActiveView) => void
  closeArchive: () => void
  setActionError: (message: string | null) => void
}

export interface SettingsState {
  settingsOpen: boolean
  settingsCatalog: ModelCatalogView | null
  settingsSettings: ModelSettingsView | null
  settingsError: string | null
  keyDrafts: Record<string, KeyDraft>
  keyLeaveOpen: boolean
  settingsBusy: boolean
  settingsOpenToken: number
  exitSettings: () => void
  openSettings: () => void
  closeSettings: () => void
  applyOperation: (operation: ModelSettingsOperation) => Promise<boolean>
  checkBlock: (
    kind: 'uncheck' | 'remove',
    providerId: string,
    modelId?: string
  ) => Promise<ModelBlockInfo | null>
  changeKeyDraft: (providerId: string, text: string | null) => void
  cancelKeyLeave: () => void
  leaveSave: () => Promise<void>
  leaveDiscard: () => void
}

/** 设置页全量状态：目录 / 已生效设置 / 密钥草稿 / 离开确认。 */
export function useSettings({
  snapshot,
  activeViewRef,
  setActiveView,
  closeArchive,
  setActionError
}: SettingsOptions): SettingsState {
  const [settingsOpen, setSettingsOpen] = useState(false)
  const settingsReturnView = useRef<ActiveView | null>(null)
  const [settingsCatalog, setSettingsCatalog] = useState<ModelCatalogView | null>(null)
  const [settingsSettings, setSettingsSettings] = useState<ModelSettingsView | null>(null)
  const [settingsError, setSettingsError] = useState<string | null>(null)
  /** 只有密钥有独立草稿；其他改动即时生效，由运行时持久化。 */
  const [keyDrafts, setKeyDrafts] = useState<Record<string, KeyDraft>>({})
  const [keyLeaveOpen, setKeyLeaveOpen] = useState(false)
  const [settingsBusy, setSettingsBusy] = useState(false)
  const [settingsOpenToken, setSettingsOpenToken] = useState(0)

  const loadSettings = useCallback(async (): Promise<void> => {
    const api = window.raya?.settings
    if (!api) {
      setSettingsError('未检测到模型设置桥接，无法读取设置。')
      return
    }
    try {
      const [catalog, settings] = await Promise.all([api.getCatalog(), api.getModel()])
      setSettingsCatalog(catalog)
      setSettingsSettings(settings)
      setSettingsError(null)
    } catch (error) {
      setSettingsError(`读取模型设置失败：${humanizeIpcError(error)}`)
    }
  }, [])

  useEffect(() => {
    if (settingsOpen) void loadSettings()
  }, [settingsOpen, loadSettings])

  const exitSettings = useCallback((): void => {
    setSettingsOpen(false)
    setKeyLeaveOpen(false)
    setKeyDrafts({})
    setSettingsError(null)
    const back = settingsReturnView.current
    setActiveView(back ?? fallbackView(snapshot))
  }, [setActiveView, snapshot])

  const openSettings = useCallback((): void => {
    settingsReturnView.current = activeViewRef.current
    setActionError(null)
    closeArchive()
    setKeyDrafts({})
    setSettingsError(null)
    setSettingsOpenToken((token) => token + 1)
    setSettingsOpen(true)
  }, [activeViewRef, closeArchive, setActionError])

  const closeSettings = useCallback((): void => {
    // 「关闭设置」只负责离开设置；唯一例外是密钥有未保存草稿。
    if (Object.values(keyDrafts).some((draft) => draft.dirty)) {
      setKeyLeaveOpen(true)
      return
    }
    exitSettings()
  }, [keyDrafts, exitSettings])

  /** UI 侧即时生效：绑定 / 预选 / 默认 / 覆盖 / 密钥 / 移除都走同一条运行时路径。 */
  const applyOperation = useCallback(
    async (operation: ModelSettingsOperation): Promise<boolean> => {
      if (settingsBusy) return false
      setSettingsBusy(true)
      setSettingsError(null)
      try {
        const next = await window.raya.settings.applyOperation(operation)
        setSettingsSettings(next)
        return true
      } catch (error) {
        setSettingsError(humanizeIpcError(error))
        return false
      } finally {
        setSettingsBusy(false)
      }
    },
    [settingsBusy]
  )

  const checkBlock = useCallback(
    async (
      kind: 'uncheck' | 'remove',
      providerId: string,
      modelId?: string
    ): Promise<ModelBlockInfo | null> => {
      try {
        return await window.raya.settings.checkBlock(kind, providerId, modelId)
      } catch (error) {
        setSettingsError(humanizeIpcError(error))
        return null
      }
    },
    []
  )

  const changeKeyDraft = useCallback((providerId: string, text: string | null): void => {
    setKeyDrafts((current) => {
      const next = { ...current }
      if (text === null) delete next[providerId]
      else next[providerId] = { text, dirty: true }
      return next
    })
  }, [])

  const saveKeyDrafts = useCallback(async (): Promise<boolean> => {
    const pending = Object.entries(keyDrafts).filter(([, draft]) => draft.dirty)
    if (!pending.length) return true
    setSettingsBusy(true)
    let ok = true
    for (const [providerId, draft] of pending) {
      try {
        const next = await window.raya.settings.applyOperation({
          kind: 'save_key',
          providerId,
          apiKey: draft.text
        })
        setSettingsSettings(next)
      } catch (error) {
        ok = false
        setSettingsError(humanizeIpcError(error))
        break
      }
    }
    setSettingsBusy(false)
    return ok
  }, [keyDrafts])

  const leaveSave = useCallback(async (): Promise<void> => {
    if (await saveKeyDrafts()) exitSettings()
  }, [saveKeyDrafts, exitSettings])

  const leaveDiscard = useCallback((): void => {
    exitSettings()
  }, [exitSettings])

  const cancelKeyLeave = useCallback((): void => {
    setKeyLeaveOpen(false)
  }, [])

  return {
    settingsOpen,
    settingsCatalog,
    settingsSettings,
    settingsError,
    keyDrafts,
    keyLeaveOpen,
    settingsBusy,
    settingsOpenToken,
    exitSettings,
    openSettings,
    closeSettings,
    applyOperation,
    checkBlock,
    changeKeyDraft,
    cancelKeyLeave,
    leaveSave,
    leaveDiscard
  }
}