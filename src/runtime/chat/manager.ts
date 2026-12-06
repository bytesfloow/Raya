/**
 * 多会话管理：
 * - `main`：Main bot；
 * - `chief:<orgId>`：每个团队一个 Chief 会话。
 *
 * 用户只能与系统管家或团队 Chief 对话；执行者的任务会话由 runtime 内部驱动，
 * 界面仅以只读弹窗查看。派发、汇报、归档的权限校验都集中在本文件，工具层只做参数整理。
 */
import { mkdir } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type {
  ChatEvent,
  ChatKind,
  ChatMessage,
  ChatSessionPreview,
  ChatSessionState,
  ChatVaultRequestPart,
  ChatProviderKeyRequestPart,
  TaskConversationView
} from '../../shared/chat'
import type { ChatDebugSnapshot } from '../../shared/debug'
import type { AppCatalogEntry } from '../../shared/apps'
import { EMPTY_CHAT_STATE, MAIN_CONVERSATION_ID, chiefConversationId, encodeSystemNotice, encodeTaskNotice, isTaskConversationId, organizationIdFromConversation, taskIdFromConversation } from '../../shared/chat'
import type {
  ArchiveDetail,
  ArchiveView,
  BotRecord,
  OrganizationView,
  TaskRecord,
  TaskStatus
} from '../../shared/organization'
import { nowIso, type OrganizationRepository } from '../../persistence'
import type { AppliedAction, SystemAction, SystemActionService } from '../organization/actions'
import type { SessionBackend } from './backend'
import { interruptedTurnNotice } from './interrupted'
import { buildChiefSystemPrompt, buildTaskSystemPrompt } from './prompts'
import { ConversationService } from './service'
import { buildMainBotSystemPrompt } from '../main-bot/prompt'
import { renderMainBotOverview } from '../main-bot/overview'
import type { TaskToolContext } from '../tasks/context'
import { taskWorkspaceDir } from '../workspace/paths'
import { AppCatalogService } from '../apps/catalog'
import { createToolsForRole } from '../computer/toolset'
import type { AgentRole, AgentIdentity, AgentServices, TaskListItem } from '../agent-tools/support'
import { agentRoleForBot } from '../agent-tools/support'
import type { CustomAppService } from '../apps/custom'
import { chiefWorkspaceAccessError, isTaskVisibleToChief } from '../workspace/access'
import { truncate } from '../../shared/text'
import { listWorkspaceDirectory, readWorkspaceTextFile } from '../workspace/io'
import type { WorkspaceFileResult, WorkspaceListResult } from '../../shared/workspace'
import type { ArchiveResult, TaskStoreService } from '../tasks/store'
import type { ModelSettingsService } from '../settings/model-settings'
import type { SkillService } from '../skills/service'
import type { SkillPromptEntry } from '../../shared/skills'
import { VAULT_FILE_NAME } from '../../shared/vault'
import { ChatDebugSnapshotStore } from './debug-snapshots'
import { signRpcIdentity } from '../rpc/auth'
import type { VaultRequestBroker } from '../vault/request-broker'
import type { ProviderKeyRequestBroker } from '../provider-keys/request-broker'

interface ConversationManagerOptions {
  repo: OrganizationRepository
  actions: SystemActionService
  backend: SessionBackend
  workspaceRoot: string
  appBinDir: string
  /** 运行时 RPC 命名管道；受信任会话的 shell 会用到。 */
  rpcPipe?: string
  /** 签发 RPC 身份令牌的密钥；与 RPC server 共享。 */
  rpcAuthSecret?: string
  /** 保险库填写请求 broker；用于会话取消 / 关闭时清理挂起卡片。 */
  vaultRequests?: VaultRequestBroker
  /** 供应商密钥卡片 broker；同样需要在会话取消 / 关闭时清理。 */
  providerKeys?: ProviderKeyRequestBroker
  tasks: TaskStoreService
  emitChat: (event: ChatEvent) => void
  modelSettings?: ModelSettingsService
  customApps?: CustomAppService
  skills?: SkillService
}

function defaultTitle(instructions: string): string {
  const firstLine = instructions.trim().split(/\r?\n/)[0]?.trim() ?? ''
  return truncate(firstLine || '未命名任务', 60)
}

/**
 * 进程被强杀时，落库的助手消息里可能还留着 pending 的密钥卡片。
 * 重启后没有对应的挂起请求，统一标成失效，避免用户提交时才发现。
 */
function normalizePendingVaultCards(messages: ChatMessage[]): ChatMessage[] {
  let changed = false
  const next = messages.map((message) => {
    if (
      !message.parts?.some(
        (part) => part.kind === 'vault-request' && part.request.state === 'pending'
      )
    ) {
      return message
    }
    changed = true
    return {
      ...message,
      status: message.status === 'streaming' ? ('cancelled' as const) : message.status,
      parts: message.parts.map((part) => {
        if (part.kind === 'vault-request' && part.request.state === 'pending') {
          return {
            ...part,
            status: 'complete' as const,
            request: {
              ...part.request,
              state: 'expired' as const,
              error: 'Raya 重启后这张卡片已失效，请重新发起请求。'
            }
          }
        }
        return part.status === 'streaming'
          ? { ...part, status: 'complete' as const }
          : part
      })
    }
  })
  return changed ? next : messages
}

/**
 * 被推迟的会话重建最多再等几个回合。超过就明确放弃并告警，
 * 避免 busy 会话永远拿着旧工具却没人知道。
 */
const MAX_DEFERRED_SESSION_REBUILDS = 3

/** 每个会话上次清空上下文的时间；用于重启后继续隐藏旧的任务进展。 */
const HISTORY_CLEARED_KEY_PREFIX = 'raya.chat_history_cleared.v1:'

function historyClearedKey(conversationId: string): string {
  return `${HISTORY_CLEARED_KEY_PREFIX}${conversationId}`
}

interface DeferredSessionRebuild {
  /** 当初被跳过的服务实例；重试前用它确认会话没有被换成新的。 */
  service: ConversationService
  botId: string | null
  reason: string
  /** 已经等过的回合数；达到上限就放弃。 */
  attempts: number
}

/** 预览只占一行：空白压成单个空格，避免多行消息把侧栏撑开。 */
function collapsePreviewText(text: string): string {
  return text.replace(/\s+/g, ' ').trim()
}

/** 重建日志里的可读原因；只影响日志文案，不参与「要不要重建」的判定。 */
function rebuildReasonFor(action: SystemAction): string {
  switch (action.kind) {
    case 'grant_app':
    case 'revoke_app':
      return '工具包开通关系已变更，会话已按新的工具包目录重建。'
    default:
      return '团队编制或角色已变更，会话已按新角色重建。'
  }
}

/** 会话指向的团队 / 任务是否已经从库里消失；系统管家不会消失。 */
function conversationSubjectVanished(
  repo: OrganizationRepository,
  conversationId: string
): boolean {
  if (conversationId === MAIN_CONVERSATION_ID) {
    return false
  }
  const organizationId = organizationIdFromConversation(conversationId)
  if (organizationId) return !repo.getOrganization(organizationId)
  const taskId = taskIdFromConversation(conversationId)
  if (taskId) {
    const task = repo.getTask(taskId)
    if (!task) return true
    // 执行者被删除（外键把 executor_bot_id 置空）时，这个任务会话已经没有主人。
    if (!task.executorBotId) return true
    return !repo.getOrganization(task.organizationId)?.bots.some((bot) => bot.id === task.executorBotId)
  }
  return false
}

/** Chief 窗口里居中系统消息的可见文案；数据模型不变，只换展示。 */
function chiefTaskNoticeLabel(direction: 'dispatch' | 'report', executorName: string, title: string): string {
  return direction === 'dispatch'
    ? `Chief → ${executorName}：${title}`
    : `${executorName} → Chief：${title}`
}

