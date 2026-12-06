import { randomUUID } from 'node:crypto'
import { safeStorage, utilityProcess, type UtilityProcess } from 'electron'
import type {
  RuntimeHealth
} from '../shared/ipc'
import type { ChatEvent, ChatSessionPreview, ChatSessionState, ChatToolCall, TaskConversationView } from '../shared/chat'
import {
  applyMessageChunk,
  applyMessagePart,
  applyMessageTool,
  cloneChatMessage,
  cloneChatMessagePart
} from '../shared/chat'
import type { ChatDebugSnapshot } from '../shared/debug'
import type { GeneralSettingsView } from '../shared/general-settings'
import type {
  ArchiveDetail,
  OrganizationSnapshot,
  SystemAction
} from '../shared/organization'
import type {
  ListWorkspaceInput,
  ReadWorkspaceFileInput,
  WorkspaceFileResult,
  WorkspaceListResult
} from '../shared/workspace'
import type {
  ModelBlockInfo,
  ModelCatalogView,
  ModelSettingsOperation,
  ModelSettingsView
} from '../shared/model-settings'
import type { AppAdminView, AppGrantsResult } from '../shared/apps'
import type {
  SkillDetail,
  SkillVisibilityResult,
  SkillListResult,
  SkillRefreshResult,
  SkillUploadPreview,
  SkillUploadResult
} from '../shared/skills'
import type {
  VaultRequestCancelInput,
  VaultRequestCancelResult,
  VaultRequestSubmitInput,
  VaultRequestSubmitResult
} from '../shared/vault'
import type {
  ProviderKeyCancelInput,
  ProviderKeyCancelResult,
  ProviderKeySubmitInput,
  ProviderKeySubmitResult
} from '../shared/provider-key'
import { writeStderr, writeStdout } from './stdio-guard'
import {
  RUNTIME_PROTOCOL_VERSION,
  type AppsAckMessage,
  type ChatAckMessage,
  type ChatDeltaMessage,
  type ChatPartMessage,
  type ChatPreviewsAckMessage,
  type ChatReasoningMessage,
  type ChatStateMessage,
  type ChatToolMessage,
  type MainToRuntimeMessage,
  type OrgAckMessage,
  type OrgSnapshotMessage,
  type PongResponse,
  type RuntimeReadyMessage,
  type RuntimeToMainMessage,
  type SettingsAckMessage,
  type SkillsAckMessage,
  type TaskAckMessage,
  type VaultAckMessage,
  type ProviderKeyAckMessage
} from '../shared/runtime-protocol'
import type { VaultService } from './vault-service'

const READY_TIMEOUT_MS = 8_000
const PING_TIMEOUT_MS = 4_000
const CHAT_REQUEST_TIMEOUT_MS = 30_000
const CHAT_NEW_TIMEOUT_MS = 60_000
const ORG_REQUEST_TIMEOUT_MS = 8_000
const ARCHIVE_REQUEST_TIMEOUT_MS = 20_000
const CLOSE_TIMEOUT_MS = 3_000
/** 卡片有效期由 runtime 决定；主进程只做兜底清理，最长不超过这个值。 */
const VAULT_REQUEST_MAX_MS = 31 * 60_000

interface PendingPing {
  requestId: string
  sentAt: number
  timer: NodeJS.Timeout
  resolve: (health: RuntimeHealth) => void
}

interface PendingRequest {
  resolve: (value: unknown) => void
  reject: (error: Error) => void
  timer: NodeJS.Timeout
}

interface PendingVaultRequest {
  requestId: string
  conversationId: string
  botId: string
  organizationId: string | null
  name: string
  description: string
  rotate: boolean
  timer: NodeJS.Timeout
}

type HealthListener = (health: RuntimeHealth) => void
type ChatListener = (event: ChatEvent) => void
type OrgListener = (snapshot: OrganizationSnapshot) => void

/**
 * 主进程侧的 runtime 看管器。
 * 负责拉起 utilityProcess、握手、健康检查、会话 / 团队命令转发与状态缓存。
 * agent 会话本身完全在 runtime 进程内，主进程不接触 PI SDK。
 */
export class RuntimeSupervisor {
  private child: UtilityProcess | null = null
  private pendingPing: PendingPing | null = null
  private readyTimer: NodeJS.Timeout | null = null
  private stopping = false
  private readonly listeners = new Set<HealthListener>()
  private readonly chatListeners = new Set<ChatListener>()
  private readonly orgListeners = new Set<OrgListener>()
  private readonly pendingRequests = new Map<string, PendingRequest>()
  private readonly pendingVaultRequests = new Map<string, PendingVaultRequest>()
  private readonly chatStates = new Map<string, ChatSessionState>()
  private orgSnapshot: OrganizationSnapshot | null = null

  private health: RuntimeHealth = {
    status: 'starting',
    pid: null,
    latencyMs: null,
    lastCheckedAt: null,
    checkCount: 0,
    detail: '准备拉起后台运行时',
    runtimeStartedAt: null
  }

  constructor(
    private readonly runtimeEntryPath: string,
    private readonly workspaceDir: string,
    private readonly appsDir: string,
    private readonly builtinAppsDir: string,
    private readonly appBinDir: string,
    private readonly databasePath: string,
    private readonly skillsDir: string,
    private readonly builtinSkillsDir: string,
    private readonly vault: VaultService
  ) {}

  getHealth(): RuntimeHealth {
    return { ...this.health }
  }

  onHealthChanged(listener: HealthListener): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  onChatEvent(listener: ChatListener): () => void {
    this.chatListeners.add(listener)
    return () => {
      this.chatListeners.delete(listener)
    }
  }

  onOrgSnapshot(listener: OrgListener): () => void {
    this.orgListeners.add(listener)
    return () => {
      this.orgListeners.delete(listener)
    }
  }

