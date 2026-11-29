import { useCallback, useEffect, useMemo, useRef, useState, type JSX } from 'react'
import type { TaskArchiveResult, TaskStartResult } from '@shared/ipc'
import type {
  ArchiveDetail,
  BotRecord,
  OrganizationSnapshot,
  OrganizationView,
  ProposalPayload,
  ProposalView,
  StartTaskInput,
  TaskView
} from '@shared/organization'
import type { TaskConversationView } from '@shared/chat'
import { chiefConversationId, taskConversationId } from '@shared/chat'
import { APP_DEV_BOT_INITIALS, APP_DEV_CONVERSATION_ID } from '@shared/apps'
import { ArchiveView as ArchiveReading } from './components/ArchiveView'
import { ChatPanel } from './components/ChatPanel'
import { ConfirmDeleteModal } from './components/ConfirmDeleteModal'
import {
  ManagementModals,
  type ManagementRequest,
  type UnarchivedBreakdown
} from './components/ManagementModals'
import { Sidebar } from './components/Sidebar'
import { SettingsPage } from './components/SettingsPage'
import type { KeyDraft } from './lib/model-settings'
import { TaskConversationModal } from './components/TaskConversationModal'
import type {
  ModelBlockInfo,
  ModelCatalogView,
  ModelSettingsOperation,
  ModelSettingsView
} from '@shared/model-settings'

/**
 * 未正式创建的用户–成员对话窗口。
 * 只存在于界面内存：点成员时打开，真正发出第一条消息时才写入正式会话。
 */
export interface DraftDirectView {
  kind: 'draft'
  /** 本次打开窗口的本地标识，仅用于 React key，不写进数据库。 */
  draftId: string
  organizationId: string
  botId: string
  botName: string
  botTitle: string
  botInitials: string
}

export type ActiveView =
  | { kind: 'main' }
  | { kind: 'app_dev' }
  | { kind: 'chief'; organizationId: string }
  | { kind: 'task'; taskId: string }
  | DraftDirectView

function humanizeIpcError(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error)
  return raw
    .replace(/^Error invoking remote method '[^']+':\s*/i, '')
    .replace(/^Error:\s*/i, '')
    .trim()
}

