import {
  chiefConversationId,
  isChiefConversationId,
  isTaskConversationId,
  organizationIdFromConversation,
  taskConversationId,
  taskIdFromConversation
} from '@shared/chat'
import { APP_DEV_BOT_INITIALS, APP_DEV_CONVERSATION_ID } from '@shared/apps'
import type {
  BotRecord,
  OrganizationSnapshot,
  OrganizationView,
  ProposalView,
  TaskView
} from '@shared/organization'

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

export type ChatKind = 'main' | 'app_dev' | 'chief' | 'task'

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

/** 业务团队：系统团队不是可切换、可派发的工作团队，不进入团队列表与选择器。 */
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
 * 团队会话要求是业务团队；任务会话要求任务已加载、可进入、未归档、不是孤儿。
 * 任一条件不满足都返回 null，由调用方回落到 Chief。
 */
export function restoredView(snapshot: OrganizationSnapshot | null): ActiveView | null {
  const conversationId = snapshot?.activeConversationId ?? null
  if (!snapshot || !conversationId) return null
  if (isChiefConversationId(conversationId)) {
    const organizationId = organizationIdFromConversation(conversationId)
    const organization =
      snapshot.organizations.find((org) => org.id === organizationId) ?? null
    if (!organization || organization.isSystem) return null
    return { kind: 'chief', organizationId: organization.id }
  }
  if (isTaskConversationId(conversationId)) {
    const taskId = taskIdFromConversation(conversationId)
    const task = snapshot.tasks.find((item) => item.id === taskId) ?? null
    if (!task || !task.canOpen || task.orphaned || task.status === 'archived') return null
    return { kind: 'task', taskId: task.id }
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

export function activeTaskOf(
  snapshot: OrganizationSnapshot | null,
  activeView: ActiveView | null
): TaskView | null {
  if (!snapshot || activeView?.kind !== 'task') return null
  return snapshot.tasks.find((task) => task.id === activeView.taskId) ?? null
}

export function activeOrganizationOf(
  snapshot: OrganizationSnapshot | null,
  activeView: ActiveView | null,
  task: TaskView | null
): OrganizationView | null {
  if (!snapshot) return currentOrganization(snapshot)
  if (activeView?.kind === 'chief' || activeView?.kind === 'draft') {
    const organization =
      snapshot.organizations.find((org) => org.id === activeView.organizationId) ?? null
    // 系统团队不走 Chief 窗口：它的首席就是 Main bot，入口只有「系统」分组。
    return isBusinessOrganization(organization) ? organization : null
  }
  if (task) {
    return snapshot.organizations.find((org) => org.id === task.organizationId) ?? null
  }
  return currentOrganization(snapshot)
}

export function conversationMeta(activeView: ActiveView | null): ConversationMeta {
  if (activeView?.kind === 'draft') {
    return { conversationId: `draft:${activeView.draftId}`, kind: 'task' }
  }
  if (activeView?.kind === 'main') return { conversationId: 'main', kind: 'main' }
  if (activeView?.kind === 'app_dev') {
    return { conversationId: APP_DEV_CONVERSATION_ID, kind: 'app_dev' }
  }
  if (activeView?.kind === 'chief') {
    return { conversationId: chiefConversationId(activeView.organizationId), kind: 'chief' }
  }
  if (activeView?.kind === 'task') {
    return { conversationId: taskConversationId(activeView.taskId), kind: 'task' }
  }
  return { conversationId: null, kind: 'main' }
}

export function chatSubject(
  activeView: ActiveView,
  snapshot: OrganizationSnapshot,
  activeChief: BotRecord | null,
  taskExecutor: BotRecord | null
): ChatSubject {
  const task =
    activeView.kind === 'task'
      ? (snapshot.tasks.find((item) => item.id === activeView.taskId) ?? null)
      : null
  const organizationId =
    activeView.kind === 'draft' || activeView.kind === 'chief'
      ? activeView.organizationId
      : (task?.organizationId ?? null)
  const organization = organizationId
    ? (snapshot.organizations.find((org) => org.id === organizationId) ?? null)
    : null

  if (activeView.kind === 'draft') {
    return {
      name: activeView.botName,
      title: activeView.botTitle,
      initials: activeView.botInitials,
      organizationId: activeView.organizationId,
      organizationName: organization?.name ?? '未知团队',
      chiefBotId: null
    }
  }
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
  if (activeView.kind === 'app_dev') {
    return {
      name: snapshot.appDevBot.name,
      title: snapshot.appDevBot.title,
      initials: APP_DEV_BOT_INITIALS,
      organizationId: null,
      organizationName: null,
      chiefBotId: null
    }
  }
  if (activeView.kind === 'chief') {
    return {
      name: activeChief!.name,
      title: activeChief!.title,
      initials: activeChief!.initials,
      organizationId: activeView.organizationId,
      organizationName: organization?.name ?? '未知团队',
      chiefBotId: activeChief!.id
    }
  }
  return {
    name: task!.executorName,
    title: taskExecutor?.title ?? '任务执行者',
    initials: taskExecutor?.initials ?? task!.executorName.slice(0, 2),
    organizationId: task!.organizationId,
    organizationName: organization?.name ?? '未知团队',
    chiefBotId: null
  }
}

export function visibleTasks(
  snapshot: OrganizationSnapshot | null,
  organization: OrganizationView | null
): TaskView[] {
  if (!snapshot || !organization) return []
  return snapshot.tasks.filter((task) => task.organizationId === organization.id)
}

export function visibleProposals(snapshot: OrganizationSnapshot | null): ProposalView[] {
  if (!snapshot) return []
  const seen = new Set<string>()
  const list: ProposalView[] = []
  for (const proposal of [...snapshot.pendingProposals, ...snapshot.recentProposals]) {
    if (seen.has(proposal.id)) continue
    seen.add(proposal.id)
    list.push(proposal)
  }
  return list
}