  start(): void {
    if (this.child) return
    this.stopping = false

    this.updateHealth({
      status: 'starting',
      detail: '正在拉起后台运行时（utilityProcess）'
    })
    console.log(`[raya:main] forking utilityProcess entry=${this.runtimeEntryPath}`)

    const child = utilityProcess.fork(this.runtimeEntryPath, [], {
      serviceName: 'Raya Runtime',
      stdio: 'pipe',
      env: {
        ...process.env,
        RAYA_RUNTIME: '1',
        RAYA_WORKSPACE_DIR: this.workspaceDir,
        RAYA_APPS_DIR: this.appsDir,
        RAYA_BUILTIN_APPS_DIR: this.builtinAppsDir,
        RAYA_APP_BIN_DIR: this.appBinDir,
        RAYA_DB_PATH: this.databasePath,
        RAYA_SKILLS_DIR: this.skillsDir,
        RAYA_BUILTIN_SKILLS_DIR: this.builtinSkillsDir,
        RAYA_APP_VAULT_PATH: this.vault.getPath()
      }
    })
    this.child = child

    // 转发 runtime 输出时只走守护过的写入口：父进程管道断开（EPIPE）时静默丢弃。
    child.stdout?.on('data', (chunk: Buffer) => {
      writeStdout(String(chunk))
    })
    child.stderr?.on('data', (chunk: Buffer) => {
      writeStderr(String(chunk))
    })
    // utilityProcess 的 stdout/stderr 是 PassThrough：没有 error 监听器时，
    // 管道出错会变成 unhandled 'error' → uncaughtException。
    child.stdout?.on('error', (error: Error) => {
      console.error('[raya:main] runtime stdout stream error', error)
    })
    child.stderr?.on('error', (error: Error) => {
      console.error('[raya:main] runtime stderr stream error', error)
    })

    child.on('spawn', () => {
      console.log(`[raya:main] utilityProcess spawned pid=${child.pid ?? 'unknown'}`)
      this.updateHealth({
        status: 'connecting',
        pid: child.pid ?? null,
        detail: '进程已创建，等待 runtime-ready 握手'
      })
    })

    child.on('message', (message: unknown) => {
      this.handleRuntimeMessage(message as RuntimeToMainMessage)
    })

    child.on('exit', (code) => {
      const wasStopping = this.stopping
      this.clearTimers()
      this.pendingPing?.resolve(this.getHealth())
      this.pendingPing = null
      this.rejectRequests(
        new Error('后台运行时已退出，会话中断。请重启 Raya 后重试。')
      )
      this.child = null
      console.log(`[raya:main] utilityProcess exited code=${code} stopping=${wasStopping}`)

      if (wasStopping) {
        this.updateHealth({
          status: 'stopped',
          pid: null,
          latencyMs: null,
          detail: 'Raya 退出，后台运行时已停止'
        })
        for (const state of this.chatStates.values()) {
          this.applyChatState({
            ...state,
            phase: 'closed',
            statusText: '会话已关闭',
            updatedAt: new Date().toISOString()
          })
        }
      } else {
        this.updateHealth({
          status: 'error',
          latencyMs: null,
          detail: `后台运行时意外退出（exit code ${code}）`
        })
        const message = '后台运行时意外退出，会话已中断。请重启 Raya 后重试。'
        for (const state of this.chatStates.values()) {
          this.applyChatState({
            ...state,
            phase: 'error',
            statusText: '会话已中断',
            error: message,
            messages: [
              ...state.messages,
              {
                id: `system-${randomUUID()}`,
                role: 'system',
                text: message,
                status: 'error',
                createdAt: new Date().toISOString()
              }
            ],
            updatedAt: new Date().toISOString()
          })
        }
      }
    })

    this.readyTimer = setTimeout(() => {
      if (!this.child || this.health.status === 'ready') return
      console.error(`[raya:main] runtime-ready timeout after ${READY_TIMEOUT_MS}ms`)
      this.updateHealth({
        status: 'error',
        detail: `等待 runtime-ready 超时（${READY_TIMEOUT_MS} ms）`
      })
    }, READY_TIMEOUT_MS)
  }

  /** 供界面按钮调用；返回本次检查后的状态。 */
  async checkHealth(): Promise<RuntimeHealth> {
    if (!this.child) {
      this.updateHealth({
        status: 'stopped',
        detail: '后台运行时未启动，无法执行健康检查'
      })
      return this.getHealth()
    }

    this.updateHealth({ detail: '正在执行手动健康检查…' })
    return this.performPing()
  }

  async getChatState(conversationId: string): Promise<ChatSessionState> {
    const cached = this.chatStates.get(conversationId)
    if (!this.child) {
      if (cached) return cloneChatState(cached)
      throw new Error('后台运行时尚未就绪，请稍后重试。')
    }

    try {
      const ack = await this.request<ChatAckMessage>(
        { type: 'chat-get-state', requestId: randomUUID(), conversationId },
        '读取会话状态',
        5_000
      )
      if (!ack.ok || !ack.state) throw new Error(ack.error ?? '读取会话状态失败。')
      this.applyChatState(ack.state)
      return cloneChatState(ack.state)
    } catch (error) {
      if (cached) return cloneChatState(cached)
      throw error
    }
  }

  /**
   * 侧栏预览：一次 IPC 拿多会话摘要。
   * 与 getChatState 分开的理由：预览是高频、无状态、不需要会话完整历史的读取，
   * 不能和导航 / 发送共用同一条重路径。
   */
  async getChatPreviews(conversationIds: string[]): Promise<ChatSessionPreview[]> {
    if (!this.child || conversationIds.length === 0) return []
    const ack = await this.request<ChatPreviewsAckMessage>(
      { type: 'chat-get-previews', requestId: randomUUID(), conversationIds },
      '读取会话预览',
      5_000
    )
    if (!ack.ok) throw new Error(ack.error ?? '读取会话预览失败。')
    return (ack.previews ?? []).map((preview) => ({ ...preview }))
  }

  /**
   * 显式导航：用户真的打开了这条会话，才记成「上次活动会话」。
   * 这是 fire-and-forget：记不住也不应该阻塞界面，失败只记录日志。
   */
  markActiveConversation(conversationId: string): void {
    if (!this.child) return
    void this.request<ChatAckMessage>(
      { type: 'chat-set-active', requestId: randomUUID(), conversationId },
      '记录当前会话',
      3_000
    ).catch((error: unknown) => {
      console.warn('[raya:main] mark active conversation failed', error)
    })
  }

