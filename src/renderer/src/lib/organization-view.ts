import {
  MAIN_CONVERSATION_ID,
  chiefConversationId,
  isChiefConversationId,
  organizationIdFromConversation
} from '@shared/chat'
import type {
  BotRecord,
  OrganizationSnapshot,
  OrganizationView,
  SessionView
} from '@shared/organization'

/**
 * 用户只与每个团队的 Chief 对话。
 * 「成员会话」不再是一个可进入的会话视图，只作为只读弹窗的数据。
 */
export type ActiveView =
  | { kind: 'main' }
  | { kind: 'chief'; organizationId: string }

export type ChatKind = 'main' | 'chief'

export type FallbackView = { kind: 'chief'; organizationId: string } | { kind: 'main' }

export interface ConversationMeta {
  conversationId: string | null
  kind: ChatKind
}

export interface ChatSubject {
  name: string
  title: string
  initials: string
  organizationId: string | null
  organizationName: string | null
  chiefBotId: string | null
}

/** 业务团队：系统团队不是可切换、可开会话的工作团队，不进入团队列表与选择器。 */
export function businessOrganizations(snapshot: OrganizationSnapshot | null): OrganizationView[] {
  return (snapshot?.organizations ?? []).filter((org) => !org.isSystem)
}

export function isBusinessOrganization(organization: OrganizationView | null): boolean {
  return Boolean(organization && !organization.isSystem)
}

export function fallbackView(snapshot: OrganizationSnapshot | null): FallbackView {
  const organization = currentOrganization(snapshot)
  return organization ? { kind: 'chief', organizationId: organization.id } : { kind: 'main' }
}

/**
 * 重启恢复：快照里的 activeConversationId 只在服务端校验过，界面仍要复核一次。
 * 只接受业务团队的 Chief 会话；成员会话不再恢复。
 */
export function restoredView(snapshot: OrganizationSnapshot | null): ActiveView | null {
  const conversationId = snapshot?.activeConversationId ?? null
  if (!snapshot || !conversationId) return null
  if (conversationId === MAIN_CONVERSATION_ID) return { kind: 'main' }
  if (isChiefConversationId(conversationId)) {
    const organizationId = organizationIdFromConversation(conversationId)
    const organization =
      snapshot.organizations.find((org) => org.id === organizationId) ?? null
    if (!organization || organization.isSystem) return null
    return { kind: 'chief', organizationId: organization.id }
  }
  return null
}

/** 当前团队只可能是业务团队；系统团队的唯一入口是侧栏的「系统」分组。 */
export function currentOrganization(snapshot: OrganizationSnapshot | null): OrganizationView | null {
  if (!snapshot?.currentOrganizationId) return null
  const organization =
    snapshot.organizations.find((org) => org.id === snapshot.currentOrganizationId) ?? null
  return isBusinessOrganization(organization) ? organization : null
}

export function activeOrganizationOf(
  snapshot: OrganizationSnapshot | null,
  activeView: ActiveView | null
): OrganizationView | null {
  if (!snapshot) return currentOrganization(snapshot)
  if (activeView?.kind === 'chief') {
    const organization =
      snapshot.organizations.find((org) => org.id === activeView.organizationId) ?? null
    // 系统团队不走 Chief 窗口：它的首席就是 Main bot，入口只有「系统」分组。
    return isBusinessOrganization(organization) ? organization : null
  }
  return currentOrganization(snapshot)
}

export function conversationMeta(activeView: ActiveView | null): ConversationMeta {
  if (activeView?.kind === 'main') return { conversationId: 'main', kind: 'main' }
  if (activeView?.kind === 'chief') {
    return { conversationId: chiefConversationId(activeView.organizationId), kind: 'chief' }
  }
  return { conversationId: null, kind: 'main' }
}

export function chatSubject(
  activeView: ActiveView,
  snapshot: OrganizationSnapshot,
  activeChief: BotRecord | null
): ChatSubject {
  const organizationId = activeView.kind === 'chief' ? activeView.organizationId : null
  const organization = organizationId
    ? (snapshot.organizations.find((org) => org.id === organizationId) ?? null)
    : null

  if (activeView.kind === 'main') {
    return {
      name: snapshot.mainBot.name,
      title: snapshot.mainBot.title,
      initials: snapshot.mainBot.initials,
      organizationId: null,
      organizationName: null,
      chiefBotId: null
    }
  }
  return {
    name: activeChief!.name,
    title: activeChief!.title,
    initials: activeChief!.initials,
    organizationId: activeView.organizationId,
    organizationName: organization?.name ?? '未知团队',
    chiefBotId: activeChief!.id
  }
}

/** 某个团队下的成员会话；界面按更新时间倒序展示。 */
function teamSessions(
  snapshot: OrganizationSnapshot | null,
  organization: OrganizationView | null
): SessionView[] {
  if (!snapshot || !organization) return []
  return snapshot.sessions
    .filter((session) => session.organizationId === organization.id)
    .slice()
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
}

/**
 * 侧栏默认只列进行中 / 失败的会话。已关闭的会话已经归档，
 * 不该和正在推进的任务抢位置；用户要翻的时候用 archivedSessions 单独展开。
 */
export function visibleSessions(
  snapshot: OrganizationSnapshot | null,
  organization: OrganizationView | null
): SessionView[] {
  return teamSessions(snapshot, organization).filter((session) => session.status !== 'closed')
}

/** 已关闭（已归档）的成员会话；只在用户主动展开归档时显示。 */
export function archivedSessions(
  snapshot: OrganizationSnapshot | null,
  organization: OrganizationView | null
): SessionView[] {
  return teamSessions(snapshot, organization).filter((session) => session.status === 'closed')
}