export class ConversationManager {
  private readonly repo: OrganizationRepository
  private readonly actions: SystemActionService
  private readonly backend: SessionBackend
  private readonly workspaceRoot: string
  private readonly appBinDir: string
  private readonly rpcPipe?: string
  private readonly rpcAuthSecret?: string
  private readonly vaultRequests?: VaultRequestBroker
  private readonly providerKeys?: ProviderKeyRequestBroker
  private readonly tasks: TaskStoreService
  private readonly emitChat: (event: ChatEvent) => void
  private readonly modelSettings?: ModelSettingsService
  private readonly customApps?: CustomAppService
  private readonly skills?: SkillService
  private readonly services = new Map<string, ConversationService>()
  private readonly creating = new Map<string, Promise<ConversationService>>()
  private readonly appCatalog: AppCatalogService
  private readonly debugSnapshots: ChatDebugSnapshotStore
  /** 因正在生成而推迟的会话重建；每个会话只保留最新的一次。 */
  private readonly deferredRebuilds = new Map<string, DeferredSessionRebuild>()

  constructor(options: ConversationManagerOptions) {
    this.repo = options.repo
    this.actions = options.actions
    this.backend = options.backend
    this.workspaceRoot = options.workspaceRoot
    this.appBinDir = options.appBinDir
    this.rpcPipe = options.rpcPipe
    this.rpcAuthSecret = options.rpcAuthSecret
    this.vaultRequests = options.vaultRequests
    this.providerKeys = options.providerKeys
    this.tasks = options.tasks
    this.emitChat = options.emitChat
    this.modelSettings = options.modelSettings
    this.customApps = options.customApps
    this.skills = options.skills
    this.appCatalog = new AppCatalogService(this.repo, this.customApps)
    this.debugSnapshots = new ChatDebugSnapshotStore(this.repo)
  }

  async getState(conversationId: string): Promise<ChatSessionState> {
    this.assertUserFacingConversation(conversationId)
    const service = await this.getService(conversationId)
    return service.getState()
  }

  /** broker 把待填写的密钥卡片挂到当前助手消息；没有进行中的回复时返回 false。 */
  appendVaultRequestCard(conversationId: string, part: ChatVaultRequestPart): boolean {
    const service = this.services.get(conversationId)
    return service?.appendVaultRequestCard(part) ?? false
  }

  /** 卡片状态变化（提交 / 取消 / 超时）时原地替换同一个 part。 */
  updateVaultRequestCard(conversationId: string, part: ChatVaultRequestPart): boolean {
    const service = this.services.get(conversationId)
    return service?.updateVaultRequestCard(part) ?? false
  }

  /** 供应商密钥卡片与保险库卡片走同一套消息生命周期。 */
  appendProviderKeyCard(
    conversationId: string,
    part: ChatProviderKeyRequestPart
  ): boolean {
    const service = this.services.get(conversationId)
    return service?.appendProviderKeyCard(part) ?? false
  }

  updateProviderKeyCard(
    conversationId: string,
    part: ChatProviderKeyRequestPart
  ): boolean {
    const service = this.services.get(conversationId)
    return service?.updateProviderKeyCard(part) ?? false
  }

  /**
   * 读取一个会话最后一轮实际使用的系统提示词与工具快照。
   * 只读，不创建会话、不触发模型。
   *
   * 任务会话只允许查看 Chief 可见任务的历史快照，
   * 与 getChiefTaskConversation 的可见范围保持一致。
   */
  getDebugSnapshot(conversationId: string): ChatDebugSnapshot | null {
    this.assertDebugSnapshotAccess(conversationId)
    const snapshot = this.debugSnapshots.get(conversationId)
    if (!snapshot || snapshot.apps) return snapshot
    // 早期快照还没有 apps 字段：按当前 bot 的工具包目录补齐，避免调试页显示为空。
    const botId = this.botIdForConversation(conversationId)
    if (!botId) return snapshot
    return { ...snapshot, apps: this.appCatalog.listForBot(botId) }
  }

  private assertDebugSnapshotAccess(conversationId: string): void {
    if (conversationId === MAIN_CONVERSATION_ID) return

    const organizationId = organizationIdFromConversation(conversationId)
    if (organizationId) {
      if (!this.repo.getOrganization(organizationId)) {
        throw new Error('该会话所属的团队不存在。')
      }
      return
    }

    if (!isTaskConversationId(conversationId)) {
      throw new Error('无法识别的会话标识。')
    }

    const task = this.tasks.getTaskByConversation(conversationId)
    if (!task) throw new Error('任务会话不存在。')

    const organization = this.repo.getOrganization(task.organizationId)
    const chief = organization?.bots.find((bot) => bot.isChief)
    if (!organization || !chief) throw chiefWorkspaceAccessError('no_chief')
    if (
      !isTaskVisibleToChief({
        task,
        organizationId: task.organizationId,
        chiefBotId: chief.id,
        reportedToChiefTaskIds: this.reportedToChiefTaskIds(task.organizationId)
      })
    ) {
      throw chiefWorkspaceAccessError('not_visible')
    }
  }

  /**
   * 侧栏预览：只读最后一条消息，**不创建 PI 会话、不写活动会话**。
   *
   * 用 getState 拉预览会把每条会话都变成一次会话装配（读会话文件、跑资源加载），
   * 多条会话并发时会把 runtime 的单循环占满，导航 / 设置类 IPC 跟着超时。
   * 已打开的会话直接用内存状态（包含流式中的实时文本），其余从 SQLite 取一条。
   */
  getPreviews(conversationIds: string[]): ChatSessionPreview[] {
    return conversationIds.map((conversationId) => this.getPreview(conversationId))
  }

  private getPreview(conversationId: string): ChatSessionPreview {
    const service = this.services.get(conversationId)
    if (service) {
      const messages = service.getState().messages
      for (let index = messages.length - 1; index >= 0; index -= 1) {
        const message = messages[index]
        if (message.role !== 'system' && message.text.trim()) {
          return {
            conversationId,
            text: collapsePreviewText(message.text),
            at: message.createdAt
          }
        }
      }
      return { conversationId, text: '', at: null }
    }

    const taskId = taskIdFromConversation(conversationId)
    let message: ChatMessage | null = null
    try {
      message = taskId
        ? this.repo.lastTaskPreviewMessage(taskId)
        : this.repo.lastConversationPreviewMessage(conversationId)
    } catch {
      // 预览是装饰性信息：查不到就当没有消息，绝不影响侧栏渲染与导航。
      message = null
    }
    return {
      conversationId,
      text: message ? collapsePreviewText(message.text) : '',
      at: message?.createdAt ?? null
    }
  }

  async send(conversationId: string, text: string): Promise<ChatSessionState> {
    this.assertUserFacingConversation(conversationId)
    const service = await this.getService(conversationId)
    await service.startSend(text)
    return service.getState()
  }

  async cancel(conversationId: string): Promise<ChatSessionState> {
    this.assertUserFacingConversation(conversationId)
    const service = await this.getService(conversationId)
    this.vaultRequests?.cancelConversation(
      conversationId,
      '本轮生成已停止，密钥填写已取消。'
    )
    this.providerKeys?.cancelConversation(
      conversationId,
      '本轮生成已停止，密钥填写已取消。'
    )
    await service.cancel()
    return service.getState()
  }

  async newConversation(conversationId: string): Promise<ChatSessionState> {
    if (isTaskConversationId(conversationId)) {
      throw new Error('任务会话不能重开或追加；请从角色入口新开一个任务。')
    }
    const service = await this.getService(conversationId)
    this.vaultRequests?.cancelConversation(
      conversationId,
      '会话已重开，密钥填写已取消。'
    )
    this.providerKeys?.cancelConversation(
      conversationId,
      '会话已重开，密钥填写已取消。'
    )
    await service.newConversation()
    return service.getState()
  }

