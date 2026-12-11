import { useCallback, useEffect, useState } from 'react'
import type { ArchiveDetail } from '@shared/organization'
import { humanizeIpcError } from '../lib/ipc-error'

export interface ArchiveState {
  archiveDetail: ArchiveDetail | null
  archiveKicker: string
  archiveLoading: string | null
  archiveError: string | null
  archiveNotice: string | null
  setArchiveDetail: (detail: ArchiveDetail | null) => void
  setArchiveError: (message: string | null) => void
  setArchiveNotice: (message: string | null) => void
  openArchive: (archiveId: string, kicker?: string) => Promise<void>
  closeArchive: () => void
}

/** 归档阅读页：正文、标题前缀、加载与错误提示，外加渲染进程内的旁路桥。 */
export function useArchive(): ArchiveState {
  const [archiveDetail, setArchiveDetail] = useState<ArchiveDetail | null>(null)
  const [archiveKicker, setArchiveKicker] = useState('归档')
  const [archiveLoading, setArchiveLoading] = useState<string | null>(null)
  const [archiveError, setArchiveError] = useState<string | null>(null)
  const [archiveNotice, setArchiveNotice] = useState<string | null>(null)

  const openArchive = useCallback(async (archiveId: string, kicker = '归档'): Promise<void> => {
    setArchiveLoading(archiveId)
    setArchiveError(null)
    try {
      const detail = await window.raya.sessions.getArchive(archiveId)
      setArchiveKicker(kicker)
      setArchiveDetail(detail)
    } catch (error) {
      setArchiveError(`读取归档失败：${humanizeIpcError(error)}`)
    } finally {
      setArchiveLoading(null)
    }
  }, [])

  const closeArchive = useCallback((): void => {
    setArchiveDetail(null)
  }, [])

  useEffect(() => {
    const api = {
      openArchive: (archiveId: string) => openArchive(archiveId),
      closeArchive: () => setArchiveDetail(null)
    }
    ;(window as Window & { rayaUi?: typeof api }).rayaUi = api
    return () => {
      delete (window as Window & { rayaUi?: typeof api }).rayaUi
    }
  }, [openArchive])

  return {
    archiveDetail,
    archiveKicker,
    archiveLoading,
    archiveError,
    archiveNotice,
    setArchiveDetail,
    setArchiveError,
    setArchiveNotice,
    openArchive,
    closeArchive
  }
}