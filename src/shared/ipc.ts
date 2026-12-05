/**
 * 主进程 <-> 界面层 的 IPC 协议。
 * 只放可序列化的 DTO 和频道常量，避免把 Electron / Node 类型泄漏进 renderer。
 */
import type { ChatEvent, ChatSessionPreview, ChatSessionState, TaskConversationView } from './chat'
import type { ChatDebugSnapshot } from './debug'
import type { GeneralSettingsView } from './general-settings'
import type {
  ArchiveDetail,
  OrganizationSnapshot,
  SystemAction
} from './organization'
import type {
  ListWorkspaceInput,
  ReadWorkspaceFileInput,
  WorkspaceFileResult,
  WorkspaceListResult
} from './workspace'
import type {
  ModelBlockInfo,
  ModelCatalogView,
  ModelSettingsOperation,
  ModelSettingsView
} from './model-settings'
import type { AppAdminView } from './apps'
import type { VaultCreateInput, VaultUpdateInput, VaultView } from './vault'

export const IPC_CHANNELS = {
  runtimeGetHealth: 'runtime:get-health',
  runtimeCheckHealth: 'runtime:check-health',
  runtimeHealthChanged: 'runtime:health-changed',
  appGetInfo: 'app:get-info',
  chatGetState: 'chat:get-state',
  /** 侧栏预览批量读取：一次 IPC 返回 N 条会话的一行摘要，不写活动会话、不建会话。 */
  chatGetPreviews: 'chat:get-previews',
  /** 显式导航（打开某条会话）：唯一会写「上次活动会话」的入口。 */
  chatSetActive: 'chat:set-active',
  chatSend: 'chat:send',
  chatCancel: 'chat:cancel',
  chatNew: 'chat:new',
  chatGetDebugSnapshot: 'chat:get-debug-snapshot',
  chatEvent: 'chat:event',
  orgGetSnapshot: 'org:get-snapshot',
  orgSetCurrent: 'org:set-current',
  orgApply: 'org:apply',
  orgSnapshot: 'org:snapshot',
  taskGetArchive: 'task:get-archive',
  taskListWorkspace: 'task:list-workspace',
  taskReadWorkspaceFile: 'task:read-workspace-file',
  taskGetConversation: 'task:get-conversation',
  settingsGetGeneral: 'settings:get-general',
  settingsSetDebugMode: 'settings:set-debug-mode',
  settingsGetCatalog: 'settings:get-catalog',
  settingsGetModel: 'settings:get-model',
  settingsApplyOperation: 'settings:apply-operation',
  settingsCheckBlock: 'settings:check-block',
  appsList: 'apps:list',
  appsDelete: 'apps:delete',
  vaultList: 'vault:list',
  vaultCreate: 'vault:create',
  vaultUpdate: 'vault:update',
  vaultDelete: 'vault:delete',
  vaultSetEnabled: 'vault:set-enabled',
  vaultReset: 'vault:reset',
  appOpenExternal: 'app:open-external'
} as const

export type RuntimeHealthStatus = 'starting' | 'connecting' | 'ready' | 'error' | 'stopped'

export interface RuntimeHealth {
  /** 当前健康状态。 */
  status: RuntimeHealthStatus
  /** utilityProcess 的 PID；尚未创建时为空。 */
  pid: number | null
  /** 最近一次 ping/pong 的往返延迟。 */
  latencyMs: number | null
  /** 最近一次收到 pong 的时间（ISO 8601）。 */
  lastCheckedAt: string | null
  /** 启动以来成功完成的健康检查次数。 */
  checkCount: number
  /** 面向界面展示的简短说明。 */
  detail: string
  /** 运行时进程启动时间（ISO 8601），未就绪时为空。 */
  runtimeStartedAt: string | null
}

export interface AppInfo {
  name: string
  version: string
  electronVersion: string
  /** process.platform；用 string 避免 renderer 类型依赖 Node。 */
  platform: string
}

