import { useCallback, useEffect, useRef, useState } from 'react'
import type { OrganizationSnapshot } from '@shared/organization'
import { humanizeIpcError } from '../lib/ipc-error'

export interface SnapshotState {
  snapshot: OrganizationSnapshot | null
  setSnapshot: (next: OrganizationSnapshot) => void
  snapshotError: string | null
  loadSnapshot: () => Promise<void>
}

/** 团队数据的唯一来源：订阅推送 + 手动重试（带退避）。 */
export function useSnapshot(): SnapshotState {
  const [snapshot, setSnapshot] = useState<OrganizationSnapshot | null>(null)
  const [snapshotError, setSnapshotError] = useState<string | null>(null)
  const retryRef = useRef<number | null>(null)

  const loadSnapshot = useCallback(async (): Promise<void> => {
    const api = window.raya
    if (!api?.org) {
      setSnapshotError('未检测到 preload 桥接，界面无法读取团队数据。')
      return
    }
    try {
      const next = await api.org.getSnapshot()
      setSnapshot(next)
      setSnapshotError(null)
    } catch (error) {
      const message = `读取团队数据失败：${humanizeIpcError(error)}`
      setSnapshotError(message)
      if (retryRef.current === null) {
        retryRef.current = window.setTimeout(() => {
          retryRef.current = null
          void loadSnapshot()
        }, 1_200)
      }
    }
  }, [])

  useEffect(() => {
    let active = true
    const api = window.raya

    if (!api) {
      setSnapshotError('未检测到 preload 桥接，界面无法读取团队数据。')
      return
    }

    const unsubscribeOrg = api.org.onSnapshot((next) => {
      if (!active) return
      setSnapshot(next)
      setSnapshotError(null)
    })

    void loadSnapshot()

    return () => {
      active = false
      unsubscribeOrg()
      if (retryRef.current !== null) {
        window.clearTimeout(retryRef.current)
        retryRef.current = null
      }
    }
  }, [loadSnapshot])

  return { snapshot, setSnapshot, snapshotError, loadSnapshot }
}