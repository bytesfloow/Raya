import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type JSX,
  type KeyboardEvent as ReactKeyboardEvent
} from 'react'
import {
  MAIN_CONVERSATION_ID,
  isChiefConversationId,
  isTaskConversationId,
  organizationIdFromConversation,
  taskConversationId,
  taskIdFromConversation,
  type ChatEvent
} from '@shared/chat'
import { APP_DEV_BOT_INITIALS, APP_DEV_CONVERSATION_ID } from '@shared/apps'
import type {
  BotRecord,
  OrganizationSnapshot,
  OrganizationView,
  ProposalView,
  TaskView
} from '@shared/organization'
import type { ActiveView } from '../App'
import { formatSessionTime } from '../lib/format'
import { businessOrganizations } from '../lib/organization-view'
import { PendingProposalsPanel } from './PendingProposalsPanel'

interface SidebarProps {
  snapshot: OrganizationSnapshot | null
  activeView: ActiveView | null
  onSelectMain: () => void
  onSelectAppDev: () => void
  onSelectOrganization: (organizationId: string) => void
  onSelectTask: (task: TaskView) => void
  onPickNewTaskBot: (bot: BotRecord) => void
  onArchiveTask: (task: TaskView) => void
  onDeleteTask: (task: TaskView) => void
  onMoveMember: (bot: BotRecord) => void
  onCopyMember: (bot: BotRecord) => void
  onDeleteMember: (bot: BotRecord) => void
  onCopyOrganization: (organization: OrganizationView) => void
  onDeleteOrganization: (organization: OrganizationView) => void
  proposalBusy: Record<string, boolean>
  proposalErrors: Record<string, string>
  canOpenProposal: (proposal: ProposalView) => boolean
  onOpenProposal: (proposal: ProposalView) => void
  onConfirmProposal: (proposal: ProposalView) => void
  onRejectProposal: (proposal: ProposalView) => void
  settingsOpen: boolean
  onOpenSettings: () => void
}

interface SessionPreview {
  text: string
  at: string | null
}

interface ItemMenu {
  kind: 'task' | 'member' | 'org'
  id: string
  left: number
  top: number
}

const WORKER_ORDER = ['审查', '架构师', '开发']
const MAX_CARD_MEMBERS = 8
const VISIBLE_CARD_MEMBERS = 7

function initialOf(name: string): string {
  return Array.from(name.trim())[0] ?? '?'
}

function ongoingCount(snapshot: OrganizationSnapshot | null, organizationId: string): number {
  return (snapshot?.tasks ?? []).filter(
    (task) =>
      task.organizationId === organizationId &&
      (task.status === 'dispatched' || task.status === 'working')
  ).length
}

function workerSort(a: BotRecord, b: BotRecord): number {
  const ai = WORKER_ORDER.indexOf(a.name)
  const bi = WORKER_ORDER.indexOf(b.name)
  if (ai === -1 && bi === -1) return a.name.localeCompare(b.name, 'zh-CN')
  if (ai === -1) return 1
  if (bi === -1) return -1
  return ai - bi
}