  /** 预热 Main bot 会话；失败时把错误写在会话状态里，不阻塞 runtime 启动。 */
  async warmupMainBot(): Promise<void> {
    const service = await this.getService(MAIN_CONVERSATION_ID)
    await service.ensureSession().catch((error: unknown) => {
      console.error('[raya:chat] main bot warmup failed', error)
    })
  }

  /**
   * 变更生效后：先按「实际改变了谁的工具集或角色」重建受影响会话，再把系统通知
   * 写进原团队 / 目标团队 Chief 与 Main bot。通知只进入用户可对话的窗口。
   */
  async handleActionApplied(action: SystemAction, applied: AppliedAction): Promise<void> {
    if (action.kind === 'model_settings') {
      // 已打开的会话立即切换模型；不重建会话，聊天历史与通知保持不变。
      await this.applyModelToLiveServices().catch((error: unknown) => {
        console.error('[raya:chat] apply model settings to live sessions failed', error)
      })
      // 系统管家的提示词里带着「系统现状」快照：模型变了就重建它的会话刷新概览
      // （历史消息与会话文件都保留，只是换一份提示词与工具集）。
      await this.rebuildSessionsForBots([this.repo.getSnapshotBase().mainBot.id], '模型设置已变更，系统现状概览需要刷新。')
      for (const notice of applied.notices) {
        this.appendNotice(notice.conversationId, encodeSystemNotice(notice.text))
      }
      return
    }

    const affectedBotIds = this.botsWhoseRoleOrToolsChange(
      action,
      applied.affectedOrganizationIds
    )
    if (affectedBotIds.size > 0) {
      await this.rebuildSessionsForBots(affectedBotIds, rebuildReasonFor(action))
    }
    // 删除类变更会让团队 / 任务从库里消失：挂在它们下面的会话不能再沿用旧角色。
    await this.discardSessionsOfVanishedSubjects()

    // 系统管家的提示词里带着「系统现状」快照：结构性变更后重建它的会话，让概览跟着更新。
    // 历史消息与会话文件都保留，只是换一份提示词与工具集；正在生成时自动推迟到回合结束。
    await this.rebuildSessionsForBots(
      [this.repo.getSnapshotBase().mainBot.id],
      '团队或成员已变更，系统现状概览需要刷新。'
    )

    for (const notice of applied.notices) {
      this.appendNotice(notice.conversationId, encodeSystemNotice(notice.text))
    }
  }

  /**
   * 语义判定：这次变更是否改变了某个 bot 的**工具集或角色**，返回需要在下次创建时
   * 拿到新工具 / 新角色的 botId。空集表示与任何 bot 的工具、角色都无关。
   *
   * 两类来源：
   * - 工具包开通 → 提示词里的工具包目录变了；
   * - 团队与成员结构 → 谁是 Chief、谁属于哪个团队变了（角色与名册）。
   *
   * 不要把这里改回 kind 白名单：新增 action kind 时，先问「它改谁的角色或工具集」，
   * 再决定要不要在这里加分支；忘了加时下面的 default 会告警。
   */
  private botsWhoseRoleOrToolsChange(
    action: SystemAction,
    affectedOrganizationIds: string[]
  ): Set<string> {
    const affected = new Set<string>()
    const addChiefOf = (organizationId: string | null): void => {
      if (!organizationId) return
      const chief = this.repo
        .getOrganization(organizationId)
        ?.bots.find((bot) => bot.isChief)
      if (chief) affected.add(chief.id)
    }
    const addChiefsOf = (organizationIds: Iterable<string>): void => {
      for (const organizationId of organizationIds) addChiefOf(organizationId)
    }

    switch (action.kind) {
      case 'grant_app':
      case 'revoke_app':
        // 提示词里的工具包目录变化：只有被开通 / 取消的那一个 bot。
        affected.add(action.input.botId)
        return affected
      case 'create_bot':
        // 新 bot 还没有会话；只有接收它的团队 Chief 名册变了。
        addChiefOf(action.input.organizationId ?? this.repo.getCurrentOrganizationId())
        return affected
      case 'update_bot':
        // 被改的 bot 本身（职责、团队归属）与它现在所属团队的 Chief。
        affected.add(action.input.botId)
        addChiefOf(this.repo.getBot(action.input.botId)?.organizationId ?? null)
        addChiefsOf(affectedOrganizationIds)
        return affected
      case 'delete_bot':
        // 被删除的 bot 丢弃自己的会话；原团队 Chief 名册变了。
        affected.add(action.input.botId)
        addChiefsOf(affectedOrganizationIds)
        return affected
      case 'update_organization': {
        // 换 Chief、增删成员：整个团队的每个人都换了角色或名册。
        const organization = this.repo.getOrganization(action.input.organizationId)
        for (const bot of organization?.bots ?? []) affected.add(bot.id)
        addChiefsOf(affectedOrganizationIds)
        return affected
      }
      case 'move_member':
        // 成员换了团队；原团队与目标团队的 Chief 名册都变了。
        affected.add(action.input.botId)
        addChiefsOf([action.input.toOrganizationId, ...affectedOrganizationIds])
        return affected
      case 'copy_member':
        // 复制出来的是新 bot，没有旧会话；只有目标团队 Chief 名册变了。
        addChiefOf(action.input.toOrganizationId)
        return affected
      case 'delete_member':
        // 被删除的成员丢弃自己的会话；原团队 Chief 名册变了。
        affected.add(action.input.botId)
        addChiefsOf(affectedOrganizationIds)
        return affected
      case 'create_organization':
      case 'copy_organization':
        // 新团队里的 bot 都还没有会话，现役 bot 的角色没有变化。
        return affected
      case 'delete_organization':
        // 团队的 bot 随团队一起消失，没有可重建的会话；
        // 遗留的 Chief / 任务会话由 discardSessionsOfVanishedSubjects 丢弃。
        return affected
      default: {
        const unknownKind = (action as { kind: string }).kind
        console.warn(
          `[raya:chat] unknown action kind=${unknownKind}：没有安排会话重建。` +
            '新增 kind 时请确认它是否会改变某个 bot 的工具集或角色，再补一个分支。'
        )
        return affected
      }
    }
  }

  /**
   * 按 bot 重建会话：工具列表是会话创建时的一次性快照，只重置底层 session 不够，
   * 必须丢弃整个服务。正在生成的会话不打断，等这一轮结束后自动补一次。
   */
  async rebuildSessionsForBots(botIds: Iterable<string>, reason: string): Promise<void> {
    const targets = new Set(Array.from(botIds).filter((botId) => Boolean(botId)))
    if (targets.size === 0) return

    for (const [conversationId, service] of Array.from(this.services.entries())) {
      const botId = this.botIdForConversation(conversationId)
      if (!botId || !targets.has(botId)) continue
      await this.rebuildSession(conversationId, service, botId, reason)
    }
  }

  /** 丢弃所有指向已不存在的团队 / 任务的会话服务；团队或任务删除后必须调用。 */
  private async discardSessionsOfVanishedSubjects(): Promise<void> {
    for (const [conversationId, service] of Array.from(this.services.entries())) {
      if (!conversationSubjectVanished(this.repo, conversationId)) continue
      this.debugSnapshots.delete(conversationId)
      await this.rebuildSession(conversationId, service, null, '目标团队或任务已删除，会话已丢弃。')
    }
  }

  /** 单个会话的重建：空闲就现在做，正在生成就排队，等它的回合结束再来。 */
  private async rebuildSession(
    conversationId: string,
    service: ConversationService,
    botId: string | null,
    reason: string
  ): Promise<void> {
    const phase = service.getState().phase
    if (phase === 'streaming' || phase === 'cancelling') {
      this.deferredRebuilds.set(conversationId, {
        service,
        botId,
        reason,
        attempts: this.deferredRebuilds.get(conversationId)?.attempts ?? 0
      })
      console.warn(
        `[raya:chat] defer session rebuild conversation=${conversationId} bot=${botId ?? 'none'} reason=busy phase=${phase} retry=after-turn`
      )
      return
    }

    this.deferredRebuilds.delete(conversationId)
    // 会话可能已经被换掉：只丢弃当初记下的那个实例，避免重复重建。
    if (this.services.get(conversationId) !== service) return
    this.services.delete(conversationId)
    await service.close().catch((error: unknown) => {
      console.error(
        `[raya:chat] close session for rebuild failed conversation=${conversationId}`,
        error
      )
    })
    console.log(`[raya:chat] session rebuilt conversation=${conversationId} reason=${reason}`)
  }

