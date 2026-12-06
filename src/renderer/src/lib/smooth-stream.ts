import { useCallback, useEffect, useRef, useState } from 'react'

/**
 * 让流式文本“追着”目标走。
 *
 * 模型增量经过合批后是一块一块到达的（一帧可能几十个字符）。直接把整块塞进
 * DOM，文字会一顿一顿地跳。这里用 requestAnimationFrame 把显示进度往前推：
 *
 * - 剩余字符越多，推进越快（约 60ms 追平一个突发的长块）；
 * - 目标停止增长后自动加速收尾，不会永远落后；
 * - 目标不再是当前显示文本的前缀（会话重置 / 快照校正）或流式结束时立即对齐。
 *
 * 只在浏览器窗口可见时跑 rAF；组件卸载时自动清理。
 */
export function useSmoothText(text: string, streaming: boolean, enabled = true): string {
  const [displayed, setDisplayed] = useState(text)
  const displayedRef = useRef(text)
  const targetRef = useRef(text)
  const rafRef = useRef<number | null>(null)
  const lastTickRef = useRef(0)
  const lastGrowthRef = useRef(0)

  const commit = useCallback((next: string): void => {
    if (next === displayedRef.current) return
    displayedRef.current = next
    setDisplayed(next)
  }, [])

  const stop = useCallback((): void => {
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current)
      rafRef.current = null
    }
  }, [])

  useEffect(() => {
    targetRef.current = text
    lastGrowthRef.current = performance.now()

    // 关闭平滑（系统「减少动态效果」）或这一轮已经结束：直接展示完整文本。
    if (!enabled || !streaming) {
      stop()
      commit(text)
      return
    }

    // 快照校正可能让目标变短：显示文本不能比目标多。
    if (text.length < displayedRef.current.length) {
      stop()
      commit(text)
      return
    }

    // 非追加式变化（例如切换会话、从快照恢复）没有平滑的必要。
    if (!text.startsWith(displayedRef.current)) {
      stop()
      commit(text)
      return
    }

    if (displayedRef.current.length >= text.length) return

    const tick = (now: number): void => {
      rafRef.current = null
      const target = targetRef.current
      const current = displayedRef.current

      if (current === target) return
      if (!target.startsWith(current)) {
        commit(target)
        return
      }

      const pending = target.length - current.length
      if (pending <= 0) return

      const last = lastTickRef.current || now - 16
      lastTickRef.current = now
      const dt = Math.min(64, Math.max(8, now - last))
      const idleMs = performance.now() - lastGrowthRef.current

      // 每秒推进速度 = 基础 55 字 + 剩余量的指数追平；目标安静下来后收尾加速。
      const rate = 55 + pending * 19 + (idleMs > 140 ? pending * 70 : 0)
      const step = Math.max(1, Math.min(pending, Math.floor((rate * dt) / 1000)))

      const next = target.slice(0, current.length + step)
      commit(next)
      if (next.length < targetRef.current.length) {
        rafRef.current = requestAnimationFrame(tick)
      }
    }

    lastTickRef.current = 0
    if (rafRef.current === null) {
      rafRef.current = requestAnimationFrame(tick)
    }
  }, [commit, enabled, stop, streaming, text])

  useEffect(() => stop, [stop])

  return displayed
}

/** 系统偏好：减少动态效果。为 true 时后端的平滑、入场动画都应降级为直接呈现。 */
export function usePrefersReducedMotion(): boolean {
  const [reduced, setReduced] = useState<boolean>(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false
    return window.matchMedia('(prefers-reduced-motion: reduce)').matches
  })

  useEffect(() => {
    if (typeof window.matchMedia !== 'function') return
    const query = window.matchMedia('(prefers-reduced-motion: reduce)')
    const onChange = (): void => setReduced(query.matches)
    query.addEventListener('change', onChange)
    return () => query.removeEventListener('change', onChange)
  }, [])

  return reduced
}
