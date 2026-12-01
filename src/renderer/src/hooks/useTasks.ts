import { useCallback, useEffect, useRef, useState } from 'react'
import type { RefObject } from 'react'
import type { TaskArchiveResult, TaskStartResult } from '@shared/ipc'
import type {
  BotRecord,
  OrganizationSnapshot,
  OrganizationView,
  StartTaskInput,
  TaskView
} from '@shared/organization'
import type { TaskConversationView } from '@shared/chat'
import { fallbackView, type ActiveView, type DraftDirectView } from '../lib/organization-view'
import { humanizeIpcError } from '../lib/ipc-error'

interface TasksOptions {
  snapshot: OrganizationSnapshot | null
  setSnapshot: (next: OrganizationSnapshot) => void
  activeView: ActiveView | null
  activeOrganization: OrganizationView | null
  activeViewRef: RefObject<ActiveView | null>
  setActiveView: (view: ActiveView) => void
  setActionError: (message: string | null) => void
  openArchive: (archiveId: string, kicker?: string) => Promise<void>
  closeArchive: () => void
  setArchiveError: (message: string | null) => void
  setArchiveNotice: (message: string | null) => void
}

export interface TasksState {
  taskError: string | null
  setTaskError: (message: string | null) => void
  pendingDeleteTask: TaskView | null
  deleteBusy: boolean
  deleteError: string | null
  deleteNotice: string | null
  setDeleteNotice: (message: string | null) => void
  taskConversation: TaskConversationView | null
  taskConversationError: string | null
  setTaskConversationError: (message: string | null) => void
  taskConversationLoading: string | null
  openTask: (task: TaskView) => void
  startTask: (input: StartTaskInput) => Promise<TaskStartResult | null>
  pickDirectBot: (bot: BotRecord) => Promise<void>
  sendDraft: (draft: DraftDirectView, text: string) => Promise<void>
  archiveTask: (task: TaskView, openDetail?: boolean) => Promise<void>
  requestDelete: (task: TaskView) => void
  confirmDelete: () => Promise<void>
  cancelDelete: () => void
  closeTaskConversation: () => void
  openTaskConversation: (taskId: string) => Promise<void>
}