  /**
   * 一次生成结束（完成 / 取消 / 失败）后的补做入口。
   * 每次回合结束最多补一次，不会在原地循环：仍然 busy 就继续等下一个回合。
   */
  private handleRunSettled(conversationId: string): void {
    if (!this.deferredRebuilds.has(conversationId)) return
    // 让 finishRun / drainInternalQueue 先跑完，再决定是否重建。
    queueMicrotask(() => {
      void this.retryDeferredRebuild(conversationId)
    })
  }

  private async retryDeferredRebuild(conversationId: string): Promise<void> {
    const pending = this.deferredRebuilds.get(conversationId)
    if (!pending) return
    if (this.services.get(conversationId) !== pending.service) {
      // 会话已经被换掉，这次推迟已经没有意义。
      this.deferredRebuilds.delete(conversationId)
      return
    }

    const phase = pending.service.getState().phase
    if (phase === 'streaming' || phase === 'cancelling') {
      pending.attempts += 1
      if (pending.attempts < MAX_DEFERRED_SESSION_REBUILDS) {
        console.warn(
          `[raya:chat] session rebuild still waiting: 回合结束后仍 busy conversation=${conversationId} bot=${pending.botId ?? 'none'} attempts=${pending.attempts}/${MAX_DEFERRED_SESSION_REBUILDS} phase=${phase}`
        )
        return
      }
      this.deferredRebuilds.delete(conversationId)
      console.warn(
        `[raya:chat] session rebuild abandoned: 已放弃 conversation=${conversationId} bot=${pending.botId ?? 'none'} attempts=${pending.attempts}/${MAX_DEFERRED_SESSION_REBUILDS} phase=${phase}。` +
          '该会话仍在用旧工具 / 旧角色，直到下一次新对话。'
      )
      return
    }

    await this.rebuildSession(conversationId, pending.service, pending.botId, pending.reason)
  }

  async closeAll(): Promise<void> {
    this.deferredRebuilds.clear()
    for (const conversationId of this.services.keys()) {
      this.vaultRequests?.cancelConversation(
        conversationId,
        '会话已关闭，密钥填写已取消。'
      )
      this.providerKeys?.cancelConversation(
        conversationId,
        '会话已关闭，密钥填写已取消。'
      )
    }
    const services = Array.from(this.services.values())
    this.services.clear()
    await Promise.all(
      services.map((service) =>
        service.close().catch((error: unknown) => {
          console.error('[raya:chat] close conversation failed', error)
        })
      )
    )
  }

  async readArchive(archiveId: string): Promise<ArchiveDetail> {
    return this.tasks.readArchive(archiveId)
  }

  /**
   * 只读读取任务会话的全部聊天记录，供 Chief 窗口的系统消息弹窗使用。
   * 复用Chief 工作区同一套可见范围：不可见的任务不会从这条路径进入 Chief。
   * 不创建 PI 会话、不发送任何消息，也不向界面广播这个会话的状态。
   */
  async getChiefTaskConversation(
    organizationId: string,
    taskId: string
  ): Promise<TaskConversationView> {
    const task = this.resolveChiefWorkspaceTask(organizationId, taskId)
    const organization = this.repo.getOrganization(organizationId)
    const chief = organization?.bots.find((bot) => bot.isChief) ?? null
    return {
      ...EMPTY_CHAT_STATE,
      conversationId: task.conversationId,
      kind: 'task',
      subjectName: task.executorName,
      subjectTitle: organization?.bots.find((bot) => bot.id === task.executorBotId)?.title ?? '任务执行者',
      organizationId,
      taskId: task.id,
      dispatcherLabel: chief?.name ?? task.dispatcherName,
      dispatcherIsUser: false,
      taskStatus: task.status,
      readOnlyReason: '只读会话，不能在这里发送消息。',
      phase: 'ready',
      statusText: '只读会话',
      messages: this.tasks.listMessages(task.id).map((message) => ({ ...message })),
      taskTitle: task.title,
      dispatcherName: chief?.name ?? task.dispatcherName,
      debugSnapshotAt: this.debugSnapshots.getCapturedAt(task.conversationId)
    }
  }

  async listChiefWorkspace(
    organizationId: string,
    taskId: string,
    inputPath?: string
  ): Promise<WorkspaceListResult> {
    const task = this.resolveChiefWorkspaceTask(organizationId, taskId)
    const workspaceDir = taskWorkspaceDir(this.workspaceRoot, task.organizationId, task.id)
    const listing = await listWorkspaceDirectory(workspaceDir, inputPath)
    return {
      taskId: task.id,
      taskTitle: task.title,
      path: listing.path,
      count: listing.count,
      truncated: listing.truncated,
      missing: Boolean(listing.missing),
      entries: listing.entries
    }
  }

  async readChiefWorkspace(
    organizationId: string,
    taskId: string,
    inputPath: string,
    options?: { offset?: number; limit?: number }
  ): Promise<WorkspaceFileResult> {
    const task = this.resolveChiefWorkspaceTask(organizationId, taskId)
    const workspaceDir = taskWorkspaceDir(this.workspaceRoot, task.organizationId, task.id)
    const file = await readWorkspaceTextFile(workspaceDir, inputPath, options)
    return {
      taskId: task.id,
      taskTitle: task.title,
      path: file.path,
      content: file.content,
      bytes: file.bytes,
      lineCount: file.lineCount,
      offset: file.offset,
      returnedLines: file.returnedLines
    }
  }

  async listTaskWorkspace(
    context: TaskToolContext,
    taskId: string,
    inputPath?: string
  ): Promise<WorkspaceListResult> {
    this.assertChiefToolContext(context)
    return this.listChiefWorkspace(context.organizationId, taskId, inputPath)
  }

  async readTaskWorkspace(
    context: TaskToolContext,
    taskId: string,
    inputPath: string,
    options?: { offset?: number; limit?: number }
  ): Promise<WorkspaceFileResult> {
    this.assertChiefToolContext(context)
    return this.readChiefWorkspace(context.organizationId, taskId, inputPath, options)
  }

  /** 工具与界面共用本 manager；不另建任务 / 归档写入路径。 */
  private toolServices(): AgentServices {
    return {
      repo: this.repo,
      actions: this.actions,
      modelSettings: this.modelSettings,
      tasks: this,
      customApps: this.customApps,
      appBinDir: this.appBinDir,
      rpcPipe: this.rpcPipe,
      rpcTokenFor: this.rpcAuthSecret
        ? (identity) => signRpcIdentity(identity, this.rpcAuthSecret!)
        : undefined,
      protectedPaths: this.protectedPaths(),
      readOnlyPaths: this.skills
        ? [this.skills.builtinRoot, this.skills.userRoot]
        : undefined,
      syncApps: this.customApps ? () => this.syncApps() : undefined
    }
  }

  /** 文件工具一律拒绝访问的路径：数据库、密钥 / 保险库文件与内置工具包目录。 */
  private protectedPaths(): string[] {
    const databasePath = this.repo.databasePath
    const dataDir = dirname(databasePath)
    // 主进程用 RAYA_APP_VAULT_PATH 把真实位置传进来；内存库测试时 dirname(:memory:) 不可用。
    // 不能使用 RAYA_VAULT_ 前缀，那个命名空间保留给注入给 shell 的密钥变量。
    const vaultPath =
      process.env.RAYA_APP_VAULT_PATH?.trim() || join(dataDir, VAULT_FILE_NAME)
    const paths = [
      databasePath,
      join(dataDir, 'raya-model-keys.json'),
      vaultPath,
      `${vaultPath}.tmp`
    ]
    if (this.customApps) paths.push(this.customApps.builtinRoot)
    return paths
  }