/** preload 通过 contextBridge 暴露给 renderer 的唯一入口。 */
export interface RayaApi {
  runtime: {
    getHealth: () => Promise<RuntimeHealth>
    checkHealth: () => Promise<RuntimeHealth>
    onHealthChanged: (listener: (health: RuntimeHealth) => void) => () => void
  }
  chat: {
    getState: (conversationId: string) => Promise<ChatSessionState>
    /** 侧栏预览：批量读一行摘要，不参与导航队列。 */
    getPreviews: (conversationIds: string[]) => Promise<ChatSessionPreview[]>
    /** 用户打开某条会话时调用；后台预览与启动预热一律不调。 */
    setActive: (conversationId: string) => Promise<void>
    send: (conversationId: string, text: string) => Promise<ChatSessionState>
    cancel: (conversationId: string) => Promise<ChatSessionState>
    newConversation: (conversationId: string) => Promise<ChatSessionState>
    /** 读取最后一轮实际生效的系统提示词与工具定义；没有快照时返回 null。 */
    getDebugSnapshot: (conversationId: string) => Promise<ChatDebugSnapshot | null>
    onEvent: (listener: (event: ChatEvent) => void) => () => void
  }
  org: {
    getSnapshot: () => Promise<OrganizationSnapshot>
    setCurrentOrganization: (organizationId: string) => Promise<OrganizationSnapshot>
    /** 界面直接执行系统变更；校验与生效逻辑和 Main bot 的系统命令共用。 */
    apply: (action: SystemAction) => Promise<OrganizationSnapshot>
    onSnapshot: (listener: (snapshot: OrganizationSnapshot) => void) => () => void
  }
  tasks: {
    /** 读取归档 Markdown 正文。 */
    getArchive: (archiveId: string) => Promise<ArchiveDetail>
    /** Chief 窗口只读列出可见任务工作区目录。 */
    listWorkspace: (input: ListWorkspaceInput) => Promise<WorkspaceListResult>
    /** Chief 窗口只读读取可见任务工作区文件。 */
    readWorkspaceFile: (input: ReadWorkspaceFileInput) => Promise<WorkspaceFileResult>
    /** 只读读取可见任务的完整会话，供 Chief 系统消息弹窗使用。 */
    getConversation: (
      organizationId: string,
      taskId: string
    ) => Promise<TaskConversationView>
  }
  settings: {
    /** 通用设置（目前只有调试模式），不依赖模型目录。 */
    getGeneral: () => Promise<GeneralSettingsView>
    /** 打开 / 关闭调试模式；立即持久化。 */
    setDebugMode: (enabled: boolean) => Promise<GeneralSettingsView>
    /** 本机 PI 支持的提供商 / 模型目录，只读。 */
    getCatalog: () => Promise<ModelCatalogView>
    /** 当前模型设置、已绑定供应商与候选，绝不含密钥。 */
    getModel: () => Promise<ModelSettingsView>
    /** UI 侧即时生效：绑定、预选、默认 / 覆盖、密钥保存、移除共用这一条路径。 */
    applyOperation: (operation: ModelSettingsOperation) => Promise<ModelSettingsView>
    /** 拦截说明；被默认或覆盖引用时返回只有文字的 info。 */
    checkBlock: (
      kind: 'uncheck' | 'remove',
      providerId: string,
      modelId?: string
    ) => Promise<ModelBlockInfo | null>
  }
  apps: {
    /** 设置页预留：内置应用 + 已绑定自定义应用；本轮不做界面。 */
    list: () => Promise<AppAdminView[]>
    /** 删除自定义应用；内置应用在服务层拒绝。 */
    delete: (appId: string) => Promise<AppAdminView[]>
  }
  vault: {
    /** 列出全部条目（设置页视图）；绝不返回密钥值。 */
    list: () => Promise<VaultView>
    create: (input: VaultCreateInput) => Promise<VaultView>
    update: (input: VaultUpdateInput) => Promise<VaultView>
    remove: (id: string) => Promise<VaultView>
    setEnabled: (id: string, enabled: boolean) => Promise<VaultView>
    /** 保险库文件损坏时的恢复入口：清空所有条目与密钥。 */
    reset: () => Promise<VaultView>
  }
  app: {
    getInfo: () => Promise<AppInfo>
    /** 仅允许 http/https，由系统浏览器打开。 */
    openExternal: (url: string) => Promise<void>
  }
}
