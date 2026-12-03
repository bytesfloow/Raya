import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { RefObject } from 'react'
import type {
  BotRecord,
  OrganizationSnapshot,
  OrganizationView,
  ProposalView,
  TaskEventView,
  TaskView
} from '@shared/organization'
import {
  activeOrganizationOf,
  activeTaskOf,
  businessOrganizations,
  chatSubject,
  conversationMeta,
  fallbackView,
  isBusinessOrganization,
  restoredView,
  visibleProposals as collectVisibleProposals,
  visibleTasks as tasksInOrganization,
  type ActiveView,
  type ChatKind,
  type ChatSubject,
  type DraftDirectView
} from '../lib/organization-view'
import { humanizeIpcError } from '../lib/ipc-error'

interface ChatViewOptions {
  snapshot: OrganizationSnapshot | null
  setSnapshot: (next: OrganizationSnapshot) => void
  closeArchive: () => void
}

export interface ChatViewState {
  activeView: ActiveView | null
  activeViewRef: RefObject<ActiveView | null>
  setActiveView: (view: ActiveView) => void
  actionError: string | null
  setActionError: (message: string | null) => void
  mainPrefill: string | null
  clearMainPrefill: () => void
  mainFromEmpty: boolean
  activeTask: TaskView | null
  activeOrganization: OrganizationView | null
  activeChief: BotRecord | null
  taskExecutor: BotRecord | null
  draftView: DraftDirectView | null
  conversationId: string | null
  chatKind: ChatKind
  showNoTeams: boolean
  showWorkspace: boolean
  subject: ChatSubject | null
  visibleTasks: TaskView[]
  visibleProposals: ProposalView[]
  taskEvents: TaskEventView[]
  selectMain: () => void
  selectAppDev: () => void
  selectOrganization: (organizationId: string) => Promise<void>
  selectMainForNewTeam: () => void
}

/** 当前视图（Main / 应用开发 / Chief / 任务 / 草稿）与由它推导出的画面数据。 */
export function useChatView({
  snapshot,
  setSnapshot,
  closeArchive
}: ChatViewOptions): ChatViewState {
  const [activeView, setActiveView] = useState<ActiveView | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)
  const [mainPrefill, setMainPrefill] = useState<string | null>(null)
  const [mainFromEmpty, setMainFromEmpty] = useState(false)
  const activeViewRef = useRef<ActiveView | null>(null)

  // 渲染期直接赋值：异步回调必须立刻读到最新视图，不能等 effect。
  activeViewRef.current = activeView

  useEffect(() => {
    if (!snapshot) return
    if (businessOrganizations(snapshot).length > 0) setMainFromEmpty(false)
    const current = activeViewRef.current
    if (!current) {
      // 启动（或快照第一次到达）时回到上次的活动会话；不可访问则回落 Chief。
      setActiveView(restoredView(snapshot) ?? fallbackView(snapshot))
      return
    }
    const organizationOf = (organizationId: string): OrganizationView | null =>
      snapshot.organizations.find((org) => org.id === organizationId) ?? null
    if (
      current.kind === 'chief' &&
      !isBusinessOrganization(organizationOf(current.organizationId))
    ) {
      setActiveView(fallbackView(snapshot))
    }
    if (current.kind === 'task' && !snapshot.tasks.some((task) => task.id === current.taskId)) {
      setActiveView(fallbackView(snapshot))
    }
    if (
      current.kind === 'draft' &&
      !isBusinessOrganization(organizationOf(current.organizationId))
    ) {
      setActiveView(fallbackView(snapshot))
    }
  }, [snapshot])

  const selectMain = useCallback((): void => {
    setActionError(null)
    closeArchive()
    setMainFromEmpty(true)
    setActiveView({ kind: 'main' })
  }, [closeArchive])

  const selectAppDev = useCallback((): void => {
    setActionError(null)
    closeArchive()
    setMainFromEmpty(true)
    setActiveView({ kind: 'app_dev' })
  }, [closeArchive])

  const selectOrganization = useCallback(
    async (organizationId: string): Promise<void> => {
      setActionError(null)
      closeArchive()
      setActiveView({ kind: 'chief', organizationId })
      try {
        const next = await window.raya.org.setCurrentOrganization(organizationId)
        setSnapshot(next)
      } catch (error) {
        setActionError(`切换团队失败：${humanizeIpcError(error)}`)
      }
    },
    [closeArchive, setSnapshot]
  )

  const selectMainForNewTeam = useCallback((): void => {
    setMainPrefill('请 Main bot 帮我建一个团队')
    selectMain()
  }, [selectMain])

  const clearMainPrefill = useCallback((): void => setMainPrefill(null), [])

  const activeTask = useMemo(
    (): TaskView | null => activeTaskOf(snapshot, activeView),
    [snapshot, activeView]
  )

  const activeOrganization = useMemo(
    () => activeOrganizationOf(snapshot, activeView, activeTask),
    [snapshot, activeView, activeTask]
  )

  const activeChief = activeOrganization?.bots.find((bot) => bot.isChief) ?? null
  const taskExecutor = activeTask
    ? (activeOrganization?.bots.find((bot) => bot.id === activeTask.executorBotId) ?? null)
    : null

  const draftView = activeView?.kind === 'draft' ? activeView : null
  const { conversationId, kind: chatKind } = conversationMeta(activeView)

  const noTeams = snapshot !== null && businessOrganizations(snapshot).length === 0
  const showNoTeams = noTeams && !mainFromEmpty

  const showWorkspace =
    snapshot &&
    activeView &&
    conversationId &&
    (activeView.kind === 'main' ||
      activeView.kind === 'app_dev' ||
      activeView.kind === 'draft' ||
      (activeView.kind === 'chief' && activeOrganization && activeChief) ||
      (activeView.kind === 'task' && activeTask))

  const subject =
    showWorkspace && activeView && snapshot
      ? chatSubject(activeView, snapshot, activeChief, taskExecutor)
      : null

  const visibleTasks = useMemo(
    () => tasksInOrganization(snapshot, activeOrganization),
    [snapshot, activeOrganization]
  )

  const visibleProposals = useMemo(() => collectVisibleProposals(snapshot), [snapshot])

  return {
    activeView,
    activeViewRef,
    setActiveView,
    actionError,
    setActionError,
    mainPrefill,
    clearMainPrefill,
    mainFromEmpty,
    activeTask,
    activeOrganization,
    activeChief,
    taskExecutor,
    draftView,
    conversationId,
    chatKind,
    showNoTeams,
    showWorkspace: Boolean(showWorkspace),
    subject,
    visibleTasks,
    visibleProposals,
    taskEvents: snapshot?.taskEvents ?? [],
    selectMain,
    selectAppDev,
    selectOrganization,
    selectMainForNewTeam
  }
}