  /** 扫描工具包目录并重建命令入口；新建的工具包下一次 shell 调用即可用。 */
  private async syncApps(): Promise<void> {
    if (!this.customApps) return
    try {
      await this.customApps.sync(this.repo)
      this.repo.syncBuiltinAppGrants()
    } catch (error) {
      console.warn(
        `[raya:toolkits] 同步工具包目录失败：${error instanceof Error ? error.message : String(error)}`
      )
    }
  }

  private async toolsForRole(
    role: AgentRole,
    workspaceDir: string,
    access: 'readwrite' | 'readonly',
    identity: AgentIdentity,
    apps: AppCatalogEntry[]
  ): Promise<{ tools: unknown[]; toolNames: string[] }> {
    const tools = await createToolsForRole({
      role,
      workspaceDir,
      access,
      services: this.toolServices(),
      identity,
      vaultToolkit: apps.some((app) => app.command === 'vault')
    })
    // 工具名白名单直接取装配结果：自定义工具包工具也必须在白名单里才会挂上会话。
    const toolNames = (tools as Array<{ name: string }>).map((tool) => tool.name)
    return { tools, toolNames }
  }

  /**
   * 技能目录损坏不应阻断聊天：读取失败时记录日志并按「没有技能」继续。
   * 设置页仍然会显示具体错误。
   */
  private async skillsForBot(botId: string): Promise<SkillPromptEntry[]> {
    if (!this.skills) return []
    try {
      return await this.skills.listForBot(botId)
    } catch (error) {
      console.error(`[raya:skills] list for bot failed bot=${botId}`, error)
      return []
    }
  }

  /* ------------------------------- 工具入口 ------------------------------- */

  async dispatchTask(
    context: TaskToolContext,
    input: {
      to: string
      title: string
      instructions: string
      appendToTaskId?: string
    }
  ): Promise<TaskRecord> {
    const organization = this.repo.getOrganization(context.organizationId)
    if (!organization) throw new Error('任务所在团队不存在。')
    const caller = this.repo.getBot(context.botId)
    if (!caller) throw new Error('派发者 bot 不存在。')
    if (caller.organizationId !== organization.id) throw new Error('派发者不属于该团队。')

    const target = this.resolveDispatchTarget(organization, input.to, caller)
    if (target.id === caller.id) throw new Error('不能向自己派发任务。')

    if (!caller.isChief) {
      throw new Error(
        `只有团队 Chief 可以向其他成员派发任务。「${caller.name}」是 worker，不能向「${target.name}」派发。`
      )
    }

    const instructions = input.instructions.trim()
    if (!instructions) throw new Error('任务说明不能为空。')

    if (input.appendToTaskId) {
      const existing = this.tasks.getTask(input.appendToTaskId)
      if (!existing) throw new Error('要追加的任务会话不存在。')
      if (existing.organizationId !== organization.id) {
        throw new Error('不能把任务追加到其他团队的任务会话。')
      }
      if (existing.dispatcherBotId !== caller.id) {
        throw new Error('只有该任务的派发者才能追加到这个任务会话。')
      }
      if (existing.executorBotId !== target.id) {
        throw new Error('要追加的任务会话不是派发给这个执行者的。')
      }
      if (existing.status === 'archived') {
        throw new Error('这个任务会话已经归档，不能追加；请新开会话。')
      }
      const updated = this.tasks.markStatus(existing.id, 'working')
      const event = this.tasks.recordEvent(
        updated,
        'dispatched',
        `「${caller.name}」向「${target.name}」追加任务：${instructions}`
      )
      try {
        const service = await this.getService(existing.conversationId)
        service.updateTaskState(updated)
        await service.startSend(instructions)
      } catch (error) {
        this.failTask(updated, error)
        throw error
      }
      this.appendNotice(
        context.conversationId,
        encodeTaskNotice(chiefTaskNoticeLabel('dispatch', target.name, updated.title), updated.id, event.id)
      )
      return updated
    }

    const task = this.tasks.createTask({
      organizationId: organization.id,
      parentTaskId: context.currentTaskId,
      dispatcherKind: 'bot',
      dispatcherBotId: caller.id,
      dispatcherName: caller.name,
      executorBotId: target.id,
      executorName: target.name,
      title: input.title.trim() || defaultTitle(instructions),
      instructions
    })
    const event = this.tasks.recordEvent(
      task,
      'dispatched',
      `「${caller.name}」向「${target.name}」派发任务「${task.title}」，任务会话 ${task.conversationId}。`
    )
    this.appendNotice(
      context.conversationId,
      encodeTaskNotice(chiefTaskNoticeLabel('dispatch', target.name, task.title), task.id, event.id)
    )

    void this.launchTask(task).catch((error: unknown) => {
      console.error(`[raya:tasks] launch task failed id=${task.id}`, error)
    })
    return task
  }

  async reportTask(
    context: TaskToolContext,
    input: { summary: string }
  ): Promise<TaskRecord> {
    const taskId = context.currentTaskId
    if (!taskId) throw new Error('当前会话不是任务会话，无法汇报。')
    const task = this.tasks.getTask(taskId)
    if (!task) throw new Error('当前任务不存在。')
    if (task.executorBotId !== context.botId) {
      throw new Error('只有该任务的执行者可以汇报。')
    }
    if (task.dispatcherKind === 'user') {
      throw new Error('本任务由用户直接派发；请直接在最终回复中向用户汇报，不需要调用工具。')
    }
    if (task.status === 'archived') throw new Error('任务已归档，不能再汇报。')

    const summary = input.summary.trim()
    if (!summary) throw new Error('汇报内容不能为空。')

    const updated = this.tasks.markStatus(task.id, 'reported')
    this.tasks.addMessage(task.id, {
      id: `system-report-${Date.now()}`,
      role: 'system',
      text: `【向直接派发者汇报】\n${summary}`,
      status: 'complete',
      createdAt: nowIso()
    })
    const event = this.tasks.recordEvent(updated, 'reported', truncate(summary, 1200))

    // Chief 窗口只显示一行居中的任务进展；完整汇报留在可点开的只读任务会话里。
    const notice = encodeTaskNotice(
      chiefTaskNoticeLabel('report', task.executorName, task.title),
      task.id,
      event.id
    )
    const prompt =
      `你收到直接下派执行者「${task.executorName}」对任务「${task.title}」的汇报（taskId=${task.id}）：\n\n` +
      `${summary}\n\n` +
      `现在由你决定：向你的派发者/用户说明进展、继续派发、追问，或调用 raya_archive_task 归档。` +
      `请只向直接派发者汇报，不要越级；如果当前你是 Chief，汇报对象就是用户。`
    void this.notifyDispatcher(task, notice, prompt).catch((error: unknown) => {
      console.error(`[raya:tasks] deliver report failed task=${task.id}`, error)
    })

    return updated
  }

  listTasks(
    context: TaskToolContext,
    options: { scope: 'dispatched' | 'executing' | 'all'; status?: TaskStatus }
  ): TaskListItem[] {
    const events = this.tasks.listTaskEvents()
    const lastReports = new Map<string, string>()
    for (const event of events) {
      if (event.kind !== 'reported') continue
      lastReports.set(event.taskId, truncate(event.message, 500))
    }

    return this.tasks
      .listTaskViews()
      .filter((task) => task.organizationId === context.organizationId)
      .filter((task) => {
        if (options.status && task.status !== options.status) return false
        const dispatched =
          task.dispatcherKind === 'bot' && task.dispatcherBotId === context.botId
        const executing = task.executorBotId === context.botId
        if (options.scope === 'dispatched') return dispatched
        if (options.scope === 'executing') return executing
        return dispatched || executing
      })
      .map((task) => ({
        ...task,
        latestReport: lastReports.get(task.id)
      }))
  }