export function Sidebar({
  snapshot,
  activeView,
  onSelectMain,
  onSelectAppDev,
  onSelectOrganization,
  onSelectTask,
  onPickNewTaskBot,
  onArchiveTask,
  onDeleteTask,
  onMoveMember,
  onCopyMember,
  onDeleteMember,
  onCopyOrganization,
  onDeleteOrganization,
  proposalBusy,
  proposalErrors,
  canOpenProposal,
  onOpenProposal,
  onConfirmProposal,
  onRejectProposal,
  settingsOpen,
  onOpenSettings
}: SidebarProps): JSX.Element {
  const [filterText, setFilterText] = useState('')
  const [filterVisible, setFilterVisible] = useState(false)
  const [previews, setPreviews] = useState<Record<string, SessionPreview>>({})
  const [itemMenu, setItemMenu] = useState<ItemMenu | null>(null)
  const rootRef = useRef<HTMLElement>(null)
  const sessionListRef = useRef<HTMLDivElement>(null)
  const menuRef = useRef<HTMLDivElement>(null)

  /** 团队列表只含业务团队；系统团队的唯一入口是上面的「系统」分组。 */
  const organizations = businessOrganizations(snapshot)
  // 快照未到时不要渲染「还没有直达会话」这类与真实数据相反的空态，改用骨架占位。
  const loading = snapshot === null
  const currentOrganization =
    organizations.find((org) => org.id === snapshot?.currentOrganizationId) ??
    organizations[0] ??
    null

  const displayedOrganization = (() => {
    if (!snapshot) return currentOrganization
    if (activeView?.kind === 'chief') {
      return organizations.find((org) => org.id === activeView.organizationId) ?? currentOrganization
    }
    if (activeView?.kind === 'task') {
      const task = snapshot.tasks.find((item) => item.id === activeView.taskId)
      return task
        ? organizations.find((org) => org.id === task.organizationId) ?? currentOrganization
        : currentOrganization
    }
    return currentOrganization
  })()

  /** 活动会话：只看当前团队、用户自己发起、未归档的直达对话，按最近活动时间扁平排列。 */
  const directTasks = useMemo(() => {
    const list = (snapshot?.tasks ?? []).filter((task) => {
      if (task.dispatcherKind !== 'user' || task.status === 'archived') return false
      // 成员被删除的会话仍列出来（用户要能看见并理解发生了什么），但不能进入。
      if (!task.canOpen && !task.orphaned) return false
      if (displayedOrganization && task.organizationId !== displayedOrganization.id) return false
      return true
    })
    return list.slice().sort((a, b) => {
      const aAt = previews[a.id]?.at ?? a.updatedAt
      const bAt = previews[b.id]?.at ?? b.updatedAt
      return bAt.localeCompare(aAt)
    })
  }, [snapshot, displayedOrganization, previews])

  const visibleTasks = useMemo(() => {
    const query = filterText.trim().toLocaleLowerCase()
    if (!query) return directTasks
    return directTasks.filter((task) =>
      `${task.title} ${task.executorName}`.toLocaleLowerCase().includes(query)
    )
  }, [directTasks, filterText])

  const mainActive = !settingsOpen && activeView?.kind === 'main'
  const appDevActive = !settingsOpen && activeView?.kind === 'app_dev'
  const pendingCount = (snapshot?.pendingProposals ?? []).filter(
    (proposal) => proposal.conversationId === 'main'
  ).length
  const appDevPendingCount = (snapshot?.pendingProposals ?? []).filter(
    (proposal) => proposal.conversationId === APP_DEV_CONVERSATION_ID
  ).length

  /** 跨会话索引里的归属：点名的会话 / 团队，而不是笼统的「确认面板」。 */
  const proposalLocation = (proposal: ProposalView): string => {
    const conversationId = proposal.conversationId
    if (conversationId === MAIN_CONVERSATION_ID) return 'Main bot'
    if (conversationId === APP_DEV_CONVERSATION_ID) return '应用开发'
    if (isChiefConversationId(conversationId)) {
      const organizationId = organizationIdFromConversation(conversationId)
      const organization = organizations.find((org) => org.id === organizationId)
      return organization ? `${organization.name} · Chief` : '团队 Chief'
    }
    if (isTaskConversationId(conversationId)) {
      const taskId = taskIdFromConversation(conversationId)
      const task = snapshot?.tasks.find((item) => item.id === taskId)
      return task ? task.title : '成员会话'
    }
    return '确认面板'
  }

  /**
   * 会话预览：按会话 id 集合一次批量拉取（一个团队 = 1 次 IPC），
   * 之后只靠 chat-state 事件在本地更新，**不再逐条读完整会话状态**。
   * 逐条读会把每条会话都实例化成一次会话装配，几十条会话同时读会拖住 runtime 单循环。
   */
  const previewIds = useMemo(
    () => directTasks.map((task) => task.id).sort().join('|'),
    [directTasks]
  )
  useEffect(() => {
    const api = window.raya
    if (!api?.chat || !previewIds) {
      setPreviews({})
      return
    }
    let active = true
    const ids = previewIds.split('|').filter(Boolean)
    void api.chat
      .getPreviews(ids.map(taskConversationId))
      .then((list) => {
        if (!active) return
        const entries: Record<string, SessionPreview> = {}
        for (const preview of list) {
          const id = taskIdFromConversation(preview.conversationId)
          if (id) entries[id] = { text: preview.text, at: preview.at }
        }
        setPreviews(entries)
      })
      .catch(() => {
        // 读不到就保留现有缓存（首次为空时显示骨架），不把「还没有消息」当成事实写出去。
      })
    return () => {
      active = false
    }
  }, [previewIds])

  useEffect(() => {
    const api = window.raya
    if (!api?.chat) return
    return api.chat.onEvent((event: ChatEvent) => {
      // 只有落定的完整状态才更新预览：流式增量一来就重拉会让侧栏自激。
      if (event.type !== 'state') return
      const conversationId = event.state.conversationId
      if (!isTaskConversationId(conversationId)) return
      const taskId = taskIdFromConversation(conversationId)
      if (!taskId) return
      const messages = event.state.messages.filter(
        (message) => message.role !== 'system' && message.text.trim().length > 0
      )
      const last = messages[messages.length - 1]
      const next: SessionPreview = {
        text: last?.text.replace(/\s+/g, ' ').trim() ?? '',
        at: last?.createdAt ?? null
      }
      setPreviews((current) => {
        const previous = current[taskId]
        if (previous && previous.text === next.text && previous.at === next.at) return current
        return { ...current, [taskId]: next }
      })
    })
  }, [])

  /** 筛选框只在会话区超过一屏时出现，少量会话直接列出。 */
  useLayoutEffect(() => {
    const element = sessionListRef.current
    if (!element) return
    const measure = (): void => {
      if (filterText) return
      if (filterVisible) {
        if (element.scrollHeight <= element.clientHeight - 24) setFilterVisible(false)
      } else if (element.scrollHeight > element.clientHeight + 2) {
        setFilterVisible(true)
      }
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    return () => observer.disconnect()
  }, [directTasks.length, filterVisible, filterText])

  useEffect(() => {
    if (!itemMenu) return
    const onPointer = (event: MouseEvent): void => {
      const target = event.target as Node
      if (rootRef.current?.contains(target)) {
        if (menuRef.current?.contains(target)) return
      }
      setItemMenu(null)
    }
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') setItemMenu(null)
    }
    document.addEventListener('mousedown', onPointer)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onPointer)
      document.removeEventListener('keydown', onKey)
    }
  }, [itemMenu])

  const menuTask =
    itemMenu?.kind === 'task'
      ? (snapshot?.tasks.find((task) => task.id === itemMenu.id) ?? null)
      : null
  const menuBot =
    itemMenu?.kind === 'member'
      ? (organizations
          .flatMap((organization) => organization.bots)
          .find((bot) => bot.id === itemMenu.id) ?? null)
      : null
  const menuOrganization =
    itemMenu?.kind === 'org'
      ? organizations.find((organization) => organization.id === itemMenu.id) ?? null
      : null

  /** 右键菜单出现在指针附近，必要时向内 / 向上翻，不超出窗口。 */
  const openMenu = (
    kind: ItemMenu['kind'],
    id: string,
    clientX: number,
    clientY: number,
    height: number
  ): void => {
    const width = 176
    const left = Math.max(8, Math.min(clientX, window.innerWidth - width - 12))
    const top = Math.max(8, Math.min(clientY, window.innerHeight - height - 12))
    setItemMenu({ kind, id, left, top })
  }

  const handleSessionKey = (event: ReactKeyboardEvent<HTMLDivElement>, task: TaskView): void => {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault()
      onSelectTask(task)
    }
  }

  return (
    <aside
      className="sidebar"
      aria-label="团队与对话"
      data-organization-id={displayedOrganization?.id ?? ''}
      ref={rootRef}
    >
      <div className="system-block">
        <div className="nav-label">系统</div>
        <button
          type="button"
          className={`nav-item nav-main${mainActive ? ' active' : ''}`}
          data-main-bot-entry
          onClick={onSelectMain}
        >
          <span className="avatar">{snapshot?.mainBot.initials ?? 'MB'}</span>
          <span className="label">
            <span>{snapshot?.mainBot.name ?? 'Main bot'}</span>
            <span className="nav-sub">{snapshot?.mainBot.title ?? '系统首席'}</span>
          </span>
          {pendingCount > 0 && !mainActive ? (
            <span className="pending-dot" title={`${pendingCount} 项待确认`} />
          ) : null}
        </button>
        <button
          type="button"
          className={`nav-item nav-app-dev${appDevActive ? ' active' : ''}`}
          data-app-dev-entry
          onClick={onSelectAppDev}
        >
          <span className="avatar">{APP_DEV_BOT_INITIALS}</span>
          <span className="label">
            <span>{snapshot?.appDevBot.name ?? '应用开发'}</span>
          </span>
          {appDevPendingCount > 0 && !appDevActive ? (
            <span className="pending-dot" title={`${appDevPendingCount} 项待确认`} />
          ) : null}
        </button>
        <PendingProposalsPanel
          proposals={snapshot?.pendingProposals ?? []}
          busy={proposalBusy}
          errors={proposalErrors}
          locationOf={proposalLocation}
          canOpen={canOpenProposal}
          onOpen={onOpenProposal}
          onConfirm={onConfirmProposal}
          onReject={onRejectProposal}
        />
      </div>

      {snapshot && organizations.length === 0 ? null : (
      <div className="team-block">
        <div className="nav-label">团队</div>
        <nav className="team-cards" aria-label="团队，点击卡片切换">
          {loading ? (
            <div className="side-skeleton" data-sidebar-skeleton aria-hidden="true">
              <span className="sk-line" />
              <span className="sk-line is-mid" />
              <span className="sk-line is-short" />
            </div>
          ) : null}
          {organizations.map((organization) => {
            const organizationChief = organization.bots.find((bot) => bot.isChief) ?? null
            const members = organization.bots
              .filter((bot) => !bot.isChief)
              .slice()
              .sort(workerSort)
            const visibleMembers =
              members.length > MAX_CARD_MEMBERS ? members.slice(0, VISIBLE_CARD_MEMBERS) : members
            const foldedMembers =
              members.length > MAX_CARD_MEMBERS ? members.slice(VISIBLE_CARD_MEMBERS) : []
            const ongoing = ongoingCount(snapshot, organization.id)
            const isCurrent = organization.id === snapshot?.currentOrganizationId
            const isDisplayed = organization.id === displayedOrganization?.id
            const openTeam = (): void => onSelectOrganization(organization.id)
            return (
              <div
                key={organization.id}
                className={`team-card${isCurrent ? ' is-current' : ''}`}
                role="button"
                tabIndex={0}
                data-team-card
                data-org-id={organization.id}
                data-org-name={organization.name}
                aria-current={isCurrent ? 'true' : undefined}
                aria-label={`${organization.name}，${
                  ongoing > 0 ? `${ongoing} 个任务进行中，` : ''
                }共 ${organization.bots.length} 位成员`}
                onClick={openTeam}
                onKeyDown={(event) => {
                  if (event.target !== event.currentTarget) return
                  if (event.key === 'Enter' || event.key === ' ') {
                    event.preventDefault()
                    openTeam()
                  }
                }}
                onContextMenu={(event) => {
                  event.preventDefault()
                  openMenu('org', organization.id, event.clientX, event.clientY, 88)
                }}
              >
                {isCurrent ? <span className="current-bar" aria-hidden="true" /> : null}
                <span className="card-head">
                  <span className="team-name">{organization.name}</span>
                  {ongoing > 0 ? <span className="count">{ongoing} 进行中</span> : null}
                </span>
                <span
                  className="chief-row"
                  data-nav={isDisplayed ? 'chief' : undefined}
                  data-member-chief
                >
                  <span className="avatar chief" aria-hidden="true">
                    {organizationChief ? initialOf(organizationChief.name) : '—'}
                  </span>
                  <span className="chief-name">{organizationChief?.name ?? '未设 Chief'}</span>
                  {organizationChief?.title ? (
                    <span className="chief-title">{organizationChief.title}</span>
                  ) : null}
                </span>
                <span className="member-row">
                  {members.length === 0 ? (
                    <span className="member-empty">暂无其他成员</span>
                  ) : (
                    <>
                      {visibleMembers.map((bot, index) => (
                        <button
                          type="button"
                          key={bot.id}
                          className={`avatar member t${(index % 6) + 1}`}
                          data-name={bot.name}
                          data-member-bot={bot.name}
                          data-start-task-bot={bot.id}
                          title={`${bot.name} · ${bot.title}`}
                          aria-label={`和 ${bot.name} 开始新会话`}
                          onClick={(event) => {
                            event.stopPropagation()
                            onPickNewTaskBot(bot)
                          }}
                          onContextMenu={(event) => {
                            event.preventDefault()
                            event.stopPropagation()
                            openMenu('member', bot.id, event.clientX, event.clientY, 124)
                          }}
                        >
                          {initialOf(bot.name)}
                        </button>
                      ))}
                      {foldedMembers.length > 0 ? (
                        <span
                          className="more-chip"
                          title={foldedMembers.map((bot) => bot.name).join('、')}
                        >
                          +{foldedMembers.length}
                        </span>
                      ) : null}
                    </>
                  )}
                </span>
              </div>
            )
          })}
        </nav>
      </div>
      )}

      {snapshot && organizations.length === 0 ? null : (
      <>
      <div className="team-session-rule" role="separator" aria-hidden="true" data-session-rule />

      <div className="session-block">
        <div className="nav-label">与成员的会话</div>
        {filterVisible ? (
          <input
            className="session-search"
            data-session-filter
            type="search"
            value={filterText}
            placeholder="筛选会话"
            aria-label="筛选会话"
            onChange={(event) => setFilterText(event.target.value)}
          />
        ) : null}

        {directTasks.length === 0 ? (
          loading ? (
            <div className="side-skeleton" data-sidebar-skeleton aria-hidden="true">
              <span className="sk-line" />
              <span className="sk-line is-mid" />
              <span className="sk-line is-short" />
            </div>
          ) : (
            <div className="session-empty" data-session-empty>
              还没有直达会话。请点其他成员开始一轮。
            </div>
          )
        ) : (
          <div className="session-list" ref={sessionListRef} data-session-list>
            {visibleTasks.map((task) => {
              const executor =
                displayedOrganization?.bots.find((bot) => bot.id === task.executorBotId) ?? null
              const preview = previews[task.id]
              const isActive =
                !settingsOpen && activeView?.kind === 'task' && activeView.taskId === task.id
              return (
                <div
                  className={`session-item${isActive ? ' active' : ''}${
                    task.orphaned ? ' is-orphaned' : ''
                  }`}
                  key={task.id}
                  role="button"
                  tabIndex={0}
                  data-session-id={task.id}
                  data-task-id={task.id}
                  data-session-orphaned={task.orphaned ? 'true' : 'false'}
                  aria-disabled={task.orphaned ? 'true' : undefined}
                  title={
                    task.orphaned
                      ? `成员「${task.executorName}」已被删除，这个会话不能再打开`
                      : undefined
                  }
                  aria-current={isActive ? 'true' : undefined}
                  onClick={() => onSelectTask(task)}
                  onKeyDown={(event) => handleSessionKey(event, task)}
                  onContextMenu={(event) => {
                    event.preventDefault()
                    openMenu('task', task.id, event.clientX, event.clientY, 88)
                  }}
                >
                  <span className="avatar" aria-hidden="true">
                    {executor?.initials ?? task.executorName.slice(0, 2)}
                  </span>
                  <span className="text">
                    <span className="row1">
                      <span className="title">{task.title}</span>
                      <span className="time">
                        {preview?.at ? formatSessionTime(preview.at) : '刚刚'}
                      </span>
                    </span>
                    <span className="preview" data-preview-pending={preview ? 'false' : 'true'}>
                      {preview ? (
                        preview.text || '还没有消息'
                      ) : (
                        // 预览尚未到达时显示骨架：不能先写「还没有消息」再被真内容替换。
                        <span className="sk-line is-mid" aria-hidden="true" />
                      )}
                    </span>
                  </span>
                </div>
              )
            })}
            {visibleTasks.length === 0 ? (
              <div className="session-filter-empty">没有匹配的会话。</div>
            ) : null}
          </div>
        )}
      </div>
      </>
      )}

      <div className={`sidebar-foot${snapshot && organizations.length === 0 ? ' foot-bottom' : ''}`}>
        <button type="button" className="foot-account" data-foot-account aria-label="账户" title="账户">
          <span className="avatar" aria-hidden="true">
            <svg viewBox="0 0 16 16">
              <circle cx="8" cy="5.6" r="2.3" />
              <path d="M3.5 12.7c.45-2.35 2.15-3.5 4.5-3.5s4.05 1.15 4.5 3.5" />
            </svg>
          </span>
        </button>
        <button
          type="button"
          className={`foot-settings${settingsOpen ? ' active' : ''}`}
          data-foot-settings
          aria-label="设置"
          title="设置"
          aria-pressed={settingsOpen}
          onClick={onOpenSettings}
        >
          <svg viewBox="0 0 24 24" aria-hidden="true">
            <circle cx="12" cy="12" r="3" />
            <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1 0 2.83 2 2 0 0 1-2.83 0l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-2 2 2 2 0 0 1-2-2v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83 0 2 2 0 0 1 0-2.83l.06-.06A1.65 1.65 0 0 0 4.68 15a1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1-2-2 2 2 0 0 1 2-2h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 0-2.83 2 2 0 0 1 2.83 0l.06.06A1.65 1.65 0 0 0 9 4.68a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 2-2 2 2 0 0 1 2 2v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 0 2 2 0 0 1 0 2.83l-.06.06A1.65 1.65 0 0 0 19.4 9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 2 2 2 2 0 0 1-2 2h-.09a1.65 1.65 0 0 0-1.51 1z" />
          </svg>
        </button>
      </div>

      {itemMenu && menuTask ? (
        <div
          className="session-menu"
          role="menu"
          aria-label="会话操作"
          data-session-menu
          data-session-menu-id={itemMenu.id}
          ref={menuRef}
          style={{ left: itemMenu.left, top: itemMenu.top }}
        >
          <button
            type="button"
            role="menuitem"
            data-menu-archive
            onClick={() => {
              setItemMenu(null)
              onArchiveTask(menuTask)
            }}
          >
            <svg viewBox="0 0 16 16" aria-hidden="true">
              <path d="M2.25 3.4h11.5v2.1H2.25z" />
              <path d="M3.15 5.5v6.7c0 .55.4 1 1 1h7.7c.55 0 1-.45 1-1V5.5" />
              <path d="M6.2 8.6h3.6" />
            </svg>
            归档
          </button>
          <button
            type="button"
            role="menuitem"
            className="danger"
            data-menu-delete
            onClick={() => {
              setItemMenu(null)
              onDeleteTask(menuTask)
            }}
          >
            <svg viewBox="0 0 16 16" aria-hidden="true">
              <path d="M3.2 4.5h9.6" />
              <path d="M6.25 4.5V3.35h3.5V4.5" />
              <path d="M4.55 4.5l.7 8.15h5.5l.7-8.15" />
            </svg>
            删除
          </button>
        </div>
      ) : null}

      {itemMenu && menuBot ? (
        <div
          className="session-menu"
          role="menu"
          aria-label="成员操作"
          data-member-menu
          data-member-menu-id={itemMenu.id}
          ref={menuRef}
          style={{ left: itemMenu.left, top: itemMenu.top }}
        >
          <button
            type="button"
            role="menuitem"
            data-menu-move
            onClick={() => {
              setItemMenu(null)
              onMoveMember(menuBot)
            }}
          >
            <svg viewBox="0 0 16 16" aria-hidden="true">
              <path d="M2.5 8h9.4" />
              <path d="M9 5.1 12.2 8 9 10.9" />
            </svg>
            移动到其他团队
          </button>
          <button
            type="button"
            role="menuitem"
            data-menu-copy
            onClick={() => {
              setItemMenu(null)
              onCopyMember(menuBot)
            }}
          >
            <svg viewBox="0 0 16 16" aria-hidden="true">
              <rect x="5.4" y="5.4" width="8" height="8" rx="1.2" />
              <path d="M10.6 5.4V3.6c0-.66-.54-1.2-1.2-1.2H3.6c-.66 0-1.2.54-1.2 1.2v5.8c0 .66.54 1.2 1.2 1.2h1.8" />
            </svg>
            复制到其他团队
          </button>
          <button
            type="button"
            role="menuitem"
            className="danger"
            data-menu-delete-member
            onClick={() => {
              setItemMenu(null)
              onDeleteMember(menuBot)
            }}
          >
            <svg viewBox="0 0 16 16" aria-hidden="true">
              <path d="M3.2 4.5h9.6" />
              <path d="M6.25 4.5V3.35h3.5V4.5" />
              <path d="M4.55 4.5l.7 8.15h5.5l.7-8.15" />
            </svg>
            删除成员
          </button>
        </div>
      ) : null}

      {itemMenu && menuOrganization ? (
        <div
          className="session-menu"
          role="menu"
          aria-label="团队操作"
          data-org-menu
          data-org-menu-id={itemMenu.id}
          ref={menuRef}
          style={{ left: itemMenu.left, top: itemMenu.top }}
        >
          <button
            type="button"
            role="menuitem"
            data-team-copy
            onClick={() => {
              setItemMenu(null)
              onCopyOrganization(menuOrganization)
            }}
          >
            <svg viewBox="0 0 16 16" aria-hidden="true">
              <rect x="5.4" y="5.4" width="8" height="8" rx="1.2" />
              <path d="M10.6 5.4V3.6c0-.66-.54-1.2-1.2-1.2H3.6c-.66 0-1.2.54-1.2 1.2v5.8c0 .66.54 1.2 1.2 1.2h1.8" />
            </svg>
            复制这个团队
          </button>
          <button
            type="button"
            role="menuitem"
            className="danger"
            data-team-delete
            onClick={() => {
              setItemMenu(null)
              onDeleteOrganization(menuOrganization)
            }}
          >
            <svg viewBox="0 0 16 16" aria-hidden="true">
              <path d="M3.2 4.5h9.6" />
              <path d="M6.25 4.5V3.35h3.5V4.5" />
              <path d="M4.55 4.5l.7 8.15h5.5l.7-8.15" />
            </svg>
            删除这个团队
          </button>
        </div>
      ) : null}
    </aside>
  )
}
