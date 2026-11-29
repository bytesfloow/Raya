import type { RuntimeHealthStatus } from '@shared/ipc'

export const RUNTIME_STATUS_TEXT: Record<RuntimeHealthStatus, string> = {
  starting: '运行时启动中',
  connecting: '运行时握手中',
  ready: '运行时已连接',
  error: '运行时异常',
  stopped: '运行时已停止'
}

export function formatClock(iso: string | null): string {
  if (!iso) return '—'
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return '—'
  return new Intl.DateTimeFormat('zh-CN', {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false
  }).format(date)
}

export function formatHm(iso: string | null): string {
  if (!iso) return ''
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return ''
  return new Intl.DateTimeFormat('zh-CN', {
    hour: '2-digit',
    minute: '2-digit',
    hour12: false
  }).format(date)
}

export function isSameLocalDay(a: Date, b: Date): boolean {
  return (
    a.getFullYear() === b.getFullYear() &&
    a.getMonth() === b.getMonth() &&
    a.getDate() === b.getDate()
  )
}

export function formatDayLabel(iso: string): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return ''
  if (isSameLocalDay(date, new Date())) return '今天'
  return `${date.getMonth() + 1}月${date.getDate()}日`
}

export function formatStamp(iso: string | null): string {
  if (!iso) return ''
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return ''
  const day = isSameLocalDay(date, new Date()) ? '今天' : formatDayLabel(iso)
  return `${day} ${formatHm(iso)}`.trim()
}

/** 会话列表时间：今天写时刻，昨天写「昨天」，更早写星期或日期。 */
export function formatSessionTime(iso: string): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return ''
  const now = new Date()
  if (isSameLocalDay(date, now)) return formatHm(iso)
  const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1)
  if (isSameLocalDay(date, yesterday)) return '昨天'
  const days = Math.floor(
    (new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime() -
      new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime()) /
      86_400_000
  )
  if (days > 1 && days < 7) return `周${'日一二三四五六'[date.getDay()]}`
  return `${date.getMonth() + 1}月${date.getDate()}日`
}

export function formatArchiveWhen(iso: string | null): string {
  if (!iso) return ''
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return ''
  const datePart = new Intl.DateTimeFormat('zh-CN', {
    year: 'numeric',
    month: 'long',
    day: 'numeric'
  }).format(date)
  return `${datePart} ${formatHm(iso)}`.trim()
}