  async archiveTask(
    context: TaskToolContext,
    input: { taskId: string; note?: string }
  ): Promise<ArchiveResult> {
    const task = this.tasks.getTask(input.taskId)
    if (!task) throw new Error('要归档的任务不存在。')
    if (task.organizationId !== context.organizationId) {
      throw new Error('不能归档其他团队的任务。')
    }
    if (task.dispatcherBotId !== context.botId) {
      throw new Error('只有该任务的派发者可以归档。')
    }
    const result = await this.tasks.archiveTask(task.id, {
      kind: 'bot',
      botId: context.botId
    }, input.note)
    this.appendNotice(
      context.conversationId,
      `任务「${result.task.title}」已归档（archiveId=${result.archive.id}）。归档正文：${result.archive.filePath}`
    )
    const taskService = this.services.get(task.conversationId)
    if (taskService) taskService.updateTaskState(result.task)
    return result
  }

  async viewArchive(
    context: TaskToolContext,
    input: { archiveId?: string; taskId?: string }
  ): Promise<ArchiveDetail> {
    const ref = input.archiveId ?? input.taskId
    if (!ref) throw new Error('请提供 archiveId 或 taskId。')
    const archive = this.tasks.findArchive(ref)
    if (!archive) throw new Error('没有找到对应的归档。')
    const task = this.tasks.getTask(archive.taskId)
    if (!task) throw new Error('归档关联的任务不存在。')
    if (task.organizationId !== context.organizationId) {
      throw new Error('不能查看其他团队的归档。')
    }
    if (task.dispatcherBotId !== context.botId) {
      throw new Error('只有该任务的派发者可以查看归档正文。')
    }
    return this.tasks.readArchive(archive.id)
  }

  listArchives(context: TaskToolContext): ArchiveView[] {
    return this.tasks.listArchiveViews().filter((archive) => {
      const task = this.tasks.getTask(archive.taskId)
      return (
        task !== null &&
        task.organizationId === context.organizationId &&
        task.dispatcherBotId === context.botId
      )
    })
  }

  /* ------------------------------- 内部实现 ------------------------------- */

  private assertChiefToolContext(context: TaskToolContext): void {
    if (!context.isChief) {
      throw new Error('只有团队 Chief 可以查看任务工作区。')
    }
    const organization = this.repo.getOrganization(context.organizationId)
    const chief = organization?.bots.find((bot) => bot.isChief)
    if (!chief || chief.id !== context.botId) {
      throw chiefWorkspaceAccessError('no_chief')
    }
  }

  private reportedToChiefTaskIds(organizationId: string): Set<string> {
    const conversationId = chiefConversationId(organizationId)
    const ids = new Set<string>()
    for (const event of this.tasks.listTaskEvents()) {
      if (event.kind === 'reported' && event.dispatcherConversationId === conversationId) {
        ids.add(event.taskId)
      }
    }
    return ids
  }

  private resolveChiefWorkspaceTask(organizationId: string, taskId: string): TaskRecord {
    const organization = this.repo.getOrganization(organizationId)
    if (!organization) throw new Error('指定的团队不存在。')
    const chief = organization.bots.find((bot) => bot.isChief)
    if (!chief) throw chiefWorkspaceAccessError('no_chief')
    const task = this.tasks.getTask(taskId)
    if (!task) throw chiefWorkspaceAccessError('missing')
    if (task.organizationId !== organizationId) throw chiefWorkspaceAccessError('cross_org')
    if (
      !isTaskVisibleToChief({
        task,
        organizationId,
        chiefBotId: chief.id,
        reportedToChiefTaskIds: this.reportedToChiefTaskIds(organizationId)
      })
    ) {
      throw chiefWorkspaceAccessError('not_visible')
    }
    return task
  }

  /**
   * 用户只允许与系统管家或团队 Chief 对话。
   * 任务会话只能通过 Chief 窗口的只读弹窗查看，不能当作聊天入口。
   */
  private assertUserFacingConversation(conversationId: string): void {
    if (isTaskConversationId(conversationId)) {
      throw new Error('任务会话只能只读查看，不能直接发送消息。')
    }
  }

  private resolveDispatchTarget(
    organization: OrganizationView,
    ref: string,
    caller: BotRecord
  ): BotRecord {
    const trimmed = (ref ?? '').trim()
    if (!trimmed) throw new Error('目标 bot 不能为空。')
    const target = organization.bots.find(
      (bot) => bot.id === trimmed || bot.name === trimmed
    )
    if (target) {
      if (target.isMain) throw new Error('系统管家不能作为任务执行者。')
      return target
    }
    const otherOrganization = this.repo
      .listOrganizations()
      .find((item) =>
        item.bots.some((bot) => bot.id === trimmed || bot.name === trimmed)
      )
    if (otherOrganization && otherOrganization.id !== organization.id) {
      throw new Error(
        `不能跨团队派发：目标「${trimmed}」属于「${otherOrganization.name}」，不属于当前团队「${organization.name}」。`
      )
    }
    throw new Error(
      `目标「${trimmed}」不在团队「${organization.name}」内。当前派发者：${caller.name}。`
    )
  }

  private async launchTask(task: TaskRecord): Promise<void> {
    try {
      const service = await this.getService(task.conversationId)
      const working = this.tasks.markStatus(task.id, 'working')
      service.updateTaskState(working)
      await service.startSend(task.instructions)
    } catch (error) {
      this.failTask(task, error)
      throw error
    }
  }

  private failTask(task: TaskRecord, error: unknown): void {
    const fresh = this.tasks.getTask(task.id)
    if (!fresh || fresh.status === 'archived' || fresh.status === 'failed') return
    const detail = error instanceof Error ? error.message : String(error)
    const failed = this.tasks.markStatus(fresh.id, 'failed')
    this.tasks.recordEvent(failed, 'failed', `任务执行失败：${detail}`)
    if (fresh.dispatcherKind === 'bot') {
      const notice =
        `【任务失败】你派给「${fresh.executorName}」的任务「${fresh.title}」没有启动或执行失败：${detail}`
      const prompt =
        `系统通知：你派给「${fresh.executorName}」的任务「${fresh.title}」（taskId=${fresh.id}）失败：${detail}。` +
        `请向你的派发者/用户如实说明，并决定是否重新派发。`
      void this.notifyDispatcher(failed, notice, prompt).catch((notifyError: unknown) => {
        console.error(`[raya:tasks] notify failure failed task=${failed.id}`, notifyError)
      })
    }
  }

  private async notifyDispatcher(
    task: TaskRecord,
    notice: string,
    prompt: string
  ): Promise<void> {
    if (task.dispatcherKind === 'user') return
    const conversationId = this.tasks.dispatcherConversationId(task)
    try {
      const service = await this.getService(conversationId)
      await service.injectInternalPrompt(prompt, notice)
      console.log(
        `[raya:tasks] report delivered task=${task.id} to=${conversationId}`
      )
    } catch (error) {
      console.error(
        `[raya:tasks] deliver notification failed task=${task.id} to=${conversationId}`,
        error
      )
      throw error
    }
  }

  private appendNotice(conversationId: string, text: string): void {
    const service = this.services.get(conversationId)
    if (service) {
      service.appendAgentNotice(text)
      return
    }
    void this.getService(conversationId)
      .then((created) => created.appendAgentNotice(text))
      .catch((error: unknown) => {
        console.error(`[raya:tasks] append notice failed conversation=${conversationId}`, error)
      })
  }