  async sendChatMessage(conversationId: string, text: string): Promise<ChatSessionState> {
    const ack = await this.request<ChatAckMessage>(
      { type: 'chat-send', requestId: randomUUID(), conversationId, text },
      '发送消息',
      CHAT_REQUEST_TIMEOUT_MS
    )
    if (!ack.ok) {
      if (ack.state) this.applyChatState(ack.state)
      throw new Error(ack.error ?? '发送消息失败。')
    }
    if (ack.state) this.applyChatState(ack.state)
    return this.requireCachedChat(conversationId)
  }

  async cancelChat(conversationId: string): Promise<ChatSessionState> {
    const ack = await this.request<ChatAckMessage>(
      { type: 'chat-cancel', requestId: randomUUID(), conversationId },
      '取消生成',
      CHAT_REQUEST_TIMEOUT_MS
    )
    if (!ack.ok) {
      if (ack.state) this.applyChatState(ack.state)
      throw new Error(ack.error ?? '取消生成失败。')
    }
    if (ack.state) this.applyChatState(ack.state)
    return this.requireCachedChat(conversationId)
  }

  async newChatConversation(conversationId: string): Promise<ChatSessionState> {
    const ack = await this.request<ChatAckMessage>(
      { type: 'chat-new', requestId: randomUUID(), conversationId },
      '新建会话',
      CHAT_NEW_TIMEOUT_MS
    )
    if (!ack.ok) {
      if (ack.state) this.applyChatState(ack.state)
      throw new Error(ack.error ?? '新建会话失败。')
    }
    if (ack.state) this.applyChatState(ack.state)
    return this.requireCachedChat(conversationId)
  }

  async getOrganizationSnapshot(): Promise<OrganizationSnapshot> {
    if (!this.child) {
      if (this.orgSnapshot) return cloneSnapshot(this.orgSnapshot)
      throw new Error('后台运行时尚未就绪，暂时无法读取团队数据。')
    }
    try {
      const ack = await this.request<OrgAckMessage>(
        { type: 'org-get-snapshot', requestId: randomUUID() },
        '读取团队数据',
        5_000
      )
      if (!ack.ok || !ack.snapshot) throw new Error(ack.error ?? '读取团队数据失败。')
      this.applySnapshot(ack.snapshot)
      return cloneSnapshot(ack.snapshot)
    } catch (error) {
      if (this.orgSnapshot) return cloneSnapshot(this.orgSnapshot)
      throw error
    }
  }

  async setCurrentOrganization(organizationId: string): Promise<OrganizationSnapshot> {
    return this.requestOrganization(
      {
        type: 'org-set-current',
        requestId: randomUUID(),
        organizationId
      },
      '切换当前团队'
    )
  }

  async applySystemAction(action: SystemAction): Promise<OrganizationSnapshot> {
    return this.requestOrganization(
      { type: 'org-apply', requestId: randomUUID(), action },
      '执行系统变更',
      30_000
    )
  }

  async getGeneralSettings(): Promise<GeneralSettingsView> {
    const ack = await this.request<SettingsAckMessage>(
      { type: 'settings-get-general', requestId: randomUUID() },
      '读取通用设置',
      ORG_REQUEST_TIMEOUT_MS
    )
    if (!ack.ok || !ack.general) throw new Error(ack.error ?? '读取通用设置失败。')
    return { ...ack.general }
  }

  async setDebugMode(debugMode: boolean): Promise<GeneralSettingsView> {
    const ack = await this.request<SettingsAckMessage>(
      { type: 'settings-set-debug-mode', requestId: randomUUID(), debugMode },
      '保存调试模式',
      ORG_REQUEST_TIMEOUT_MS
    )
    if (!ack.ok || !ack.general) throw new Error(ack.error ?? '保存调试模式失败。')
    return { ...ack.general }
  }

  async getDebugSnapshot(conversationId: string): Promise<ChatDebugSnapshot | null> {
    const ack = await this.request<ChatAckMessage>(
      { type: 'chat-get-debug-snapshot', requestId: randomUUID(), conversationId },
      '读取会话调试信息',
      ORG_REQUEST_TIMEOUT_MS
    )
    if (!ack.ok) throw new Error(ack.error ?? '读取会话调试信息失败。')
    return ack.debugSnapshot ?? null
  }

  async getModelCatalog(): Promise<ModelCatalogView> {
    const ack = await this.request<SettingsAckMessage>(
      { type: 'settings-get-catalog', requestId: randomUUID() },
      '读取模型目录',
      ORG_REQUEST_TIMEOUT_MS
    )
    if (!ack.ok || !ack.catalog) throw new Error(ack.error ?? '读取模型目录失败。')
    return ack.catalog
  }

  async getModelSettings(): Promise<ModelSettingsView> {
    const ack = await this.request<SettingsAckMessage>(
      { type: 'settings-get-model', requestId: randomUUID() },
      '读取模型设置',
      ORG_REQUEST_TIMEOUT_MS
    )
    if (!ack.ok || !ack.settings) throw new Error(ack.error ?? '读取模型设置失败。')
    return ack.settings
  }

  async applyModelOperation(operation: ModelSettingsOperation): Promise<ModelSettingsView> {
    const ack = await this.request<SettingsAckMessage>(
      { type: 'settings-apply-operation', requestId: randomUUID(), operation },
      '保存供应商与模型设置',
      ORG_REQUEST_TIMEOUT_MS
    )
    if (!ack.ok || !ack.settings) throw new Error(ack.error ?? '保存供应商与模型设置失败。')
    return ack.settings
  }

  async checkModelBlock(
    kind: 'uncheck' | 'remove',
    providerId: string,
    modelId?: string
  ): Promise<ModelBlockInfo | null> {
    const ack = await this.request<SettingsAckMessage>(
      { type: 'settings-check-block', requestId: randomUUID(), kind, providerId, modelId },
      '检查模型引用',
      ORG_REQUEST_TIMEOUT_MS
    )
    if (!ack.ok) throw new Error(ack.error ?? '检查模型引用失败。')
    return ack.blocked ?? null
  }

