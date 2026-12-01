/**
 * 上次活动会话的持久化（BUG-NAV-3）。
 *
 * 只使用现有的 app_state 键值表，不改 schema：
 * - 只保存服务端可验证的 id：`chief:<orgId>` 或 `task:<taskId>`；
 * - 任务会话要求任务存在、由用户派发、执行者仍在团队内，否则不记录；
 * - 读快照时重新校验，目标已删除就回落到当前团队 Chief（没有业务团队时为 null），
 *   并把回落结果写回，避免复述失效 id。
 */
import type { OrganizationRepository } from '../../persistence'
import {
  chiefConversationId,
  isChiefConversationId,
  isTaskConversationId,
  organizationIdFromConversation,
  taskIdFromConversation
} from '../../shared/chat'

export const ACTIVE_CONVERSATION_KEY = 'raya.active_conversation.v1'

export interface ActiveConversationRecord {
  conversationId: string
  /** 团队 id；任务会话为其所属团队。 */
  organizationId: string | null
  /** 任务 id；团队 Chief 会话为 null。 */
  taskId: string | null
  updatedAt: string
}

function parseRecord(raw: string | null): ActiveConversationRecord | null {
  if (!raw) return null
  try {
    const value = JSON.parse(raw) as Partial<ActiveConversationRecord>
    if (!value || typeof value.conversationId !== 'string') return null
    return {
      conversationId: value.conversationId,
      organizationId:
        typeof value.organizationId === 'string' ? value.organizationId : null,
      taskId: typeof value.taskId === 'string' ? value.taskId : null,
      updatedAt: typeof value.updatedAt === 'string' ? value.updatedAt : new Date(0).toISOString()
    }
  } catch {
    return null
  }
}

/** 会话 id 现在仍然有效吗？任务要求执行者还在（成员删除后不再有效）。 */
export function isValidActiveConversation(
  repo: OrganizationRepository,
  conversationId: string
): boolean {
  if (isTaskConversationId(conversationId)) {
    const taskId = taskIdFromConversation(conversationId)
    if (!taskId) return false
    const task = repo.getTask(taskId)
    if (!task || task.dispatcherKind !== 'user') return false
    if (!task.executorBotId) return false
    const organization = repo.getOrganization(task.organizationId)
    return Boolean(organization?.bots.some((bot) => bot.id === task.executorBotId))
  }
  if (isChiefConversationId(conversationId)) {
    const organizationId = organizationIdFromConversation(conversationId)
    if (!organizationId) return false
    const organization = repo.getOrganization(organizationId)
    return Boolean(organization && !organization.isSystem)
  }
  return false
}

function persist(repo: OrganizationRepository, record: ActiveConversationRecord): void {
  repo.setAppStateValue(ACTIVE_CONVERSATION_KEY, JSON.stringify(record))
}

/**
 * 记录用户当前所在的会话。返回是否真的写入了状态（用于决定是否广播快照）。
 * 无法验证的 id（main / app_dev / 已删除任务）一律忽略，绝不写入脏 id。
 */
export function recordActiveConversation(
  repo: OrganizationRepository,
  conversationId: string
): boolean {
  if (!isValidActiveConversation(repo, conversationId)) return false
  const previous = parseRecord(repo.getAppStateValue(ACTIVE_CONVERSATION_KEY))
  if (previous?.conversationId === conversationId) return false
  const taskId = isTaskConversationId(conversationId) ? taskIdFromConversation(conversationId) : null
  const task = taskId ? repo.getTask(taskId) : null
  persist(repo, {
    conversationId,
    organizationId: task?.organizationId ?? organizationIdFromConversation(conversationId),
    taskId,
    updatedAt: new Date().toISOString()
  })
  return true
}

/**
 * 读取并校验上次活动会话；失效时回落到当前团队 Chief（没有业务团队则为 null）。
 * 回落结果会写回 app_state，保证快照与存储一致。
 */
export function resolveActiveConversation(repo: OrganizationRepository): string | null {
  const stored = parseRecord(repo.getAppStateValue(ACTIVE_CONVERSATION_KEY))
  if (stored && isValidActiveConversation(repo, stored.conversationId)) {
    return stored.conversationId
  }
  const currentOrganizationId = repo.getCurrentOrganizationId()
  const fallback = currentOrganizationId ? chiefConversationId(currentOrganizationId) : null
  if (fallback) {
    persist(repo, {
      conversationId: fallback,
      organizationId: currentOrganizationId,
      taskId: null,
      updatedAt: new Date().toISOString()
    })
  } else if (stored) {
    repo.setAppStateValue(ACTIVE_CONVERSATION_KEY, JSON.stringify({
      conversationId: '',
      organizationId: null,
      taskId: null,
      updatedAt: new Date().toISOString()
    }))
  }
  return fallback
}