  private handleTaskRunSettled(
    taskId: string,
    result: { status: 'complete' | 'cancelled' | 'error'; finalText: string }
  ): void {
    const task = this.tasks.getTask(taskId)
    if (!task) return
    const service = this.services.get(task.conversationId)
    if (task.status === 'archived') {
      service?.updateTaskState(task)
      return
    }
    if (result.status === 'error') {
      if (task.status !== 'reported' && task.status !== 'failed') {
        const failed = this.tasks.markStatus(task.id, 'failed')
        this.tasks.recordEvent(failed, 'failed', `任务执行失败：${result.finalText}`)
        if (failed.dispatcherKind === 'bot') {
          void this.notifyDispatcher(
            failed,
            `【任务失败】执行者「${failed.executorName}」的任务「${failed.title}」失败：${result.finalText}`,
            `系统通知：执行者「${failed.executorName}」的任务「${failed.title}」（taskId=${failed.id}）失败：${result.finalText}。请向你的派发者/用户如实说明。`
          ).catch((error: unknown) => {
            console.error('[raya:tasks] notify run failure failed', error)
          })
        }
        service?.updateTaskState(failed)
      }
      return
    }

    if (task.status === 'failed') return

    if (task.dispatcherKind === 'user') {
      if (task.status === 'dispatched' || task.status === 'working') {
        const reported = this.tasks.markStatus(task.id, 'reported')
        this.tasks.recordEvent(
          reported,
          'reported',
          truncate(result.finalText || '执行者完成了任务。', 1200)
        )
        service?.updateTaskState(reported)
      } else if (task.status === 'reported') {
        service?.updateTaskState(task)
      }
      return
    }

    // bot 派发的任务必须明确收口：执行者结束运行却没有 report_task 时，
    // 以前会永远停在 working（派发者既看不到失败也不会收到通知）。
    if (task.status === 'dispatched' || task.status === 'working') {
      const detail =
        result.status === 'cancelled'
          ? '任务运行被取消，未完成汇报。'
          : truncate(
              result.finalText || '执行者结束了任务运行但没有调用 report_task。',
              1200
            )
      const failed = this.tasks.markStatus(task.id, 'failed')
      this.tasks.recordEvent(failed, 'failed', `任务未完成汇报：${detail}`)
      void this.notifyDispatcher(
        failed,
        `【任务未收口】执行者「${failed.executorName}」的任务「${failed.title}」结束了运行但没有汇报：${detail}`,
        `系统通知：你派给「${failed.executorName}」的任务「${failed.title}」（taskId=${failed.id}）结束了运行但没有调用 report_task，已标记为 failed。请向用户如实说明，并决定是否重新派发。`
      ).catch((error: unknown) => {
        console.error('[raya:tasks] notify unreported task failed', error)
      })
      service?.updateTaskState(failed)
      return
    }

    if (task.status === 'reported') {
      service?.updateTaskState(task)
    }
  }

  private async getService(conversationId: string): Promise<ConversationService> {
    const existing = this.services.get(conversationId)
    if (existing) return existing

    const creating = this.creating.get(conversationId)
    if (creating) return creating

    const promise = this.createService(conversationId)
    this.creating.set(conversationId, promise)
    try {
      const service = await promise
      this.services.set(conversationId, service)
      // 新服务已经是按最新工具 / 角色装配的，旧的推迟重建就没有意义了。
      this.deferredRebuilds.delete(conversationId)
      return service
    } finally {
      this.creating.delete(conversationId)
    }
  }

  /** 根据 bot id 解析 Raya 模型设置；未保存过设置时返回空对象，沿用本机 PI 默认。 */
  private modelOptionsFor(botId: string): { model?: unknown; modelRuntime?: unknown } {
    if (!this.modelSettings) return {}
    const ref = this.modelSettings.resolveRef(botId)
    if (!ref) return {}
    const model = this.modelSettings.resolveModel(ref)
    if (!model) return {}
    return { model, modelRuntime: this.modelSettings.getSessionModelRuntime() ?? undefined }
  }

  /** UI 侧设置即时生效后也走这里，避免 UI 与 Main bot 的生效路径分叉。 */
  async refreshModelsForSettingsChange(): Promise<void> {
    await this.applyModelToLiveServices()
  }

  /** 会话 id → 实际使用它的 bot；未知会话返回 null。 */
  private botIdForConversation(conversationId: string): string | null {
    const base = this.repo.getSnapshotBase()
    if (conversationId === MAIN_CONVERSATION_ID) return base.mainBot.id
    if (conversationId.startsWith('chief:')) {
      const organizationId = conversationId.slice('chief:'.length)
      return (
        base.organizations
          .find((org) => org.id === organizationId)
          ?.bots.find((bot) => bot.isChief)?.id ?? null
      )
    }
    const taskId = taskIdFromConversation(conversationId)
    return taskId ? this.repo.getTask(taskId)?.executorBotId ?? null : null
  }

  /** 模型设置确认后，把已打开的会话切换到新模型。 */
  private async applyModelToLiveServices(): Promise<void> {
    if (!this.modelSettings) return
    const botIdFor = (conversationId: string): string | null =>
      this.botIdForConversation(conversationId)
    await Promise.all(
      Array.from(this.services.entries()).map(async ([conversationId, service]) => {
        const botId = botIdFor(conversationId)
        if (!botId) return
        const ref = this.modelSettings!.resolveRef(botId)
        if (!ref) return
        const model = this.modelSettings!.resolveModel(ref)
        if (!model) return
        const label = `${ref.providerId}/${ref.modelId}`
        await service.applyModel(model, label)
      })
    )
  }

  private async createService(conversationId: string): Promise<ConversationService> {
    await this.syncApps()
    if (conversationId === MAIN_CONVERSATION_ID) {
      const mainBot = this.repo.getSnapshotBase().mainBot
      const workspaceDir = join(this.workspaceRoot, 'main-bot')
      const sessionDir = join(workspaceDir, 'sessions')
      await mkdir(sessionDir, { recursive: true })
      const persisted = this.bindDurableConversation(conversationId, 'main', null)
      const apps = this.appCatalog.listForBot(mainBot.id)
      const skills = await this.skillsForBot(mainBot.id)
      // 系统现状随提示词一起注入：省掉一轮「先查再答」，也避免它按旧记忆回答。
      const overview = renderMainBotOverview({
        repo: this.repo,
        modelSettings: this.modelSettings
      })
      // 系统管家是单体：不派发任务，系统级操作走 raya CLI。
      const role = agentRoleForBot(mainBot)
      const identity: AgentIdentity = {
        botId: mainBot.id,
        botName: mainBot.name,
        role,
        organizationId: mainBot.organizationId,
        conversationId,
        taskId: null,
        dispatcherKind: null
      }
      const { tools, toolNames } = await this.toolsForRole(
        role,
        workspaceDir,
        'readwrite',
        identity,
        apps
      )
      const service = new ConversationService({
        conversationId,
        kind: 'main',
        subjectName: mainBot.name,
        subjectTitle: mainBot.title,
        organizationId: null,
        workspaceDir,
        systemPrompt: buildMainBotSystemPrompt(apps, overview, skills),
        backend: this.backend,
        emit: this.emitChat,
        customTools: tools,
        toolNames,
        sessionDir,
        persistSession: true,
        ...persisted,
        ...this.modelOptionsFor(mainBot.id),
        initialDebugSnapshotAt: this.debugSnapshots.getCapturedAt(conversationId),
        debugApps: apps,
        onRoundSnapshot: (snapshot) => this.debugSnapshots.save(snapshot),
        onRunSettled: () => this.handleRunSettled(conversationId)
      })
      console.log(
        `[raya:chat] main bot service created workspace=${workspaceDir} apps=${apps.map((app) => app.command).join(',')} tools=${toolNames.join(',')} sessionFile=${persisted.sessionFile ?? 'new'} messages=${persisted.initialMessages.length}`
      )
      return service
    }

    if (isTaskConversationId(conversationId)) {
      return this.createTaskService(conversationId)
    }

    const organizationId = organizationIdFromConversation(conversationId)
    if (!organizationId) {
      throw new Error('无法识别的会话标识。')
    }
    const organization = this.repo.getOrganization(organizationId)
    if (!organization) throw new Error('该会话所属的团队不存在。')
    const chief = organization.bots.find((bot) => bot.isChief)
    if (!chief) throw new Error('该团队没有 Chief，无法建立 Chief 会话。')

    const tasks = this.repo
      .listTasks()
      .filter((task) => task.organizationId === organization.id)

    const workspaceDir = join(this.workspaceRoot, 'orgs', organization.id, 'chief')
    const sessionDir = join(workspaceDir, 'sessions')
    await mkdir(sessionDir, { recursive: true })
    const persisted = this.bindDurableConversation(conversationId, 'chief', organization.id)
    const apps = this.appCatalog.listForBot(chief.id)
    const skills = await this.skillsForBot(chief.id)
    const role = agentRoleForBot(chief)
    const identity: AgentIdentity = {
      botId: chief.id,
      botName: chief.name,
      role,
      organizationId: organization.id,
      conversationId,
      taskId: null,
      dispatcherKind: null
    }
    const { tools, toolNames } = await this.toolsForRole(
      role,
      workspaceDir,
      'readonly',
      identity,
      apps
    )
    const service = new ConversationService({
      conversationId,
      kind: 'chief',
      subjectName: chief.name,
      subjectTitle: chief.title,
      organizationId: organization.id,
      workspaceDir,
      systemPrompt: buildChiefSystemPrompt(organization, chief, tasks, apps, skills),
      backend: this.backend,
      emit: this.emitChat,
      customTools: tools,
      toolNames,
      sessionDir,
      persistSession: true,
      ...persisted,
      ...this.modelOptionsFor(chief.id),
      initialDebugSnapshotAt: this.debugSnapshots.getCapturedAt(conversationId),
      debugApps: apps,
      onRoundSnapshot: (snapshot) => this.debugSnapshots.save(snapshot),
      onRunSettled: () => this.handleRunSettled(conversationId)
    })
    console.log(
      `[raya:chat] chief service created organization=${organization.id} chief=${chief.id} tools=${toolNames.join(',')} workspace=${workspaceDir} sessionFile=${persisted.sessionFile ?? 'new'} messages=${persisted.initialMessages.length}`
    )
    return service
  }

