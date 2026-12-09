/**
 * 会话最后一轮调试快照的持久化。
 *
 * 只用既有 app_state 键值表，不新增数据库表：每个会话一个键，内容是
 * ChatDebugSnapshot 的 JSON。快照在每轮开始时覆盖，Raya 重启后仍可读取。
 */
import type { OrganizationRepository } from '../../persistence'
import type {
  ChatDebugPromptSection,
  ChatDebugSnapshot,
  DebugToolDefinition
} from '../../shared/debug'

export const CHAT_DEBUG_SNAPSHOT_PREFIX = 'raya.chat_debug_snapshot.v1:'

function keyFor(conversationId: string): string {
  return `${CHAT_DEBUG_SNAPSHOT_PREFIX}${conversationId}`
}

function isDebugTool(value: unknown): value is DebugToolDefinition {
  if (!value || typeof value !== 'object') return false
  const tool = value as Partial<DebugToolDefinition>
  return (
    typeof tool.name === 'string' &&
    typeof tool.description === 'string' &&
    Boolean(tool.parameters) &&
    typeof tool.parameters === 'object'
  )
}

function isPromptSection(value: unknown): value is ChatDebugPromptSection {
  if (!value || typeof value !== 'object') return false
  const section = value as Partial<ChatDebugPromptSection>
  return (
    typeof section.id === 'string' &&
    typeof section.title === 'string' &&
    typeof section.chars === 'number' &&
    (section.source === 'platform' ||
      section.source === 'role' ||
      section.source === 'profile' ||
      section.source === 'context' ||
      section.source === 'custom')
  )
}

function parseSnapshot(raw: string | null, conversationId: string): ChatDebugSnapshot | null {
  if (!raw) return null
  try {
    const value = JSON.parse(raw) as Partial<ChatDebugSnapshot>
    if (
      value.conversationId !== conversationId ||
      typeof value.capturedAt !== 'string' ||
      typeof value.systemPrompt !== 'string' ||
      !Array.isArray(value.tools)
    ) {
      return null
    }
    const promptSections = Array.isArray(value.promptSections)
      ? value.promptSections.filter(isPromptSection)
      : undefined
    return {
      conversationId,
      capturedAt: value.capturedAt,
      model: typeof value.model === 'string' ? value.model : null,
      systemPrompt: value.systemPrompt,
      ...(typeof value.promptVersion === 'string'
        ? { promptVersion: value.promptVersion }
        : {}),
      ...(promptSections && promptSections.length > 0 ? { promptSections } : {}),
      tools: value.tools.filter(isDebugTool)
    }
  } catch {
    return null
  }
}

export class ChatDebugSnapshotStore {
  constructor(
    private readonly repo: Pick<
      OrganizationRepository,
      'getAppStateValue' | 'setAppStateValue' | 'deleteAppStateValue'
    >
  ) {}

  get(conversationId: string): ChatDebugSnapshot | null {
    return parseSnapshot(this.repo.getAppStateValue(keyFor(conversationId)), conversationId)
  }

  getCapturedAt(conversationId: string): string | null {
    return this.get(conversationId)?.capturedAt ?? null
  }

  /** 保存成功返回 true；调试功能不能因为存储失败阻断正常聊天。 */
  save(snapshot: ChatDebugSnapshot): boolean {
    try {
      this.repo.setAppStateValue(keyFor(snapshot.conversationId), JSON.stringify(snapshot))
      return true
    } catch (error) {
      console.error(
        `[raya:chat] save debug snapshot failed conversation=${snapshot.conversationId}`,
        error
      )
      return false
    }
  }

  delete(conversationId: string): void {
    try {
      this.repo.deleteAppStateValue(keyFor(conversationId))
    } catch (error) {
      console.error(
        `[raya:chat] delete debug snapshot failed conversation=${conversationId}`,
        error
      )
    }
  }
}