  async listApps(): Promise<AppAdminView[]> {
    const ack = await this.request<AppsAckMessage>(
      { type: 'apps-list', requestId: randomUUID() },
      '列出工具包',
      ORG_REQUEST_TIMEOUT_MS
    )
    if (!ack.ok || !ack.apps) throw new Error(ack.error ?? '列出工具包失败。')
    return ack.apps.map((app) => ({ ...app }))
  }

  async deleteApp(appId: string): Promise<AppAdminView[]> {
    const ack = await this.request<AppsAckMessage>(
      { type: 'apps-delete', requestId: randomUUID(), appId },
      '删除工具包',
      ARCHIVE_REQUEST_TIMEOUT_MS
    )
    if (!ack.ok) throw new Error(ack.error ?? '删除工具包失败。')
    if (!ack.apps) throw new Error('删除工具包后没有返回最新工具包列表。')
    return ack.apps.map((app) => ({ ...app }))
  }

  async setAppGrants(appId: string, botIds: string[]): Promise<AppGrantsResult> {
    const ack = await this.request<AppsAckMessage>(
      { type: 'apps-set-grants', requestId: randomUUID(), appId, botIds },
      '更新工具包授权对象',
      CHAT_NEW_TIMEOUT_MS
    )
    if (!ack.ok || !ack.apps || !ack.affectedBotIds) {
      throw new Error(ack.error ?? '更新工具包授权对象失败。')
    }
    return {
      apps: ack.apps.map((app) => ({ ...app })),
      affectedBotIds: [...ack.affectedBotIds]
    }
  }

  /* ------------------------------- 技能管理 ------------------------------- */

  async listSkills(): Promise<SkillListResult> {
    const ack = await this.request<SkillsAckMessage>(
      { type: 'skills-list', requestId: randomUUID() },
      '列出技能',
      ARCHIVE_REQUEST_TIMEOUT_MS
    )
    if (!ack.ok) throw new Error(ack.error ?? '列出技能失败。')
    return {
      skills: ack.skills ?? [],
      builtinRootAvailable: ack.builtinRootAvailable !== false
    }
  }

  async getSkillDetail(skillId: string): Promise<SkillDetail> {
    const ack = await this.request<SkillsAckMessage>(
      { type: 'skills-detail', requestId: randomUUID(), skillId },
      '读取技能详情',
      ARCHIVE_REQUEST_TIMEOUT_MS
    )
    if (!ack.ok || !ack.detail) throw new Error(ack.error ?? '读取技能详情失败。')
    return ack.detail
  }

  /** 上传前解析源目录；不复制、不落库。 */
  async inspectSkillUpload(sourceDir: string): Promise<SkillUploadPreview> {
    const ack = await this.request<SkillsAckMessage>(
      { type: 'skills-inspect-upload', requestId: randomUUID(), sourceDir },
      '检查技能目录',
      ARCHIVE_REQUEST_TIMEOUT_MS
    )
    if (!ack.ok || !ack.preview) throw new Error(ack.error ?? '检查技能目录失败。')
    return ack.preview
  }

  async uploadSkill(sourceDir: string, overwrite: boolean): Promise<SkillUploadResult> {
    const ack = await this.request<SkillsAckMessage>(
      { type: 'skills-upload', requestId: randomUUID(), sourceDir, overwrite },
      '导入技能',
      CHAT_NEW_TIMEOUT_MS
    )
    if (!ack.ok || !ack.upload) throw new Error(ack.error ?? '导入技能失败。')
    return ack.upload
  }

  async refreshSkills(): Promise<SkillRefreshResult> {
    const ack = await this.request<SkillsAckMessage>(
      { type: 'skills-refresh', requestId: randomUUID() },
      '刷新技能',
      CHAT_NEW_TIMEOUT_MS
    )
    if (!ack.ok || !ack.refresh) throw new Error(ack.error ?? '刷新技能失败。')
    return ack.refresh
  }

  async setSkillVisibility(skillId: string, botIds: string[]): Promise<SkillVisibilityResult> {
    const ack = await this.request<SkillsAckMessage>(
      { type: 'skills-set-visibility', requestId: randomUUID(), skillId, botIds },
      '更新技能可见范围',
      CHAT_NEW_TIMEOUT_MS
    )
    if (!ack.ok || !ack.visibility) throw new Error(ack.error ?? '更新技能可见范围失败。')
    return ack.visibility
  }

  async deleteSkill(skillId: string): Promise<SkillVisibilityResult> {
    const ack = await this.request<SkillsAckMessage>(
      { type: 'skills-delete', requestId: randomUUID(), skillId },
      '删除技能',
      CHAT_NEW_TIMEOUT_MS
    )
    if (!ack.ok || !ack.visibility) throw new Error(ack.error ?? '删除技能失败。')
    return ack.visibility
  }

  async getArchive(archiveId: string): Promise<ArchiveDetail> {
    const ack = await this.request<TaskAckMessage>(
      { type: 'task-get-archive', requestId: randomUUID(), archiveId },
      '读取归档正文',
      8_000
    )
    if (!ack.ok || !ack.detail) throw new Error(ack.error ?? '读取归档正文失败。')
    return { ...ack.detail }
  }

  async listWorkspace(input: ListWorkspaceInput): Promise<WorkspaceListResult> {
    const ack = await this.request<TaskAckMessage>(
      { type: 'task-list-workspace', requestId: randomUUID(), input },
      '列出任务工作区',
      8_000
    )
    if (!ack.ok || !ack.workspaceList) throw new Error(ack.error ?? '列出任务工作区失败。')
    return { ...ack.workspaceList, entries: [...ack.workspaceList.entries] }
  }

  async readWorkspaceFile(input: ReadWorkspaceFileInput): Promise<WorkspaceFileResult> {
    const ack = await this.request<TaskAckMessage>(
      { type: 'task-read-workspace-file', requestId: randomUUID(), input },
      '读取任务工作区文件',
      8_000
    )
    if (!ack.ok || !ack.workspaceFile) throw new Error(ack.error ?? '读取任务工作区文件失败。')
    return { ...ack.workspaceFile }
  }

  async getTaskConversation(
    organizationId: string,
    taskId: string
  ): Promise<TaskConversationView> {
    const ack = await this.request<TaskAckMessage>(
      { type: 'task-get-conversation', requestId: randomUUID(), organizationId, taskId },
      '读取任务会话',
      8_000
    )
    if (!ack.ok || !ack.taskConversation) {
      throw new Error(ack.error ?? '读取任务会话失败。')
    }
    return {
      ...ack.taskConversation,
      messages: ack.taskConversation.messages.map((message) => ({ ...message }))
    }
  }