  /**
   * 为 Main bot / Chief 会话挂上 SQLite 消息与会话文件索引。
   * 任务会话仍走 task_messages，不经过这里。
   */
  private bindDurableConversation(
    conversationId: string,
    kind: ChatKind,
    organizationId: string | null
  ): {
    initialMessages: ChatMessage[]
    sessionFile: string | null
    historyClearedAt: string | null
    onSessionFile: (sessionFile: string | null) => void
    onMessage: (message: ChatMessage) => void
    onResetHistory: () => string | null
  } {
    this.repo.upsertConversation({ id: conversationId, kind, organizationId })
    const record = this.repo.getConversation(conversationId)
    const storedMessages = this.repo.listConversationMessages(conversationId)
    const initialMessages = normalizePendingVaultCards(storedMessages)
    if (initialMessages !== storedMessages) {
      initialMessages.forEach((message, index) => {
        if (message !== storedMessages[index]) {
          this.repo.upsertConversationMessage(conversationId, message)
        }
      })
      console.log(`[raya:chat] expired stale vault cards conversation=${conversationId}`)
    }
    // 上一轮生成被强杀时会留下一条没有回复的用户消息：补一条可见提示，只补一次。
    const interruption = interruptedTurnNotice(initialMessages)
    if (interruption) {
      this.repo.upsertConversationMessage(conversationId, interruption)
      initialMessages.push(interruption)
      console.log(`[raya:chat] marked interrupted turn conversation=${conversationId}`)
    }
    return {
      initialMessages,
      sessionFile: record?.sessionFile ?? null,
      historyClearedAt: this.repo.getAppStateValue(historyClearedKey(conversationId)),
      onSessionFile: (sessionFile: string | null) => {
        this.repo.upsertConversation({ id: conversationId, kind, organizationId })
        this.repo.setConversationSessionFile(conversationId, sessionFile)
      },
      onMessage: (message: ChatMessage) => {
        this.repo.upsertConversation({ id: conversationId, kind, organizationId })
        this.repo.upsertConversationMessage(conversationId, message)
      },
      onResetHistory: () => {
        this.repo.upsertConversation({ id: conversationId, kind, organizationId })
        this.repo.clearConversationMessages(conversationId)
        this.repo.setConversationSessionFile(conversationId, null)
        this.debugSnapshots.delete(conversationId)
        const clearedAt = new Date().toISOString()
        this.repo.setAppStateValue(historyClearedKey(conversationId), clearedAt)
        return clearedAt
      }
    }
  }

  private async createTaskService(conversationId: string): Promise<ConversationService> {
    const taskId = taskIdFromConversation(conversationId)
    if (!taskId) throw new Error('无法识别的任务会话标识。')
    const task = this.tasks.getTask(taskId)
    if (!task) throw new Error('任务不存在。')
    const organization = this.repo.getOrganization(task.organizationId)
    if (!organization) throw new Error('任务所属团队不存在。')
    const executor = organization.bots.find((bot) => bot.id === task.executorBotId)
    if (!executor) throw new Error('任务执行者已不在团队内，无法建立任务会话。')

    const workspaceDir = taskWorkspaceDir(this.workspaceRoot, organization.id, task.id)
    const sessionDir = join(this.workspaceRoot, 'orgs', organization.id, 'task-sessions')
    await mkdir(workspaceDir, { recursive: true })
    await mkdir(sessionDir, { recursive: true })

    const apps = this.appCatalog.listForBot(executor.id)
    const skills = await this.skillsForBot(executor.id)
    const role = agentRoleForBot(executor)
    const identity: AgentIdentity = {
      botId: executor.id,
      botName: executor.name,
      role,
      organizationId: organization.id,
      conversationId,
      taskId: task.id,
      dispatcherKind: task.dispatcherKind
    }
    const { tools, toolNames } = await this.toolsForRole(
      role,
      workspaceDir,
      'readwrite',
      identity,
      apps
    )
    const systemPrompt = buildTaskSystemPrompt({
      organization,
      executor,
      task,
      dispatcherKind: task.dispatcherKind,
      dispatcherName: task.dispatcherName,
      hasReportTool: task.dispatcherKind === 'bot',
      workspaceDir,
      apps,
      skills
    })

    const service = new ConversationService({
      conversationId,
      kind: 'task',
      subjectName: executor.name,
      subjectTitle: executor.title,
      organizationId: organization.id,
      workspaceDir,
      systemPrompt,
      backend: this.backend,
      emit: this.emitChat,
      customTools: tools,
      toolNames,
      initialMessages: this.tasks.listMessages(task.id),
      task,
      sessionFile: task.sessionFile,
      sessionDir,
      persistSession: true,
      ...this.modelOptionsFor(executor.id),
      initialDebugSnapshotAt: this.debugSnapshots.getCapturedAt(conversationId),
      debugApps: apps,
      onRoundSnapshot: (snapshot) => this.debugSnapshots.save(snapshot),
      onSessionFile: (sessionFile: string | null) => {
        if (sessionFile) this.tasks.setSessionFile(task.id, sessionFile)
      },
      onMessage: (message: ChatMessage) => {
        this.tasks.addMessage(task.id, message)
      },
      onRunSettled: (result) => {
        this.handleRunSettled(conversationId)
        this.handleTaskRunSettled(task.id, result)
      }
    })
    console.log(
      `[raya:chat] task service created task=${task.id} dispatcher=${task.dispatcherKind}:${task.dispatcherName} executor=${executor.name} tools=${toolNames.join(',')} workspace=${workspaceDir}`
    )
    console.log(
      `[raya:tasks] task session conversation=${conversationId} sessionFile=${task.sessionFile ?? 'new'} sessionDir=${sessionDir}`
    )
    return service
  }
}
