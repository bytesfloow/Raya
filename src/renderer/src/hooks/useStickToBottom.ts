import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react'

/** 离底部多近算「还在跟随」。留一点余量，避免一像素误差就退出跟随。 */
const BOTTOM_THRESHOLD = 72
/** 主动平滑滚动的保护窗口：期间的 scroll 事件不改变跟随状态。 */
const SMOOTH_GRACE_MS = 700

export interface StickToBottomState {
  /** 视图是否仍然贴着底部；用户上滚后会变成 false。 */
  atBottom: boolean
  /** 回到（并继续跟随）底部。 */
  scrollToBottom: (behavior?: ScrollBehavior) => void
}

/**
 * 聊天窗口的贴底跟随。
 *
 * - 内容长高时（每次 React 渲染后）如果仍贴底，就保持贴底；
 * - 用户向上滚出阈值后停止跟随，输入 / 新消息不会把人拽回底部；
 * - 点击「回到底部」后恢复跟随；
 * - `<details>`（工具输出 / 思考块）展开不会触发 React 渲染，额外监听捕获阶段的
 *   toggle 事件补一次贴底。
 */
export function useStickToBottom(
  ref: RefObject<HTMLElement | null>
): StickToBottomState {
  const [atBottom, setAtBottom] = useState(true)
  const atBottomRef = useRef(true)
  const smoothUntilRef = useRef(0)

  const applyAtBottom = useCallback((next: boolean): void => {
    if (atBottomRef.current === next) return
    atBottomRef.current = next
    setAtBottom(next)
  }, [])

  const onScroll = useCallback((): void => {
    const el = ref.current
    if (!el) return
    if (Date.now() < smoothUntilRef.current) return
    const distance = el.scrollHeight - el.scrollTop - el.clientHeight
    applyAtBottom(distance <= BOTTOM_THRESHOLD)
  }, [applyAtBottom, ref])

  const scrollToBottom = useCallback(
    (behavior: ScrollBehavior = 'auto'): void => {
      const el = ref.current
      if (!el) return
      applyAtBottom(true)
      if (behavior === 'smooth') smoothUntilRef.current = Date.now() + SMOOTH_GRACE_MS
      el.scrollTo({ top: el.scrollHeight, behavior })
    },
    [applyAtBottom, ref]
  )

  // 每次渲染后内容都可能变高：仍在跟随就贴到底部。用 layout effect 避免闪动。
  useLayoutEffect(() => {
    const el = ref.current
    if (!el || !atBottomRef.current) return
    if (Date.now() < smoothUntilRef.current) return
    el.scrollTop = el.scrollHeight
  })

  useEffect(() => {
    const el = ref.current
    if (!el) return
    el.addEventListener('scroll', onScroll, { passive: true })
    const onToggle = (): void => {
      if (!atBottomRef.current) return
      el.scrollTop = el.scrollHeight
    }
    el.addEventListener('toggle', onToggle, true)
    return () => {
      el.removeEventListener('scroll', onScroll)
      el.removeEventListener('toggle', onToggle, true)
    }
  }, [onScroll, ref])

  return { atBottom, scrollToBottom }
}