  /** Raya 退出时先请求 runtime 释放会话和 SQLite，再终止进程。 */
  async shutdown(): Promise<void> {
    if (!this.child) return
    this.stopping = true
    console.log('[raya:main] graceful shutdown: closing runtime sessions')
    await this.closeRuntime().catch((error: unknown) => {
      console.error('[raya:main] close runtime failed', error)
    })
    this.stop()
  }

  stop(): void {
    this.clearVaultRequests()
    if (!this.child) return
    this.stopping = true
    console.log('[raya:main] stopping utilityProcess')
    this.clearTimers()
    this.rejectRequests(new Error('后台运行时正在停止，会话已关闭。'))
    this.child.kill()
    this.child = null
    this.updateHealth({
      status: 'stopped',
      pid: null,
      latencyMs: null,
      detail: 'Raya 退出，后台运行时已停止'
    })
    for (const state of this.chatStates.values()) {
      this.applyChatState({
        ...state,
        phase: 'closed',
        statusText: '会话已关闭',
        updatedAt: new Date().toISOString()
      })
    }
  }

  /** 主进程用 Electron safeStorage 代理密钥加解密；错误信息不回传任何密钥内容。 */
  private handleCryptoRequest(
    requestId: string,
    kind: 'encrypt' | 'decrypt',
    value: string
  ): void {
    void this.runCryptoRequest(requestId, kind, value)
  }

  /**
   * safeStorage 的异步 API：不阻塞主进程，也不再触发弃用警告。
   * 密文格式与同步 API 一致（Electron 文档：两者可互解），密钥存储格式不变。
   */
  private async runCryptoRequest(
    requestId: string,
    kind: 'encrypt' | 'decrypt',
    value: string
  ): Promise<void> {
    try {
      if (!(await safeStorage.isAsyncEncryptionAvailable())) {
        throw new Error('系统密钥加密不可用，无法保存密钥。')
      }
      const result =
        kind === 'encrypt'
          ? (await safeStorage.encryptStringAsync(value)).toString('base64')
          : (await safeStorage.decryptStringAsync(Buffer.from(value, 'base64'))).result
      this.child?.postMessage({
        type: 'settings-crypto-ack',
        requestId,
        ok: true,
        value: result
      } satisfies MainToRuntimeMessage)
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      console.error(`[raya:main] settings crypto ${kind} failed: ${detail}`)
      this.child?.postMessage({
        type: 'settings-crypto-ack',
        requestId,
        ok: false,
        error: detail
      } satisfies MainToRuntimeMessage)
    }
  }

  /** `vault list`：只回条目名与用途，值永远不经过这条通道。 */
  private handleVaultList(message: {
    requestId: string
    botId: string
    organizationId: string | null
  }): void {
    try {
      const entries = this.vault.listForAgent({
        botId: message.botId,
        organizationId: message.organizationId
      })
      this.postVaultAck({ requestId: message.requestId, ok: true, entries })
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      console.error(`[raya:main] vault list failed: ${detail}`)
      this.postVaultAck({ requestId: message.requestId, ok: false, error: detail })
    }
  }

  /** shell 执行前的解析：主进程逐项校验授权，任何一个失败都整体失败。 */
  private handleVaultResolve(message: {
    requestId: string
    botId: string
    organizationId: string | null
    conversationId: string
    names: string[]
  }): void {
    try {
      if (!Array.isArray(message.names) || message.names.length === 0) {
        throw new Error('保险库引用为空。')
      }
      const values = this.vault.resolveForAgent(
        { botId: message.botId, organizationId: message.organizationId },
        message.names,
        message.conversationId
      )
      this.postVaultAck({ requestId: message.requestId, ok: true, values })
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      // 失败原因只包含条目名和授权说明，不含密钥值。
      console.error(`[raya:main] vault resolve failed bot=${message.botId}: ${detail}`)
      this.postVaultAck({ requestId: message.requestId, ok: false, error: detail })
    }
  }

  /** `vault request` 出卡片前检查条目；只回元数据，不含密钥。 */
  private handleVaultInspect(message: {
    requestId: string
    botId: string
    organizationId: string | null
    name: string
  }): void {
    try {
      const inspection = this.vault.inspectForAgent(
        { botId: message.botId, organizationId: message.organizationId },
        message.name
      )
      this.postVaultAck({
        requestId: message.requestId,
        ok: true,
        inspection
      })
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      console.error(`[raya:main] vault inspect failed: ${detail}`)
      this.postVaultAck({ requestId: message.requestId, ok: false, error: detail })
    }
  }

  /** 登记待填写请求；真正的密钥值只在 submitVaultRequest 时进入主进程。 */
  private handleVaultRequestOpen(message: {
    requestId: string
    conversationId: string
    botId: string
    organizationId: string | null
    name: string
    description: string
    rotate: boolean
    expiresAt: string
  }): void {
    if (this.stopping) {
      this.postVaultAck({
        requestId: message.requestId,
        ok: false,
        error: 'Raya 正在退出，无法发起密钥填写。'
      })
      return
    }
    if (this.pendingVaultRequests.has(message.requestId)) {
      this.postVaultAck({
        requestId: message.requestId,
        ok: false,
        error: '重复的密钥填写请求。'
      })
      return
    }
    const expiresAt = Date.parse(message.expiresAt)
    const delay = Number.isFinite(expiresAt)
      ? Math.min(Math.max(expiresAt - Date.now(), 1_000), VAULT_REQUEST_MAX_MS)
      : VAULT_REQUEST_MAX_MS
    const timer = setTimeout(() => {
      const pending = this.pendingVaultRequests.get(message.requestId)
      if (!pending) return
      this.pendingVaultRequests.delete(message.requestId)
      this.postVaultRequestResult({
        requestId: pending.requestId,
        ok: false,
        state: 'expired',
        error: '密钥填写等待超时，条目未保存。'
      })
    }, delay)
    timer.unref?.()
    this.pendingVaultRequests.set(message.requestId, {
      requestId: message.requestId,
      conversationId: message.conversationId,
      botId: message.botId,
      organizationId: message.organizationId,
      name: message.name,
      description: message.description,
      rotate: message.rotate === true,
      timer
    })
    this.postVaultAck({
      requestId: message.requestId,
      ok: true,
      requestOpened: true
    })
  }

