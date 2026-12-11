import { useEffect, useRef, useState, type JSX } from 'react'
import type {
  BotRecord,
  OrganizationSnapshot,
  OrganizationView,
  SessionView
} from '@shared/organization'
import type { ActiveView } from '../App'
import {
  archivedSessions,
  businessOrganizations,
  visibleSessions
} from '../lib/organization-view'
import { MAIN_CONVERSATION_ID, chiefConversationId } from '@shared/chat'
import { SessionList } from './SessionList'

interface SidebarProps {
  snapshot: OrganizationSnapshot | null
  activeView: ActiveView | null
  /** 有 pending 密钥卡片的会话 id；侧栏只做轻量提醒。 */
  pendingVaultConversations: Set<string>
  onSelectMain: () => void
  onSelectOrganization: (organizationId: string) => void
  onMoveMember: (bot: BotRecord) => void
  onCopyMember: (bot: BotRecord) => void
  onDeleteMember: (bot: BotRecord) => void
  onCopyOrganization: (organization: OrganizationView) => void
  onDeleteOrganization: (organization: OrganizationView) => void
  /** 打开只读会话弹窗。 */
  onOpenSession: (session: SessionView) => void
  /** 手动关闭仍开启的会话。 */
  onCloseSession: (session: SessionView) => void
  /** 正在关闭中的会话 id。 */
  closingSessionId: string | null
  /** 打开会话归档正文。 */
  onOpenArchive: (session: SessionView) => void
  settingsOpen: boolean
  onOpenSettings: () => void
}

interface ItemMenu {
  kind: 'member' | 'org'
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
  return (snapshot?.sessions ?? []).filter(
    (session) => session.organizationId === organizationId && session.status === 'open'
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
  pendingVaultConversations,
  onSelectMain,
  onSelectOrganization,
  onMoveMember,
  onCopyMember,
  onDeleteMember,
  onCopyOrganization,
  onDeleteOrganization,
  onOpenSession,
  onCloseSession,
  closingSessionId,
  onOpenArchive,
  settingsOpen,
  onOpenSettings
}: SidebarProps): JSX.Element {
  const [itemMenu, setItemMenu] = useState<ItemMenu | null>(null)
  /** 已归档会话默认收起：侧栏只展示还在推进的任务。 */
  const [showArchived, setShowArchived] = useState(false)
  const rootRef = useRef<HTMLElement>(null)
  const menuRef = useRef<HTMLDivElement>(null)

  /** 团队列表只含业务团队；系统团队的唯一入口是上面的「系统」分组。 */
  const organizations = businessOrganizations(snapshot)
  // 快照未到时不要渲染与真实数据相反的空态，改用骨架占位。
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
    return currentOrganization
  })()

  /** 侧栏会话区：默认只列进行中 / 失败；已归档按需展开。 */
  const liveSessions = visibleSessions(snapshot, displayedOrganization)
  const archivedTeamSessions = archivedSessions(snapshot, displayedOrganization)
  const listedSessions = showArchived
    ? [...liveSessions, ...archivedTeamSessions]
    : liveSessions

  const mainActive = !settingsOpen && activeView?.kind === 'main'
  const mainWaiting = pendingVaultConversations.has(MAIN_CONVERSATION_ID)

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

  /** 菜单出现在指针附近，必要时向内 / 向上翻，不超出窗口。 */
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

  const openMemberMenu = (
    bot: BotRecord,
    x: number,
    y: number
  ): void => {
    openMenu('member', bot.id, x, y, 124)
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
            <span>{snapshot?.mainBot.name ?? '系统管家'}</span>
            <span className="nav-sub">{snapshot?.mainBot.title ?? '系统管理'}</span>
          </span>
          {mainWaiting ? (
            <span className="wait-pill" data-vault-waiting>
              等待填写
            </span>
          ) : null}
        </button>
      </div>

      {snapshot && organizations.length === 0 ? (
        // 0 团队：不白屏，也不摆行动卡，只留一行轻量提示。
        <div className="team-block">
          <div className="nav-label">团队</div>
          <div className="session-empty" data-team-empty>
            还没有团队。可以在系统管家对话里让它创建团队。
          </div>
        </div>
      ) : (
      <div className="team-block">
        <div className="nav-label">团队</div>
        <nav className="team-cards" aria-label="团队，点击卡片与 Chief 对话">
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
            const chiefWaiting = pendingVaultConversations.has(
              chiefConversationId(organization.id)
            )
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
                  ongoing > 0 ? `${ongoing} 个会话进行中，` : ''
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
                  {chiefWaiting ? (
                    <span className="wait-pill" data-vault-waiting>
                      等待填写
                    </span>
                  ) : null}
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
                          title={`${bot.name} · ${bot.title}（点击管理成员）`}
                          aria-label={`管理成员 ${bot.name}`}
                          onClick={(event) => {
                            event.stopPropagation()
                            const rect = event.currentTarget.getBoundingClientRect()
                            openMemberMenu(bot, rect.left, rect.bottom + 4)
                          }}
                          onContextMenu={(event) => {
                            event.preventDefault()
                            event.stopPropagation()
                            openMemberMenu(bot, event.clientX, event.clientY)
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

      {displayedOrganization ? (
        <div className="session-block" data-session-block>
          <div className="nav-label session-head">
            <span>会话</span>
            {archivedTeamSessions.length > 0 ? (
              <button
                type="button"
                className="session-archive-toggle"
                data-session-archive-toggle
                aria-pressed={showArchived}
                title={
                  showArchived ? '收起已归档会话' : '查看已归档会话与归档正文'
                }
                onClick={() => setShowArchived((value) => !value)}
              >
                {showArchived ? '收起归档' : `已归档 ${archivedTeamSessions.length}`}
              </button>
            ) : null}
          </div>
          <SessionList
            sessions={listedSessions}
            onOpenSession={onOpenSession}
            onCloseSession={onCloseSession}
            closingSessionId={closingSessionId}
            onOpenArchive={onOpenArchive}
          />
        </div>
      ) : null}

      <div className="sidebar-foot foot-bottom">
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
