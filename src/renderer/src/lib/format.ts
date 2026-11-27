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