  private handleVaultRequestClose(message: { requestId: string }): void {
    const pending = this.pendingVaultRequests.get(message.requestId)
    if (!pending) return
    clearTimeout(pending.timer)
    this.pendingVaultRequests.delete(message.requestId)
  }

  /** 用户点击卡片确定：值从 renderer 直达主进程，写库后再唤醒 runtime。 */
  async submitVaultRequest(
    input: VaultRequestSubmitInput
  ): Promise<VaultRequestSubmitResult> {
    const pending = this.pendingVaultRequests.get(input.requestId)
    if (!pending) {
      return { ok: false, error: '这张密钥卡片已失效，请重新发起请求。' }
    }
    if (pending.conversationId !== input.conversationId) {
      return { ok: false, error: '这张密钥卡片不属于当前会话。' }
    }
    try {
      const result = await this.vault.applyAgentRequest({
        identity: {
          botId: pending.botId,
          organizationId: pending.organizationId
        },
        name: pending.name,
        description: pending.description,
        value: input.value,
        rotate: pending.rotate
      })
      clearTimeout(pending.timer)
      this.pendingVaultRequests.delete(input.requestId)
      this.postVaultRequestResult({
        requestId: input.requestId,
        ok: true,
        state: 'submitted',
        name: result.name,
        created: result.created
      })
      return { ok: true, name: result.name }
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      // 失败原因只包含条目名和授权说明，不含密钥值；卡片保留，用户可以重试。
      console.error(`[raya:main] vault request submit failed request=${input.requestId}`)
      return { ok: false, error: detail }
    }
  }

  /** 用户点击卡片取消：清理待处理记录并让挂起的 CLI 立即结束。 */
  cancelVaultRequest(input: VaultRequestCancelInput): VaultRequestCancelResult {
    const pending = this.pendingVaultRequests.get(input.requestId)
    if (!pending) {
      return { ok: false, error: '这张密钥卡片已失效。' }
    }
    if (pending.conversationId !== input.conversationId) {
      return { ok: false, error: '这张密钥卡片不属于当前会话。' }
    }
    clearTimeout(pending.timer)
    this.pendingVaultRequests.delete(input.requestId)
    this.postVaultRequestResult({
      requestId: input.requestId,
      ok: false,
      state: 'cancelled',
      error: '用户取消了密钥填写，条目未保存。'
    })
    return { ok: true }
  }

