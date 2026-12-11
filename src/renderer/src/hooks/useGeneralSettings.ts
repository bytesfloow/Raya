import { useCallback, useEffect, useRef, useState } from 'react'
import type { GeneralSettingsView } from '@shared/general-settings'
import { humanizeIpcError } from '../lib/ipc-error'

export interface GeneralSettingsState {
  general: GeneralSettingsView | null
  /** 便捷布尔值：通用设置未加载完成时为 false。 */
  debugMode: boolean
  busy: boolean
  error: string | null
  setDebugMode: (enabled: boolean) => Promise<boolean>
  /** 修改所有智能体共用的工作目录。 */
  setWorkingDirectory: (directory: string) => Promise<boolean>
  reload: () => Promise<void>
}

/**
 * 通用设置在 Raya 启动时读取一次，不依赖设置页是否打开。
 * ChatPanel / 只读会话弹窗需要根据调试开关决定是否显示按钮。
 */
export function useGeneralSettings(): GeneralSettingsState {
  const [general, setGeneral] = useState<GeneralSettingsView | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const retryRef = useRef<number | null>(null)

  const reload = useCallback(async (): Promise<void> => {
    const api = window.raya?.settings
    if (!api) {
      setError('未检测到通用设置桥接，无法读取调试模式。')
      return
    }
    try {
      const next = await api.getGeneral()
      setGeneral(next)
      setError(null)
      if (retryRef.current !== null) {
        window.clearTimeout(retryRef.current)
        retryRef.current = null
      }
    } catch (failure) {
      setError(`读取通用设置失败：${humanizeIpcError(failure)}`)
      // 启动初期 runtime 可能还没握手完成；像团队快照一样退避重试一次。
      if (retryRef.current === null) {
        retryRef.current = window.setTimeout(() => {
          retryRef.current = null
          void reload()
        }, 1_200)
      }
    }
  }, [])

  useEffect(() => {
    void reload()
    return () => {
      if (retryRef.current !== null) {
        window.clearTimeout(retryRef.current)
        retryRef.current = null
      }
    }
  }, [reload])

  const setDebugMode = useCallback(
    async (enabled: boolean): Promise<boolean> => {
      if (busy) return false
      const api = window.raya?.settings
      if (!api) {
        setError('未检测到通用设置桥接，无法保存调试模式。')
        return false
      }
      setBusy(true)
      setError(null)
      try {
        const next = await api.setDebugMode(enabled)
        setGeneral(next)
        return true
      } catch (failure) {
        setError(`保存调试模式失败：${humanizeIpcError(failure)}`)
        return false
      } finally {
        setBusy(false)
      }
    },
    [busy]
  )

  const setWorkingDirectory = useCallback(
    async (directory: string): Promise<boolean> => {
      if (busy) return false
      const api = window.raya?.settings
      if (!api) {
        setError('未检测到通用设置桥接，无法保存工作目录。')
        return false
      }
      setBusy(true)
      setError(null)
      try {
        const next = await api.setWorkingDirectory(directory)
        setGeneral(next)
        return true
      } catch (failure) {
        setError(`保存工作目录失败：${humanizeIpcError(failure)}`)
        return false
      } finally {
        setBusy(false)
      }
    },
    [busy]
  )

  return {
    general,
    debugMode: general?.debugMode ?? false,
    busy,
    error,
    setDebugMode,
    setWorkingDirectory,
    reload
  }
}