export default function App(): JSX.Element {
  const [snapshot, setSnapshot] = useState<OrganizationSnapshot | null>(null)
  const [activeView, setActiveView] = useState<ActiveView | null>(null)
  const [snapshotError, setSnapshotError] = useState<string | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)
  const [proposalBusy, setProposalBusy] = useState(false)
  const [proposalError, setProposalError] = useState<string | null>(null)
  const [, setTaskBusy] = useState(false)
  const [taskError, setTaskError] = useState<string | null>(null)
  const [pendingDeleteTask, setPendingDeleteTask] = useState<TaskView | null>(null)
  const [deleteBusy, setDeleteBusy] = useState(false)
  const [deleteError, setDeleteError] = useState<string | null>(null)
  const [deleteNotice, setDeleteNotice] = useState<string | null>(null)
  const startingDirectRef = useRef(false)
  const draftSeqRef = useRef(0)
  const [archiveDetail, setArchiveDetail] = useState<ArchiveDetail | null>(null)
  const [archiveKicker, setArchiveKicker] = useState('归档')
  const [archiveLoading, setArchiveLoading] = useState<string | null>(null)
  const [archiveError, setArchiveError] = useState<string | null>(null)
  const [archiveNotice, setArchiveNotice] = useState<string | null>(null)
  const [management, setManagement] = useState<ManagementRequest | null>(null)
  const [managementBusy, setManagementBusy] = useState(false)
  const [managementError, setManagementError] = useState<string | null>(null)
  const [mainPrefill, setMainPrefill] = useState<string | null>(null)
  const [mainFromEmpty, setMainFromEmpty] = useState(false)
  const [taskConversation, setTaskConversation] = useState<TaskConversationView | null>(null)
  const [taskConversationError, setTaskConversationError] = useState<string | null>(null)
  const [taskConversationLoading, setTaskConversationLoading] = useState<string | null>(null)
  const retryRef = useRef<number | null>(null)
  const activeViewRef = useRef<ActiveView | null>(null)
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

  activeViewRef.current = activeView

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

  useEffect(() => {
    if (!snapshot) return
    if (snapshot.organizations.length > 0) setMainFromEmpty(false)
    const current = activeViewRef.current
    if (!current) {
      if (snapshot.currentOrganizationId) {
        setActiveView({ kind: 'chief', organizationId: snapshot.currentOrganizationId })
      } else {
        setActiveView({ kind: 'main' })
      }
      return
    }
    if (
      current.kind === 'chief' &&
      !snapshot.organizations.some((org) => org.id === current.organizationId)
    ) {
      if (snapshot.currentOrganizationId) {
        setActiveView({ kind: 'chief', organizationId: snapshot.currentOrganizationId })
      } else {
        setActiveView({ kind: 'main' })
      }
    }
    if (current.kind === 'task' && !snapshot.tasks.some((task) => task.id === current.taskId)) {
      if (snapshot.currentOrganizationId) {
        setActiveView({ kind: 'chief', organizationId: snapshot.currentOrganizationId })
      } else {
        setActiveView({ kind: 'main' })
      }
    }
    if (
      current.kind === 'draft' &&
      !snapshot.organizations.some((org) => org.id === current.organizationId)
    ) {
      if (snapshot.currentOrganizationId) {
        setActiveView({ kind: 'chief', organizationId: snapshot.currentOrganizationId })
      } else {
        setActiveView({ kind: 'main' })
      }
    }
  }, [snapshot])

  useEffect(() => {
    setTaskConversation(null)
    setTaskConversationError(null)
  }, [activeView])

  const handleSelectMain = useCallback((): void => {
    setActionError(null)
    setArchiveDetail(null)
    setMainFromEmpty(true)
    setActiveView({ kind: 'main' })
  }, [])

  const handleSelectAppDev = useCallback((): void => {
    setActionError(null)
    setArchiveDetail(null)
    setMainFromEmpty(true)
    setActiveView({ kind: 'app_dev' })
  }, [])

  const handleSelectOrganization = useCallback(async (organizationId: string): Promise<void> => {
    setActionError(null)
    setArchiveDetail(null)
    setActiveView({ kind: 'chief', organizationId })
    try {
      const next = await window.raya.org.setCurrentOrganization(organizationId)
      setSnapshot(next)
    } catch (error) {
      setActionError(`切换团队失败：${humanizeIpcError(error)}`)
    }
  }, [])

  const handleConfirmProposal = useCallback(async (proposal: ProposalView): Promise<void> => {
    setProposalBusy(true)
    setProposalError(null)
    try {
      const next = await window.raya.org.confirmProposal(proposal.id)
      setSnapshot(next)
    } catch (error) {
      setProposalError(humanizeIpcError(error))
      try {
        const next = await window.raya.org.getSnapshot()
        setSnapshot(next)
      } catch {
        // 保持当前快照，错误已经在卡片中展示。
      }
    } finally {
      setProposalBusy(false)
    }
  }, [])

  const handleRejectProposal = useCallback(async (proposal: ProposalView): Promise<void> => {
    setProposalBusy(true)
    setProposalError(null)
    try {
      const next = await window.raya.org.rejectProposal(proposal.id)
      setSnapshot(next)
    } catch (error) {
      setProposalError(humanizeIpcError(error))
    } finally {
      setProposalBusy(false)
    }
  }, [])

  const unarchivedForBot = useCallback(
    (bot: BotRecord): UnarchivedBreakdown => {
      const tasks = (snapshot?.tasks ?? []).filter(
        (task) => task.executorBotId === bot.id && task.status !== 'archived'
      )
      return {
        total: tasks.length,
        working: tasks.filter(
          (task) => task.status === 'working' || task.status === 'dispatched'
        ).length,
        reported: tasks.filter((task) => task.status === 'reported').length,
        failed: tasks.filter((task) => task.status === 'failed').length
      }
    },
    [snapshot]
  )

  const openMemberAction = useCallback(
    (bot: BotRecord, action: 'move' | 'copy' | 'delete'): void => {
      if (!bot.organizationId) return
      setManagementError(null)
      const unarchived = unarchivedForBot(bot)
      if (action !== 'copy' && unarchived.total > 0) {
        setManagement({
          kind: 'blocked',
          bot,
          action: action === 'move' ? '移动' : '删除',
          unarchived
        })
        return
      }
      setManagement({
        kind: action === 'move' ? 'move_member' : action === 'copy' ? 'copy_member' : 'delete_member',
        bot
      })
    },
    [unarchivedForBot]
  )

  const handleManagementConfirm = useCallback(async (payload: ProposalPayload): Promise<void> => {
    setManagementBusy(true)
    setManagementError(null)
    try {
      // 界面纸面确认框与 Main bot 确认卡片共用 ProposalService 的校验与生效逻辑。
      const proposal = await window.raya.org.proposeUi(payload)
      const next = await window.raya.org.confirmProposal(proposal.id)
      setSnapshot(next)
      setManagement(null)
    } catch (error) {
      setManagementError(humanizeIpcError(error))
    } finally {
      setManagementBusy(false)
    }
  }, [])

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
    setActiveView(
      back ?? (snapshot?.currentOrganizationId ? { kind: 'chief', organizationId: snapshot.currentOrganizationId } : { kind: 'main' })
    )
  }, [snapshot])

  const handleOpenSettings = useCallback((): void => {
    settingsReturnView.current = activeViewRef.current
    setActionError(null)
    setArchiveDetail(null)
    setKeyDrafts({})
    setSettingsError(null)
    setSettingsOpenToken((token) => token + 1)
    setSettingsOpen(true)
  }, [])

  const handleCloseSettings = useCallback((): void => {
    // 「关闭设置」只负责离开设置；唯一例外是密钥有未保存草稿。
    if (Object.values(keyDrafts).some((draft) => draft.dirty)) {
      setKeyLeaveOpen(true)
      return
    }
    exitSettings()
  }, [keyDrafts, exitSettings])

  /** UI 侧即时生效：绑定 / 预选 / 默认 / 覆盖 / 密钥 / 移除都走同一条运行时路径。 */
  const handleApplyOperation = useCallback(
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

  const handleCheckBlock = useCallback(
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

  const handleKeyDraftChange = useCallback((providerId: string, text: string | null): void => {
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

  const handleLeaveSave = useCallback(async (): Promise<void> => {
    if (await saveKeyDrafts()) exitSettings()
  }, [saveKeyDrafts, exitSettings])

  const handleLeaveDiscard = useCallback((): void => {
    exitSettings()
  }, [exitSettings])

  const handleSelectMainForNewTeam = useCallback((): void => {
    setMainPrefill('请 Main bot 帮我建一个团队')
    handleSelectMain()
  }, [handleSelectMain])

  const currentOrganization = useMemo(() => {
    if (!snapshot?.currentOrganizationId) return null
    return snapshot.organizations.find((org) => org.id === snapshot.currentOrganizationId) ?? null
  }, [snapshot])

  const activeTask = useMemo((): TaskView | null => {
    if (!snapshot || activeView?.kind !== 'task') return null
    return snapshot.tasks.find((task) => task.id === activeView.taskId) ?? null
  }, [snapshot, activeView])

  const activeOrganization = useMemo(() => {
    if (!snapshot) return currentOrganization
    if (activeView?.kind === 'chief') {
      return snapshot.organizations.find((org) => org.id === activeView.organizationId) ?? null
    }
    if (activeView?.kind === 'draft') {
      return snapshot.organizations.find((org) => org.id === activeView.organizationId) ?? null
    }
    if (activeView?.kind === 'task' && activeTask) {
      return snapshot.organizations.find((org) => org.id === activeTask.organizationId) ?? null
    }
    return currentOrganization
  }, [snapshot, activeView, activeTask, currentOrganization])

  const activeChief = activeOrganization?.bots.find((bot) => bot.isChief) ?? null
  const taskExecutor = activeTask
    ? activeOrganization?.bots.find((bot) => bot.id === activeTask.executorBotId) ?? null
    : null
  const conversationId =
    activeView?.kind === 'draft'
      ? `draft:${activeView.draftId}`
      : activeView?.kind === 'main'
        ? 'main'
        : activeView?.kind === 'app_dev'
          ? APP_DEV_CONVERSATION_ID
          : activeView?.kind === 'chief'
            ? chiefConversationId(activeView.organizationId)
            : activeView?.kind === 'task'
              ? taskConversationId(activeView.taskId)
              : null

  const draftView = activeView?.kind === 'draft' ? activeView : null
  // 草稿窗口沿用任务会话的标题与空状态文案，但内部仍是本地草稿，不是正式任务。
  const chatKind: 'main' | 'app_dev' | 'chief' | 'task' =
    activeView?.kind === 'draft'
      ? 'task'
      : activeView?.kind === 'app_dev'
        ? 'app_dev'
        : activeView?.kind === 'chief'
          ? 'chief'
          : activeView?.kind === 'task'
            ? 'task'
            : 'main'

  const noTeams = snapshot !== null && snapshot.organizations.length === 0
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

  const visibleTasks = useMemo(() => {
    if (!snapshot || !activeOrganization) return []
    return snapshot.tasks.filter((task) => task.organizationId === activeOrganization.id)
  }, [snapshot, activeOrganization])

  const visibleProposals = useMemo(() => {
    if (!snapshot) return []
    const seen = new Set<string>()
    const list: ProposalView[] = []
    for (const proposal of [...snapshot.pendingProposals, ...snapshot.recentProposals]) {
      if (seen.has(proposal.id)) continue
      seen.add(proposal.id)
      list.push(proposal)
    }
    return list
  }, [snapshot])

  const openArchive = useCallback(async (archiveId: string, kicker = '归档'): Promise<void> => {
    setArchiveLoading(archiveId)
    setArchiveError(null)
    try {
      const detail = await window.raya.tasks.getArchive(archiveId)
      setArchiveKicker(kicker)
      setArchiveDetail(detail)
    } catch (error) {
      setArchiveError(`读取归档失败：${humanizeIpcError(error)}`)
    } finally {
      setArchiveLoading(null)
    }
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

  const handleOpenTask = useCallback((task: TaskView): void => {
    setActionError(null)
    if (!task.canOpen) {
      setActionError(
        `这是由「${task.dispatcherName}」开启的任务会话，用户不能进入，也不能在其中插话。`
      )
      return
    }
    setArchiveDetail(null)
    setActiveView({ kind: 'task', taskId: task.id })
  }, [])

  const handleStartTask = useCallback(
    async (input: StartTaskInput): Promise<TaskStartResult | null> => {
      setTaskBusy(true)
      setTaskError(null)
      try {
        const result = await window.raya.tasks.start(input)
        setSnapshot(result.snapshot)
        setArchiveDetail(null)
        setActiveView({ kind: 'task', taskId: result.task.id })
        return result
      } catch (error) {
        setTaskError(humanizeIpcError(error))
        return null
      } finally {
        setTaskBusy(false)
        startingDirectRef.current = false
      }
    },
    []
  )

  /**
   * 点选成员只打开一轮「尚未正式创建」的对话窗口：不发 IPC、不写库、不进会话列表。
   * 每次点击都用一个全新的本地 draftId，因此即使该成员已有旧会话，也总是新窗口。
   */
  const handlePickDirectBot = useCallback(
    (bot: BotRecord): void => {
      if (!snapshot) return
      const organizationId = bot.organizationId ?? snapshot.currentOrganizationId
      if (!organizationId) return
      draftSeqRef.current += 1
      setActionError(null)
      setTaskError(null)
      setArchiveDetail(null)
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
    [snapshot]
  )

  /** 草稿窗口里真正发出第一条消息时，才创建正式会话并把界面切到它。 */
  const handleDraftFirstSend = useCallback(
    async (draft: DraftDirectView, text: string): Promise<void> => {
      if (startingDirectRef.current) return
      const trimmed = text.trim()
      if (!trimmed) return
      startingDirectRef.current = true
      const before = new Set((snapshot?.tasks ?? []).map((task) => task.id))
      try {
        const result = await handleStartTask({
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
    [handleStartTask, snapshot]
  )

  const handleArchiveTask = useCallback(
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
      setTaskBusy(true)
      try {
        const result: TaskArchiveResult = await window.raya.tasks.archive(task.id)
        setSnapshot(result.snapshot)
        setArchiveNotice(`对话「${task.title}」已归档。`)
        if (openDetail) {
          await openArchive(result.archive.id)
        } else if (activeViewRef.current?.kind === 'task' && activeViewRef.current.taskId === task.id) {
          setArchiveDetail(null)
          setActiveView(
            result.snapshot.currentOrganizationId
              ? { kind: 'chief', organizationId: result.snapshot.currentOrganizationId }
              : { kind: 'main' }
          )
        }
      } catch (error) {
        setTaskError(`归档失败：${humanizeIpcError(error)}`)
      } finally {
        setTaskBusy(false)
      }
    },
    [openArchive]
  )

  const handleRequestDelete = useCallback((task: TaskView): void => {
    setDeleteError(null)
    setPendingDeleteTask(task)
  }, [])

  const handleConfirmDelete = useCallback(async (): Promise<void> => {
    const task = pendingDeleteTask
    if (!task || deleteBusy) return
    setDeleteBusy(true)
    setDeleteError(null)
    try {
      const next = await window.raya.tasks.delete(task.id)
      setSnapshot(next)
      setPendingDeleteTask(null)
      setArchiveDetail(null)
      setTaskConversation(null)
      setArchiveNotice(null)
      setDeleteNotice(`对话「${task.title}」已删除。`)
      if (activeViewRef.current?.kind === 'task' && activeViewRef.current.taskId === task.id) {
        setActiveView(
          next.currentOrganizationId
            ? { kind: 'chief', organizationId: next.currentOrganizationId }
            : { kind: 'main' }
        )
      }
    } catch (error) {
      setDeleteError(humanizeIpcError(error))
    } finally {
      setDeleteBusy(false)
    }
  }, [pendingDeleteTask, deleteBusy])

  const handleOpenTaskConversation = useCallback(
    async (taskId: string): Promise<void> => {
      const organizationId = activeOrganization?.id
      if (!organizationId) return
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
    [activeOrganization]
  )

  return (
    <div
      className="app-shell"
      data-task-conversation-loading={taskConversationLoading ? 'true' : 'false'}
    >
      <Sidebar
        snapshot={snapshot}
        activeView={activeView}
        onSelectMain={handleSelectMain}
        onSelectAppDev={handleSelectAppDev}
        onSelectOrganization={(organizationId) => void handleSelectOrganization(organizationId)}
        onSelectTask={handleOpenTask}
        onPickNewTaskBot={handlePickDirectBot}
        onArchiveTask={(task) => void handleArchiveTask(task, false)}
        onDeleteTask={handleRequestDelete}
        onMoveMember={(bot) => openMemberAction(bot, 'move')}
        onCopyMember={(bot) => openMemberAction(bot, 'copy')}
        onDeleteMember={(bot) => openMemberAction(bot, 'delete')}
        onCopyOrganization={(organization: OrganizationView) =>
          setManagement({ kind: 'copy_organization', organization })
        }
        onDeleteOrganization={(organization: OrganizationView) =>
          setManagement({ kind: 'delete_organization', organization })
        }
        settingsOpen={settingsOpen}
        onOpenSettings={handleOpenSettings}
      />

      {settingsOpen ? (
        <div className="main settings-shell" data-settings-shell>
          <header className="settings-head">
            <div className="settings-head-row">
              <h1>设置</h1>
              <button
                type="button"
                className="settings-close"
                data-settings-close
                onClick={handleCloseSettings}
              >
                关闭设置
              </button>
            </div>
            <div className="sub" data-settings-subtitle>
              预选、默认模型和覆盖会立即生效。密钥需单独保存。
            </div>
          </header>
          <SettingsPage
            key={settingsOpenToken}
            catalog={settingsCatalog}
            settings={settingsSettings}
            snapshot={snapshot}
            busy={settingsBusy}
            error={settingsError}
            keyDrafts={keyDrafts}
            keyLeaveOpen={keyLeaveOpen}
            onKeyDraftChange={handleKeyDraftChange}
            onApplyOperation={handleApplyOperation}
            onCheckBlock={handleCheckBlock}
            onCancelKeyLeave={() => setKeyLeaveOpen(false)}
            onRequestClose={handleCloseSettings}
          />
        </div>
      ) : showNoTeams ? (
        <div className="main no-teams" data-no-teams>
          <header className="chat-head">
            <div>
              <h1>还没有团队</h1>
              <div className="sub">去和 Main bot 建立一个新团队</div>
            </div>
          </header>
          <div className="no-teams-body">
            <div className="no-teams-card">
              <h2>还没有团队</h2>
              <p>
                当前没有可切换的团队。和 Main bot 说一声，就可以建一个新团队，再把成员加进去。
              </p>
              <button
                className="btn btn-ghost"
                type="button"
                data-ask-main-team
                onClick={handleSelectMainForNewTeam}
              >
                请 Main bot 帮我建一个团队
              </button>
            </div>
          </div>
        </div>
      ) : archiveDetail ? (
        <div className="main">
          <ArchiveReading
            detail={archiveDetail}
            kicker={archiveKicker}
            onBack={() => setArchiveDetail(null)}
          />
        </div>
      ) : showWorkspace ? (
        <ChatPanel
          key={conversationId}
          conversationId={conversationId}
          kind={chatKind}
          subjectName={
            draftView
              ? draftView.botName
              : activeView.kind === 'main'
                ? snapshot.mainBot.name
                : activeView.kind === 'app_dev'
                  ? snapshot.appDevBot.name
                  : activeView.kind === 'chief'
                    ? activeChief!.name
                    : activeTask!.executorName
          }
          subjectTitle={
            draftView
              ? draftView.botTitle
              : activeView.kind === 'main'
                ? snapshot.mainBot.title
                : activeView.kind === 'app_dev'
                  ? snapshot.appDevBot.title
                  : activeView.kind === 'chief'
                    ? activeChief!.title
                    : taskExecutor?.title ?? '任务执行者'
          }
          subjectInitials={
            draftView
              ? draftView.botInitials
              : activeView.kind === 'main'
                ? snapshot.mainBot.initials
                : activeView.kind === 'app_dev'
                  ? APP_DEV_BOT_INITIALS
                  : activeView.kind === 'chief'
                    ? activeChief!.initials
                    : taskExecutor?.initials ?? activeTask!.executorName.slice(0, 2)
          }
          organizationId={
            draftView
              ? draftView.organizationId
              : activeView.kind === 'chief'
                ? activeView.organizationId
                : activeView.kind === 'task'
                  ? activeTask!.organizationId
                  : null
          }
          organizationName={
            activeView.kind === 'main' || activeView.kind === 'app_dev'
              ? null
              : (activeOrganization?.name ?? '未知团队')
          }
          chiefBotId={activeView.kind === 'chief' ? activeChief!.id : null}
          task={activeTask}
          tasks={visibleTasks}
          taskEvents={snapshot.taskEvents}
          proposals={visibleProposals}
          proposalBusy={proposalBusy}
          proposalError={proposalError}
          onConfirmProposal={(proposal) => void handleConfirmProposal(proposal)}
          onRejectProposal={(proposal) => void handleRejectProposal(proposal)}
          onArchiveTask={(item) => void handleArchiveTask(item)}
          onDeleteTask={handleRequestDelete}
          archiveLoadingId={archiveLoading}
          onOpenTaskConversation={(taskId) => void handleOpenTaskConversation(taskId)}
          prefillDraft={draftView ? null : mainPrefill}
          uncreated={
            draftView
              ? { onFirstSend: (text) => void handleDraftFirstSend(draftView, text) }
              : null
          }
        />
      ) : (
        <div className="main">
          <div className="workspace-loading">
            <h1>
              {snapshotError
                ? '团队数据加载失败'
                : activeView?.kind === 'task'
                  ? '任务会话不可用'
                  : '正在读取 Raya 数据…'}
            </h1>
            <p>
              {snapshotError ??
                (activeView?.kind === 'task'
                  ? '该任务可能已不存在，或不是由你开启的任务会话。'
                  : '正在连接后台运行时，加载团队、bot 与任务状态。')}
            </p>
            {snapshotError ? (
              <button className="btn btn-primary" type="button" onClick={() => void loadSnapshot()}>
                重新加载
              </button>
            ) : null}
          </div>
        </div>
      )}

      {keyLeaveOpen && settingsOpen ? (
        <div className="compose-backdrop" data-settings-backdrop>
          <section
            className="compose-sheet confirm-sheet settings-confirm"
            role="dialog"
            aria-modal="true"
            data-settings-key-unsaved
          >
            <h2>密钥有未保存的更改</h2>
            <p className="lead">
              要先保存密钥再离开，还是放弃这次填写？已填写的密钥不会出现在这条说明里。
            </p>
            <div className="compose-actions">
              <button
                type="button"
                className="btn btn-ghost"
                data-settings-key-leave-cancel
                disabled={settingsBusy}
                onClick={() => setKeyLeaveOpen(false)}
              >
                取消
              </button>
              <button
                type="button"
                className="btn btn-ghost"
                data-settings-key-leave-discard
                onClick={handleLeaveDiscard}
              >
                不保存
              </button>
              <button
                type="button"
                className="btn btn-primary"
                data-settings-key-leave-save
                disabled={settingsBusy}
                onClick={() => void handleLeaveSave()}
              >
                保存密钥
              </button>
            </div>
          </section>
        </div>
      ) : null}

      {pendingDeleteTask ? (
        <ConfirmDeleteModal
          task={pendingDeleteTask}
          busy={deleteBusy}
          error={deleteError}
          onCancel={() => {
            if (deleteBusy) return
            setPendingDeleteTask(null)
            setDeleteError(null)
          }}
          onConfirm={() => void handleConfirmDelete()}
        />
      ) : null}

      {management && snapshot ? (
        <ManagementModals
          request={management}
          organizations={snapshot.organizations}
          tasks={snapshot.tasks}
          busy={managementBusy}
          error={managementError}
          onCancel={() => {
            if (managementBusy) return
            setManagement(null)
            setManagementError(null)
          }}
          onConfirm={(payload) => void handleManagementConfirm(payload)}
        />
      ) : null}

      {taskConversation ? (
        <TaskConversationModal
          conversation={taskConversation}
          onClose={() => {
            setTaskConversation(null)
            setTaskConversationError(null)
          }}
        />
      ) : null}

      {taskConversationError ? (
        <div className="app-toast is-error" role="status">
          {taskConversationError}
          <button type="button" onClick={() => setTaskConversationError(null)}>
            关闭
          </button>
        </div>
      ) : null}

      {archiveError ? (
        <div className="app-toast is-error" role="status">
          {archiveError}
          <button type="button" onClick={() => setArchiveError(null)}>
            关闭
          </button>
        </div>
      ) : null}

      {archiveNotice ? (
        <div className="app-toast" role="status">
          {archiveNotice}
          <button type="button" onClick={() => setArchiveNotice(null)}>
            关闭
          </button>
        </div>
      ) : null}

      {deleteNotice ? (
        <div className="app-toast" role="status">
          {deleteNotice}
          <button type="button" onClick={() => setDeleteNotice(null)}>
            关闭
          </button>
        </div>
      ) : null}

      {(actionError || taskError) && !pendingDeleteTask ? (
        <div className="app-toast is-error" role="status">
          {taskError ?? actionError}
          <button
            type="button"
            onClick={() => {
              setActionError(null)
              setProposalError(null)
              setTaskError(null)
            }}
          >
            关闭
          </button>
        </div>
      ) : null}
    </div>
  )
}
