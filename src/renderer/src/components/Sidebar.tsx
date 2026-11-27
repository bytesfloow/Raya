import type { CSSProperties, JSX } from 'react'
import type { BotRecord, OrganizationView, OrganizationSnapshot } from '@shared/organization'
import type { ActiveView } from '../App'

interface SidebarProps {
  snapshot: OrganizationSnapshot | null
  activeView: ActiveView | null
  onSelectMain: () => void
  onSelectOrganization: (organizationId: string) => void
  pendingCount: number
  version: string
}

const ACCENTS = ['#f2b45f', '#7bb8ff', '#69d5b4', '#c3a0ff', '#ff9d7e', '#6fd3e8']

function accentFor(id: string): string {
  let hash = 0
  for (let index = 0; index < id.length; index += 1) {
    hash = (hash * 31 + id.charCodeAt(index)) >>> 0
  }
  return ACCENTS[hash % ACCENTS.length]
}

function describeChief(organization: OrganizationView): string {
  const chief = organization.bots.find((bot) => bot.isChief)
  return chief ? `${chief.name} 统筹` : '缺少 Chief'
}

function botStatus(bot: BotRecord, isActive: boolean): string {
  if (bot.isChief) return isActive ? '对话中' : '待命'
  return '待命'
}

export function Sidebar({
  snapshot,
  activeView,
  onSelectMain,
  onSelectOrganization,
  pendingCount,
  version
}: SidebarProps): JSX.Element {
  const currentOrganization =
    snapshot?.organizations.find((org) => org.id === snapshot.currentOrganizationId) ?? null

  const displayedOrganization =
    (activeView?.kind === 'chief'
      ? snapshot?.organizations.find((org) => org.id === activeView.organizationId)
      : currentOrganization) ?? currentOrganization

  const mainActive = activeView?.kind === 'main'
  const mainBot = snapshot?.mainBot ?? null

  return (
    <aside className="sidebar" aria-label="组织与角色">
      <div className="brand">
        <div className="brand-mark" aria-hidden="true">
          R
        </div>
        <div className="brand-copy">
          <div className="brand-name">Raya</div>
          <div className="brand-tagline">多角色协作工作台</div>
        </div>
        <span className="brand-badge">Main bot</span>
      </div>

      <div className="sidebar-section-heading">
        <span>系统入口</span>
        {pendingCount > 0 ? (
          <span className="seat-count pending-count" data-pending-count={pendingCount}>
            {pendingCount} 待确认
          </span>
        ) : null}
      </div>

      {mainBot ? (
        <button
          type="button"
          className={`role-card as-button main-bot-card${mainActive ? ' is-active' : ''}`}
          data-main-bot-entry
          onClick={onSelectMain}
          style={{ '--role-accent': '#f2b45f' } as CSSProperties}
        >
          <div className="role-avatar" aria-hidden="true">
            {mainBot.initials}
          </div>
          <div className="role-copy">
            <div className="role-name-row">
              <span className="role-name">{mainBot.name}</span>
              <span className="seat-status is-live">
                <span className="seat-dot" />
                系统管理
              </span>
            </div>
            <div className="role-title-row">
              <span className="role-title">{mainBot.title}</span>
              <span className="role-focus">创建 / 修改组织与 bot</span>
            </div>
          </div>
          {mainActive ? <span className="role-active-mark">对话</span> : null}
        </button>
      ) : (
        <div className="role-card main-bot-card">
          <div className="role-copy">
            <div className="role-name">Main bot</div>
            <div className="role-title-row">
              <span className="role-focus">等待组织数据…</span>
            </div>
          </div>
        </div>
      )}

      <div className="sidebar-section-heading">
        <span>组织</span>
        <span className="seat-count">{snapshot?.organizations.length ?? 0}</span>
      </div>

      <div className="org-list" aria-label="组织列表">
        {snapshot?.organizations.map((organization) => {
          const isCurrent = organization.id === snapshot.currentOrganizationId
          const isViewing =
            activeView?.kind === 'chief' && activeView.organizationId === organization.id
          return (
            <button
              type="button"
              className={`org-item${isViewing ? ' is-active' : ''}${isCurrent ? ' is-current' : ''}`}
              key={organization.id}
              data-org-id={organization.id}
              data-org-name={organization.name}
              data-current={isCurrent ? 'true' : 'false'}
              onClick={() => onSelectOrganization(organization.id)}
              title={isCurrent ? '当前组织' : '切换到这个组织'}
            >
              <span className="org-item-name">{organization.name}</span>
              <span className="org-item-meta">
                {isCurrent ? <span className="org-current-tag">当前</span> : null}
                {describeChief(organization)}
              </span>
            </button>
          )
        }) ?? <div className="org-item is-placeholder">等待组织数据…</div>}
      </div>

      {currentOrganization ? (
        <section className="organization-card" aria-label="当前组织">
          <div className="organization-kicker">当前组织</div>
          <div className="organization-title">
            {currentOrganization.name}
            <span>{currentOrganization.isDefault ? '默认编制' : '自定义'}</span>
          </div>
          <p className="organization-note">
            {currentOrganization.description || '暂无组织说明。'}
          </p>
          <div className="organization-stats">
            <span>
              <strong>{currentOrganization.bots.length}</strong> 个席位
            </span>
            <span className="stat-divider" aria-hidden="true" />
            <span>
              <strong>{currentOrganization.edges.length}</strong> 条派发关系
            </span>
          </div>
        </section>
      ) : null}

      <div className="sidebar-section-heading">
        <span>{displayedOrganization ? `${displayedOrganization.name} · 角色席位` : '角色席位'}</span>
        <span className="seat-count">{displayedOrganization?.bots.length ?? 0}</span>
      </div>

      <div className="role-list">
        {displayedOrganization?.bots.map((bot) => {
          const isActive =
            activeView?.kind === 'chief' &&
            activeView.organizationId === displayedOrganization.id &&
            bot.isChief
          return (
            <div
              className={`role-card${isActive ? ' is-active' : ''}`}
              key={bot.id}
              data-bot-id={bot.id}
              data-bot-name={bot.name}
              data-bot-chief={bot.isChief ? 'true' : 'false'}
              style={{ '--role-accent': accentFor(bot.id) } as CSSProperties}
            >
              <div className="role-avatar" aria-hidden="true">
                {bot.initials}
              </div>
              <div className="role-copy">
                <div className="role-name-row">
                  <span className="role-name">{bot.name}</span>
                  <span className={`seat-status${isActive ? ' is-live' : ''}`}>
                    <span className="seat-dot" />
                    {botStatus(bot, isActive)}
                  </span>
                </div>
                <div className="role-title-row">
                  <span className="role-title">{bot.title}</span>
                  <span className="role-focus">{bot.responsibilities}</span>
                </div>
              </div>
              {isActive ? (
                <span className="role-active-mark" title="当前对话入口">
                  对话
                </span>
              ) : null}
            </div>
          )
        }) ?? null}
      </div>

      {snapshot && snapshot.unassignedBots.length > 0 ? (
        <>
          <div className="sidebar-section-heading">
            <span>未分配 bot</span>
            <span className="seat-count">{snapshot.unassignedBots.length}</span>
          </div>
          <div className="role-list">
            {snapshot.unassignedBots.map((bot) => (
              <div
                className="role-card is-unassigned"
                key={bot.id}
                data-bot-id={bot.id}
                data-bot-name={bot.name}
                data-bot-chief="false"
                style={{ '--role-accent': accentFor(bot.id) } as CSSProperties}
              >
                <div className="role-avatar" aria-hidden="true">
                  {bot.initials}
                </div>
                <div className="role-copy">
                  <div className="role-name-row">
                    <span className="role-name">{bot.name}</span>
                    <span className="seat-status">未分配</span>
                  </div>
                  <div className="role-title-row">
                    <span className="role-title">{bot.title}</span>
                    <span className="role-focus">{bot.responsibilities}</span>
                  </div>
                </div>
              </div>
            ))}
          </div>
        </>
      ) : null}

      <div className="sidebar-spacer" />

      <div className="sidebar-note">
        <div className="local-status">
          <span className="local-dot" />
          本机 PI 会话 · Main bot + 组织 Chief
        </div>
        <p>Main bot 管理组织与 bot；所有写操作都需要你在确认面板确认。派发与归档尚未开放。</p>
      </div>

      <div className="sidebar-footer">
        <span>Raya v{version}</span>
        <span>Main bot 版</span>
      </div>
    </aside>
  )
}