  /**
   * 供应商密钥卡片提交：主进程只做中转，值直接转给 runtime。
   * 不记录值；runtime 负责校验卡片、写密钥并回执。
   */
  async submitProviderKey(input: ProviderKeySubmitInput): Promise<ProviderKeySubmitResult> {
    try {
      const ack = await this.request<ProviderKeyAckMessage>(
        {
          type: 'provider-key-submit',
          requestId: randomUUID(),
          cardRequestId: input.requestId,
          conversationId: input.conversationId,
          value: input.value
        },
        '保存供应商密钥',
        15_000
      )
      return ack.ok ? { ok: true } : { ok: false, error: ack.error ?? '保存失败。' }
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : String(error)
      }
    }
  }

  async cancelProviderKey(input: ProviderKeyCancelInput): Promise<ProviderKeyCancelResult> {
    try {
      const ack = await this.request<ProviderKeyAckMessage>(
        {
          type: 'provider-key-cancel',
          requestId: randomUUID(),
          cardRequestId: input.requestId,
          conversationId: input.conversationId
        },
        '取消供应商密钥填写',
        8_000
      )
      return ack.ok ? { ok: true } : { ok: false, error: ack.error ?? '取消失败。' }
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : String(error)
      }
    }
  }

  private postVaultRequestResult(payload: {
    requestId: string
    ok: boolean
    state: 'submitted' | 'cancelled' | 'expired'
    name?: string
    created?: boolean
    error?: string
  }): void {
    this.child?.postMessage({
      type: 'vault-request-result',
      ...payload
    } satisfies MainToRuntimeMessage)
  }

  /** runtime 重启 / Raya 退出时清掉兜底计时器；旧卡片随 runtime 一起失效。 */
  private clearVaultRequests(): void {
    for (const pending of this.pendingVaultRequests.values()) {
      clearTimeout(pending.timer)
    }
    this.pendingVaultRequests.clear()
  }

  private postVaultAck(
    payload: Omit<VaultAckMessage, 'type'>
  ): void {
    this.child?.postMessage({ type: 'vault-ack', ...payload } satisfies MainToRuntimeMessage)
  }

  private handleRuntimeMessage(message: RuntimeToMainMessage): void {
    if (!message || typeof message !== 'object') return

    switch (message.type) {
      case 'runtime-ready':
        this.handleReady(message)
        return
      case 'pong':
        this.handlePong(message)
        return
      case 'chat-state':
        this.handleChatState(message)
        return
      case 'chat-part':
        this.handleChatPart(message)
        return
      case 'chat-delta':
        this.handleChatDelta(message)
        return
      case 'chat-reasoning':
        this.handleChatReasoning(message)
        return
      case 'chat-tool':
        this.handleChatTool(message)
        return
      case 'chat-ack':
        this.resolveRequest(message.requestId, message)
        return
      case 'chat-previews-ack':
        this.resolveRequest(message.requestId, message)
        return
      case 'org-snapshot':
        this.handleOrgSnapshot(message)
        return
      case 'org-ack':
        this.resolveRequest(message.requestId, message)
        return
      case 'task-ack':
        this.resolveRequest(message.requestId, message)
        return
      case 'settings-ack':
        this.resolveRequest(message.requestId, message)
        return
      case 'apps-ack':
        this.resolveRequest(message.requestId, message)
        return
      case 'skills-ack':
        this.resolveRequest(message.requestId, message)
        return
      case 'vault-list':
        this.handleVaultList(message)
        return
      case 'vault-resolve':
        this.handleVaultResolve(message)
        return
      case 'vault-inspect':
        this.handleVaultInspect(message)
        return
      case 'vault-request-open':
        this.handleVaultRequestOpen(message)
        return
      case 'vault-request-close':
        this.handleVaultRequestClose(message)
        return
      case 'provider-key-ack':
        this.resolveRequest(message.requestId, message)
        return
      case 'settings-encrypt':
        this.handleCryptoRequest(message.requestId, 'encrypt', message.text)
        return
      case 'settings-decrypt':
        this.handleCryptoRequest(message.requestId, 'decrypt', message.payload)
        return
      case 'runtime-closed':
        this.resolveRequest(message.requestId, message)
        return
    }
  }

  private handleReady(message: RuntimeReadyMessage): void {
    this.clearReadyTimer()

    if (message.protocolVersion !== RUNTIME_PROTOCOL_VERSION) {
      this.updateHealth({
        status: 'error',
        pid: message.pid,
        detail: `协议版本不匹配：runtime=${message.protocolVersion} main=${RUNTIME_PROTOCOL_VERSION}`
      })
      console.error('[raya:main] runtime protocol mismatch', message)
      return
    }

    this.updateHealth({
      status: 'connecting',
      pid: message.pid,
      detail: 'runtime-ready 已收到，正在执行 ping/pong 健康检查',
      runtimeStartedAt: new Date(message.startedAt).toISOString()
    })
    console.log(
      `[raya:main] runtime-ready pid=${message.pid} version=${message.runtimeVersion} storage=${message.storageDriver}/${message.storageStatus} message=${message.storageMessage}`
    )

    void this.performPing()
    // 主动取一次团队快照，避免错过 runtime 启动阶段发出的初始推送。
    void this.getOrganizationSnapshot().catch((error: unknown) => {
      console.error('[raya:main] initial org snapshot failed', error)
    })
    // 预热后的 Main bot 状态也主动拉取一次。
    void this.getChatState('main').catch(() => undefined)
  }

  private handlePong(message: PongResponse): void {
    const pending = this.pendingPing
    if (!pending || message.requestId !== pending.requestId) {
      console.warn('[raya:main] ignoring unexpected pong', message.requestId)
      return
    }

    clearTimeout(pending.timer)
    this.pendingPing = null

    const latencyMs = Math.max(0, Date.now() - pending.sentAt)
    const lastCheckedAt = new Date().toISOString()
    const health = this.updateHealth({
      status: 'ready',
      pid: message.pid,
      latencyMs,
      lastCheckedAt,
      checkCount: this.health.checkCount + 1,
      detail: `ping/pong 正常 · 往返 ${latencyMs} ms · 运行时 PID ${message.pid}`,
      runtimeStartedAt:
        this.health.runtimeStartedAt ?? new Date(message.receivedAt - message.uptimeMs).toISOString()
    })

    console.log(
      '[raya:main] runtime health OK',
      JSON.stringify({
        method: 'utilityProcess ping/pong',
        status: health.status,
        pid: health.pid,
        latencyMs: health.latencyMs,
        checkCount: health.checkCount,
        runtimeVersion: message.runtimeVersion,
        protocolVersion: message.protocolVersion,
        uptimeMs: message.uptimeMs,
        checkedAt: lastCheckedAt
      })
    )
    pending.resolve(health)
  }

  private handleChatState(message: ChatStateMessage): void {
    this.applyChatState(message.state)
  }

  private handleChatPart(message: ChatPartMessage): void {
    this.patchCachedMessage(message.conversationId, message.messageId, (item) =>
      applyMessagePart(item, message.part)
    )

    this.notifyChat({
      type: 'part',
      conversationId: message.conversationId,
      messageId: message.messageId,
      part: cloneChatMessagePart(message.part)
    })
  }

  private handleChatDelta(message: ChatDeltaMessage): void {
    this.patchCachedMessage(message.conversationId, message.messageId, (item) =>
      applyMessageChunk(item, message.partId, 'text', message.delta)
    )

    this.notifyChat({
      type: 'delta',
      conversationId: message.conversationId,
      messageId: message.messageId,
      partId: message.partId,
      delta: message.delta
    })
  }

  private handleChatReasoning(message: ChatReasoningMessage): void {
    this.patchCachedMessage(message.conversationId, message.messageId, (item) =>
      applyMessageChunk(item, message.partId, 'reasoning', message.delta)
    )

    this.notifyChat({
      type: 'reasoning',
      conversationId: message.conversationId,
      messageId: message.messageId,
      partId: message.partId,
      delta: message.delta
    })
  }

  private handleChatTool(message: ChatToolMessage): void {
    this.patchCachedMessage(message.conversationId, message.messageId, (item) =>
      applyMessageTool(item, message.partId, message.tool)
    )

    this.notifyChat({
      type: 'tool',
      conversationId: message.conversationId,
      messageId: message.messageId,
      partId: message.partId,
      tool: { ...message.tool } as ChatToolCall
    })
  }

  /** 主进程缓存的会话状态也要跟着增量走，否则切回来会是旧的。 */
  private patchCachedMessage(
    conversationId: string,
    messageId: string,
    patch: (message: ChatSessionState['messages'][number]) => ChatSessionState['messages'][number]
  ): void {
    const state = this.chatStates.get(conversationId)
    if (!state) return
    const index = state.messages.findIndex((item) => item.id === messageId)
    if (index === -1) return
    const messages = state.messages.slice()
    messages[index] = patch(messages[index])
    this.chatStates.set(conversationId, {
      ...state,
      messages,
      updatedAt: new Date().toISOString()
    })
  }

  private handleOrgSnapshot(message: OrgSnapshotMessage): void {
    this.applySnapshot(message.snapshot)
  }

  private applyChatState(state: ChatSessionState): void {
    const snapshot = cloneChatState(state)
    this.chatStates.set(snapshot.conversationId, snapshot)
    this.notifyChat({ type: 'state', state: cloneChatState(snapshot) })
  }

  private applySnapshot(snapshot: OrganizationSnapshot): void {
    this.orgSnapshot = cloneSnapshot(snapshot)
    this.notifyOrg(cloneSnapshot(snapshot))
  }

  private notifyChat(event: ChatEvent): void {
    for (const listener of this.chatListeners) {
      try {
        listener(event)
      } catch (error) {
        console.error('[raya:main] chat listener failed', error)
      }
    }
  }

  private notifyOrg(snapshot: OrganizationSnapshot): void {
    for (const listener of this.orgListeners) {
      try {
        listener(snapshot)
      } catch (error) {
        console.error('[raya:main] org listener failed', error)
      }
    }
  }

  private requireCachedChat(conversationId: string): ChatSessionState {
    const state = this.chatStates.get(conversationId)
    if (!state) throw new Error('会话状态尚未同步，请稍后重试。')
    return cloneChatState(state)
  }

  private async requestOrganization(
    message: MainToRuntimeMessage & { requestId: string },
    action: string,
    timeoutMs = ORG_REQUEST_TIMEOUT_MS
  ): Promise<OrganizationSnapshot> {
    const ack = await this.request<OrgAckMessage>(message, action, timeoutMs)
    if (ack.snapshot) this.applySnapshot(ack.snapshot)
    if (!ack.ok || !ack.snapshot) {
      throw new Error(ack.error ?? `${action}失败。`)
    }
    return cloneSnapshot(ack.snapshot)
  }

  private request<T>(
    message: MainToRuntimeMessage & { requestId: string },
    action: string,
    timeoutMs: number
  ): Promise<T> {
    const child = this.child
    if (!child) return Promise.reject(new Error('后台运行时尚未就绪，请稍后重试。'))

    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingRequests.delete(message.requestId)
        reject(new Error(`后台运行时在 ${timeoutMs} ms 内没有响应（${action}）。`))
      }, timeoutMs)

      this.pendingRequests.set(message.requestId, {
        resolve: (value) => resolve(value as T),
        reject,
        timer
      })

      try {
        child.postMessage(message)
      } catch (error) {
        clearTimeout(timer)
        this.pendingRequests.delete(message.requestId)
        reject(new Error(`无法向后台运行时发送请求：${String(error)}`))
      }
    })
  }

  private resolveRequest(requestId: string, value: unknown): void {
    const pending = this.pendingRequests.get(requestId)
    if (!pending) {
      // runtime 对超时请求的迟到应答无需刷屏；这类应答不会改变任何状态。
      return
    }
    clearTimeout(pending.timer)
    this.pendingRequests.delete(requestId)
    pending.resolve(value)
  }

  private closeRuntime(): Promise<void> {
    const child = this.child
    if (!child) return Promise.resolve()

    const requestId = randomUUID()
    return new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        this.pendingRequests.delete(requestId)
        resolve()
      }, CLOSE_TIMEOUT_MS)

      this.pendingRequests.set(requestId, {
        resolve: () => resolve(),
        reject: () => resolve(),
        timer
      })

      try {
        child.postMessage({ type: 'runtime-close', requestId } satisfies MainToRuntimeMessage)
      } catch (error) {
        console.error('[raya:main] post runtime-close failed', error)
        clearTimeout(timer)
        this.pendingRequests.delete(requestId)
        resolve()
      }
    })
  }

  private rejectRequests(error: Error): void {
    for (const [requestId, pending] of this.pendingRequests) {
      clearTimeout(pending.timer)
      this.pendingRequests.delete(requestId)
      pending.reject(error)
    }
  }

  private performPing(): Promise<RuntimeHealth> {
    const child = this.child
    if (!child) {
      return Promise.resolve(
        this.updateHealth({
          status: 'stopped',
          detail: '后台运行时未启动，无法执行健康检查'
        })
      )
    }

    // 同一时间只允许一个 ping，避免健康检查互相覆盖。
    if (this.pendingPing) {
      return Promise.resolve(this.getHealth())
    }

    const requestId = randomUUID()
    const sentAt = Date.now()

    return new Promise<RuntimeHealth>((resolve) => {
      const timer = setTimeout(() => {
        if (!this.pendingPing || this.pendingPing.requestId !== requestId) return
        this.pendingPing = null
        console.error(`[raya:main] pong timeout after ${PING_TIMEOUT_MS}ms`)
        resolve(
          this.updateHealth({
            status: 'error',
            latencyMs: null,
            detail: `健康检查超时（${PING_TIMEOUT_MS} ms 内未收到 pong）`
          })
        )
      }, PING_TIMEOUT_MS)

      this.pendingPing = { requestId, sentAt, timer, resolve }

      const ping: MainToRuntimeMessage = { type: 'ping', requestId, sentAt }
      console.log(`[raya:main] -> ping requestId=${requestId}`)
      child.postMessage(ping)
    })
  }

  private updateHealth(patch: Partial<RuntimeHealth>): RuntimeHealth {
    this.health = { ...this.health, ...patch }
    const snapshot = this.getHealth()
    for (const listener of this.listeners) {
      try {
        listener(snapshot)
      } catch (error) {
        console.error('[raya:main] health listener failed', error)
      }
    }
    return snapshot
  }

  private clearReadyTimer(): void {
    if (this.readyTimer) {
      clearTimeout(this.readyTimer)
      this.readyTimer = null
    }
  }

  private clearTimers(): void {
    this.clearReadyTimer()
    if (this.pendingPing) {
      clearTimeout(this.pendingPing.timer)
    }
    this.clearVaultRequests()
  }
}

function cloneChatState(state: ChatSessionState): ChatSessionState {
  return {
    ...state,
    messages: state.messages.map((message) => cloneChatMessage(message))
  }
}

function cloneSnapshot(snapshot: OrganizationSnapshot): OrganizationSnapshot {
  return {
    ...snapshot,
    mainBot: { ...snapshot.mainBot },
    organizations: snapshot.organizations.map((organization) => ({
      ...organization,
      bots: organization.bots.map((bot) => ({ ...bot }))
    })),
    unassignedBots: snapshot.unassignedBots.map((bot) => ({ ...bot })),
    tasks: snapshot.tasks.map((task) => ({ ...task })),
    taskEvents: snapshot.taskEvents.map((event) => ({ ...event })),
    archives: snapshot.archives.map((archive) => ({ ...archive })),
    storage: { ...snapshot.storage }
  }
}

