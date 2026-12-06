/**
 * 会话最后一轮调试快照的持久化。
 *
 * 只用既有 app_state 键值表，不新增数据库表：每个会话一个键，内容是
 * ChatDebugSnapshot 的 JSON。快照在每轮开始时覆盖，Raya 重启后仍可读取。
 */
import type { AppCatalogEntry } from '../../shared/apps'
import type { OrganizationRepository } from '../../persistence'
import type { ChatDebugSnapshot, DebugToolDefinition } from '../../shared/debug'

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

function isDebugApp(value: unknown): value is AppCatalogEntry {
  if (!value || typeof value !== 'object') return false
  const app = value as Partial<AppCatalogEntry>
  return (
    typeof app.id === 'string' &&
    typeof app.command === 'string' &&
    typeof app.name === 'string' &&
    typeof app.description === 'string' &&
    (app.usage === undefined || typeof app.usage === 'string') &&
    (app.guideFile === undefined || typeof app.guideFile === 'string') &&
    (app.kind === 'builtin' || app.kind === 'custom')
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
    return {
      conversationId,
      capturedAt: value.capturedAt,
      model: typeof value.model === 'string' ? value.model : null,
      systemPrompt: value.systemPrompt,
      tools: value.tools.filter(isDebugTool),
      apps: Array.isArray(value.apps) ? value.apps.filter(isDebugApp) : undefined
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