/** 任务会话域：打开 / 新建 / 首条草稿 / 归档 / 删除 / 只读会话弹窗。 */
export function useTasks({
  snapshot,
  setSnapshot,
  activeView,
  activeOrganization,
  activeViewRef,
  setActiveView,
  setActionError,
  openArchive,
  closeArchive,
  setArchiveError,
  setArchiveNotice
}: TasksOptions): TasksState {
  const [taskError, setTaskError] = useState<string | null>(null)
  const [pendingDeleteTask, setPendingDeleteTask] = useState<TaskView | null>(null)
  const [deleteBusy, setDeleteBusy] = useState(false)
  const [deleteError, setDeleteError] = useState<string | null>(null)
  const [deleteNotice, setDeleteNotice] = useState<string | null>(null)
  const startingDirectRef = useRef(false)
  const draftSeqRef = useRef(0)
  const [taskConversation, setTaskConversation] = useState<TaskConversationView | null>(null)
  const [taskConversationError, setTaskConversationError] = useState<string | null>(null)
  const [taskConversationLoading, setTaskConversationLoading] = useState<string | null>(null)

  useEffect(() => {
    setTaskConversation(null)
    setTaskConversationError(null)
  }, [activeView])

  const openTask = useCallback(
    (task: TaskView): void => {
      setActionError(null)
      if (!task.canOpen) {
        setActionError(
          task.orphaned
            ? `这个会话的成员「${task.executorName}」已被删除，会话不能再打开；历史记录不会丢。`
            : `这是由「${task.dispatcherName}」开启的任务会话，用户不能进入，也不能在其中插话。`
        )
        return
      }
      closeArchive()
      setActiveView({ kind: 'task', taskId: task.id })
    },
    [closeArchive, setActionError, setActiveView]
  )

  const startTask = useCallback(
    async (input: StartTaskInput): Promise<TaskStartResult | null> => {
      setTaskError(null)
      try {
        const result = await window.raya.tasks.start(input)
        setSnapshot(result.snapshot)
        closeArchive()
        setActiveView({ kind: 'task', taskId: result.task.id })
        return result
      } catch (error) {
        setTaskError(humanizeIpcError(error))
        return null
      } finally {
        startingDirectRef.current = false
      }
    },
    [closeArchive, setActiveView, setSnapshot]
  )

  /**
   * 点选成员只打开一轮「尚未正式创建」的对话窗口：不发 IPC、不写库、不进会话列表。
   * 每次点击都用一个全新的本地 draftId，因此即使该成员已有旧会话，也总是新窗口。
   */
  const pickDirectBot = useCallback(
    async (bot: BotRecord): Promise<void> => {
      if (!snapshot) return
      const organizationId = bot.organizationId ?? snapshot.currentOrganizationId
      if (!organizationId) return
      setActionError(null)
      setTaskError(null)
      // 点头像等同于点这位成员：先切到它所属团队，否则草稿会落在当前团队之外，
      // 侧栏看不到这条会话，消息归属也和用户眼前的团队不一致。
      if (organizationId !== snapshot.currentOrganizationId) {
        try {
          const next = await window.raya.org.setCurrentOrganization(organizationId)
          setSnapshot(next)
        } catch (error) {
          setActionError(
            `切换到「${bot.name}」所在团队失败：${humanizeIpcError(error)}`
          )
          return
        }
      }
      draftSeqRef.current += 1
      closeArchive()
      setActiveView({
        kind: 'draft',
        draftId: `draft-${draftSeqRef.current}`,
        organizationId,
        botId: bot.id,
        botName: bot.name,
        botTitle: bot.title,
        botInitials: bot.initials
      })
    },
    [closeArchive, setActionError, setActiveView, setSnapshot, snapshot]
  )

  /** 草稿窗口里真正发出第一条消息时，才创建正式会话并把界面切到它。 */
  const sendDraft = useCallback(
    async (draft: DraftDirectView, text: string): Promise<void> => {
      if (startingDirectRef.current) return
      const trimmed = text.trim()
      if (!trimmed) return
      startingDirectRef.current = true
      const before = new Set((snapshot?.tasks ?? []).map((task) => task.id))
      try {
        const result = await startTask({
          organizationId: draft.organizationId,
          executorBotId: draft.botId,
          title: `与${draft.botName}的对话`,
          instructions: trimmed
        })
        if (result) return
        // 运行时可能在会话启动失败前已写入正式任务：那就把它当作已创建的会话打开。
        const next = await window.raya.org.getSnapshot()
        setSnapshot(next)
        const created = next.tasks.find(
          (task) =>
            !before.has(task.id) &&
            task.dispatcherKind === 'user' &&
            task.executorBotId === draft.botId &&
            task.title === `与${draft.botName}的对话`
        )
        if (created) setActiveView({ kind: 'task', taskId: created.id })
      } finally {
        startingDirectRef.current = false
      }
    },
    [setActiveView, setSnapshot, snapshot, startTask]
  )

  const archiveTask = useCallback(
    async (task: TaskView, openDetail = true): Promise<void> => {
      setTaskError(null)
      setArchiveError(null)
      setArchiveNotice(null)
      if (!task.canArchiveByUser) {
        setTaskError(
          `这个任务由「${task.dispatcherName}」派发，只有该派发者可以归档；你不能代替它归档。`
        )
        return
      }
      try {
        const result: TaskArchiveResult = await window.raya.tasks.archive(task.id)
        setSnapshot(result.snapshot)
        setArchiveNotice(`对话「${task.title}」已归档。`)
        if (openDetail) {
          await openArchive(result.archive.id)
        } else if (
          activeViewRef.current?.kind === 'task' &&
          activeViewRef.current.taskId === task.id
        ) {
          closeArchive()
          setActiveView(fallbackView(result.snapshot))
        }
      } catch (error) {
        setTaskError(`归档失败：${humanizeIpcError(error)}`)
      }
    },
    [
      activeViewRef,
      closeArchive,
      openArchive,
      setActiveView,
      setArchiveError,
      setArchiveNotice,
      setSnapshot
    ]
  )

  const requestDelete = useCallback((task: TaskView): void => {
    setDeleteError(null)
    setPendingDeleteTask(task)
  }, [])

  const cancelDelete = useCallback((): void => {
    if (deleteBusy) return
    setPendingDeleteTask(null)
    setDeleteError(null)
  }, [deleteBusy])

  const confirmDelete = useCallback(async (): Promise<void> => {
    const task = pendingDeleteTask
    if (!task || deleteBusy) return
    setDeleteBusy(true)
    setDeleteError(null)
    try {
      const next = await window.raya.tasks.delete(task.id)
      setSnapshot(next)
      setPendingDeleteTask(null)
      closeArchive()
      setTaskConversation(null)
      setArchiveNotice(null)
      setDeleteNotice(`对话「${task.title}」已删除。`)
      if (activeViewRef.current?.kind === 'task' && activeViewRef.current.taskId === task.id) {
        setActiveView(fallbackView(next))
      }
    } catch (error) {
      setDeleteError(humanizeIpcError(error))
    } finally {
      setDeleteBusy(false)
    }
  }, [
    activeViewRef,
    closeArchive,
    deleteBusy,
    pendingDeleteTask,
    setActiveView,
    setArchiveNotice,
    setSnapshot
  ])

  const closeTaskConversation = useCallback((): void => {
    setTaskConversation(null)
    setTaskConversationError(null)
  }, [])

  const openTaskConversation = useCallback(
    async (taskId: string): Promise<void> => {
      const organizationId = activeOrganization?.id
      if (!organizationId) return
      const target = (snapshot?.tasks ?? []).find((task) => task.id === taskId) ?? null
      if (target && (!target.canOpen || target.orphaned)) {
        setTaskConversationError(
          target.orphaned
            ? `这个任务的执行者「${target.executorName}」已被删除，任务会话不能再打开。`
            : `这个任务由「${target.dispatcherName}」派发，只有派发者可以查看会话。`
        )
        return
      }
      setTaskConversationError(null)
      setTaskConversationLoading(taskId)
      try {
        const conversation = await window.raya.tasks.getConversation(organizationId, taskId)
        setTaskConversation(conversation)
      } catch (error) {
        setTaskConversationError(`读取任务会话失败：${humanizeIpcError(error)}`)
      } finally {
        setTaskConversationLoading(null)
      }
    },
    [activeOrganization, snapshot]
  )

  return {
    taskError,
    setTaskError,
    pendingDeleteTask,
    deleteBusy,
    deleteError,
    deleteNotice,
    setDeleteNotice,
    taskConversation,
    taskConversationError,
    setTaskConversationError,
    taskConversationLoading,
    openTask,
    startTask,
    pickDirectBot,
    sendDraft,
    archiveTask,
    requestDelete,
    confirmDelete,
    cancelDelete,
    closeTaskConversation,
    openTaskConversation
  }
}
