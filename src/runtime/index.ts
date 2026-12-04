/**
 * Raya 后台运行时入口。
 *
 * 本文件编译为 out/main/runtime.js，由主进程通过 Electron utilityProcess 拉起。
 * 职责：
 * 1. runtime-ready 握手与 ping/pong 健康检查；
 * 2. 在该进程内创建 / 驱动 Main bot 与各团队 Chief 的 PI 会话；
 * 3. 打开 SQLite，维护团队 / bot 结构；
 * 4. 承载 Main bot 的团队管理工具与用户确认流程；
 * 5. 把会话状态、团队快照和流式增量通过 parentPort 推给主进程。
 *
 * 会话实现通过 ConversationManager + SessionBackend 封装；以后换成
 * `pi --mode rpc` 只需要替换 backend，不影响 IPC 协议。
 */
import { mkdir } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import type { MessagePortMain } from 'electron'
import type { ChatEvent, ChatSessionState } from '../shared/chat'
import type { ChatDebugSnapshot } from '../shared/debug'
import type { OrganizationSnapshot } from '../shared/organization'
import { DRIVER, type OrganizationRepository } from '../persistence'
import {
  RUNTIME_PROTOCOL_VERSION,
  type ChatAckMessage,
  type ChatPreviewsAckMessage,
  type ChatStateMessage,
  type MainToRuntimeMessage,
  type OrgAckMessage,
  type OrgSnapshotMessage,
  type PongResponse,
  type RuntimeClosedMessage,
  type RuntimeReadyMessage,
  type SettingsAckMessage,
  type TaskAckMessage,
  type AppsAckMessage
} from '../shared/runtime-protocol'
import { SdkSessionBackend } from './chat/sdk-backend'
import { openPrimaryStorage } from './storage/primary'
import { ConversationManager } from './chat/manager'
import {
  ProposalService,
  UI_PROPOSAL_CONVERSATION_ID,
  type AppliedProposal,
  type ProposalPayload
} from './organization/proposals'
import { startAcceptFixtures } from './accept-fixtures'
import { createTaskStoreService, type TaskStoreService } from './tasks/store'
import { ModelSettingsService } from './settings/model-settings'
import { readGeneralSettings, writeDebugMode } from './settings/general-settings'
import { CustomAppService } from './apps/custom'
import { deleteCustomApp, listAppAdminViews } from './apps/service'
import {
  recordActiveConversation,
  resolveActiveConversation
} from './navigation/active-conversation'

const runtimeVersion = '0.4.0-dispatch'
const startedAt = Date.now()

type UtilityProcessScope = NodeJS.Process & { parentPort?: MessagePortMain }
const runtimePort = (process as UtilityProcessScope).parentPort

if (!runtimePort) {
  console.error('[raya:runtime] 未找到 process.parentPort，必须以 Electron utilityProcess 启动。')
  process.exit(1)
}

const workspaceRoot = resolve(process.env.RAYA_WORKSPACE_DIR ?? process.cwd())
const databasePath = resolve(
  process.env.RAYA_DB_PATH ?? join(workspaceRoot, 'raya.db')
)
const appsRoot = resolve(process.env.RAYA_APPS_DIR ?? join(workspaceRoot, 'apps'))
const builtinAppsRoot = resolve(
  process.env.RAYA_BUILTIN_APPS_DIR ?? join(process.cwd(), 'apps', 'builtin')
)
const appBinDir = resolve(process.env.RAYA_APP_BIN_DIR ?? join(workspaceRoot, 'bin'))

let repo: OrganizationRepository | null = null
let proposals: ProposalService | null = null
let manager: ConversationManager | null = null
let taskStore: TaskStoreService | null = null
let modelSettings: ModelSettingsService | null = null
let customApps: CustomAppService | null = null
let storageStatus: RuntimeReadyMessage['storageStatus'] = 'error'
let storageMessage = 'SQLite 尚未初始化。'
/** 存储打不开时的可读说明；有值时所有需要数据库的请求都直接把它报给界面。 */
let storageFailure: string | null = null
let warmupStarted = false

/**
 * 界面提案：propose-ui 的 requestId → proposalId。
 * 主进程的应答超时后拿不到 proposalId，用它把那条隐形待确认提案回滚掉。只留最近几十条。
 */
const uiProposalByRequest = new Map<string, string>()
const UI_PROPOSAL_REQUEST_MEMORY = 32

function rememberUiProposal(requestId: string, proposalId: string): void {
  uiProposalByRequest.set(requestId, proposalId)
  while (uiProposalByRequest.size > UI_PROPOSAL_REQUEST_MEMORY) {
    const oldest = uiProposalByRequest.keys().next().value
    if (oldest === undefined) break
    uiProposalByRequest.delete(oldest)
  }
}

function post(message: unknown): void {
  try {
    runtimePort?.postMessage(message)
  } catch (error) {
    console.error('[raya:runtime] postMessage failed', error)
  }
}

function visibleTaskEvents(): import('../shared/organization').TaskEventView[] {
  if (!taskStore || !repo) return []
  return taskStore.listTaskEvents().filter((event) => {
    const task = taskStore?.getTask(event.taskId)
    if (!task) return false
    // 用户直接派发的任务事件可见；Chief 派发的任务折进 Chief 窗口。bot 与 bot
    // 之间的任务事件只留在内部，不通过 snapshot 暴露给界面。
    if (task.dispatcherKind === 'user') return true
    const organization = repo?.getOrganization(task.organizationId)
    const chief = organization?.bots.find((bot) => bot.isChief)
    return Boolean(chief && task.dispatcherBotId === chief.id)
  })
}

function buildSnapshot(): OrganizationSnapshot {
  const activeRepo = requireRepo()
  const base = activeRepo.getSnapshotBase()
  return {
    ...base,
    pendingProposals: (proposals?.getPendingViews() ?? []).filter(
      (view) => view.conversationId !== UI_PROPOSAL_CONVERSATION_ID
    ),
    recentProposals: (proposals?.getRecentViews() ?? []).filter(
      (view) => view.conversationId !== UI_PROPOSAL_CONVERSATION_ID
    ),
    tasks: taskStore?.listTaskViews() ?? [],
    taskEvents: visibleTaskEvents(),
    archives: taskStore?.listArchiveViews() ?? [],
    activeConversationId: resolveActiveConversation(activeRepo),
    storage: {
      driver: 'node:sqlite',
      status: storageStatus,
      databasePath: activeRepo.databasePath,
      message: storageMessage
    },
    updatedAt: new Date().toISOString()
  }
}

function emitSnapshot(): void {
  if (!repo || !proposals) return
  try {
    const message: OrgSnapshotMessage = { type: 'org-snapshot', snapshot: buildSnapshot() }
    post(message)
  } catch (error) {
    console.error('[raya:runtime] build org snapshot failed', error)
  }
}

function postChatEvent(event: ChatEvent): void {
  // 由 bot 开启的任务会话只属于派发者与执行者，不向界面广播，也不让主进程缓存。
  const conversationId =
    event.type === 'state' ? event.state.conversationId : event.conversationId
  if (conversationId.startsWith('task:')) {
    const task = taskStore?.getTaskByConversation(conversationId)
    if (task && task.dispatcherKind !== 'user') return
  }

  if (event.type === 'state') {
    const message: ChatStateMessage = { type: 'chat-state', state: event.state }
    post(message)
    return
  }
  if (event.type === 'reasoning') {
    post({
      type: 'chat-reasoning',
      conversationId: event.conversationId,
      messageId: event.messageId,
      delta: event.delta
    })
    return
  }
  if (event.type === 'tool') {
    post({
      type: 'chat-tool',
      conversationId: event.conversationId,
      messageId: event.messageId,
      tool: event.tool
    })
    return
  }
  post({
    type: 'chat-delta',
    conversationId: event.conversationId,
    messageId: event.messageId,
    delta: event.delta
  })
}

function requireRepo(): OrganizationRepository {
  if (storageFailure) throw new Error(storageFailure)
  if (!repo) throw new Error('SQLite 尚未初始化。')
  return repo
}

function requireManager(): ConversationManager {
  if (!manager) throw new Error('会话管理器尚未初始化。')
  return manager
}

function postChatAck(
  requestId: string,
  ok: boolean,
  state?: ChatSessionState,
  error?: string,
  debugSnapshot?: ChatDebugSnapshot | null
): void {
  const message: ChatAckMessage = {
    type: 'chat-ack',
    requestId,
    ok,
    state,
    error,
    ...(debugSnapshot !== undefined ? { debugSnapshot } : {})
  }
  post(message)
}

function postChatPreviewsAck(
  requestId: string,
  ok: boolean,
  previews?: import('../shared/chat').ChatSessionPreview[],
  error?: string
): void {
  const message: ChatPreviewsAckMessage = {
    type: 'chat-previews-ack',
    requestId,
    ok,
    previews,
    error
  }
  post(message)
}

function postOrgAck(
  requestId: string,
  ok: boolean,
  error?: string,
  snapshot?: OrganizationSnapshot,
  proposal?: import('../shared/organization').ProposalView
): void {
  const message: OrgAckMessage = { type: 'org-ack', requestId, ok, error, snapshot, proposal }
  post(message)
}

function postTaskAck(
  requestId: string,
  ok: boolean,
  payload: Omit<TaskAckMessage, 'type' | 'requestId' | 'ok'> = {}
): void {
  const message: TaskAckMessage = { type: 'task-ack', requestId, ok, ...payload }
  post(message)
}

function postSettingsAck(
  requestId: string,
  ok: boolean,
  payload: Omit<SettingsAckMessage, 'type' | 'requestId' | 'ok'> = {}
): void {
  const message: SettingsAckMessage = { type: 'settings-ack', requestId, ok, ...payload }
  post(message)
}

function postAppsAck(
  requestId: string,
  ok: boolean,
  payload: Omit<AppsAckMessage, 'type' | 'requestId' | 'ok'> = {}
): void {
  const message: AppsAckMessage = { type: 'apps-ack', requestId, ok, ...payload }
  post(message)
}

async function bootstrap(): Promise<void> {
  // 只有显式内存模式才允许用内存库；否则打不开就如实报错，不假扮成功。
  const opened = await openPrimaryStorage(databasePath, { memory: explicitMemoryMode() })
  repo = opened.repo
  storageStatus = opened.status
  storageMessage = opened.message
  if (!repo) {
    storageFailure = opened.message
    console.error(`[raya:runtime] ${opened.message}`)
  } else {
    await initServices(repo)
  }

  console.log(
    `[raya:runtime] boot pid=${process.pid} version=${runtimeVersion} storage=${storageStatus} db=${databasePath} workspace=${workspaceRoot}`
  )

  // 握手与消息循环不依赖数据库：存储坏了也要能回答请求，界面才能显示错误。
  runtimePort!.on('message', (event) => {
    void handleMessage(event.data as MainToRuntimeMessage)
  })
  runtimePort!.start()

  const ready: RuntimeReadyMessage = {
    type: 'runtime-ready',
    protocolVersion: RUNTIME_PROTOCOL_VERSION,
    runtimeVersion,
    pid: process.pid,
    startedAt,
    storageDriver: repo?.driver ?? DRIVER,
    storageStatus,
    storageMessage
  }
  runtimePort!.postMessage(ready)
  emitSnapshot()

  console.log(
    `[raya:runtime] ready protocol=${RUNTIME_PROTOCOL_VERSION} main_bot=idle storage=${storageStatus}`
  )
}

/** `:memory:` 或测试开关；其余情况一律要求真实数据库可用。 */
function explicitMemoryMode(): boolean {
  return (
    process.env.RAYA_DB_PATH?.trim() === ':memory:' || process.env.RAYA_DB_MEMORY === '1'
  )
}

async function initServices(activeRepo: OrganizationRepository): Promise<void> {
  await mkdir(workspaceRoot, { recursive: true }).catch((error: unknown) => {
    console.error(`[raya:runtime] 创建工作目录失败 path=${workspaceRoot}`, error)
  })

  // 界面纸面确认框的提案只在本次会话内有效；重启后不恢复幽灵弹窗。
  activeRepo.clearProposals(UI_PROPOSAL_CONVERSATION_ID)
  customApps = new CustomAppService({ userRoot: appsRoot, builtinRoot: builtinAppsRoot, binRoot: appBinDir })
  await customApps.ensureRoots().catch((error: unknown) => {
    console.error(`[raya:runtime] 创建应用目录失败 path=${appsRoot}`, error)
  })
  await customApps.sync(activeRepo).catch((error: unknown) => {
    console.error('[raya:runtime] 扫描应用目录失败', error)
  })
  activeRepo.syncBuiltinAppGrants()
  modelSettings = await ModelSettingsService.create(activeRepo, databasePath)
  proposals = new ProposalService(
    activeRepo,
    () => emitSnapshot(),
    (payload: ProposalPayload, applied: AppliedProposal) =>
      manager?.handleProposalApplied(payload, applied),
    modelSettings
  )
  taskStore = createTaskStoreService({
    repo: activeRepo,
    workspaceRoot,
    onChanged: () => emitSnapshot()
  })
  manager = new ConversationManager({
    repo: activeRepo,
    proposals,
    tasks: taskStore,
    backend: new SdkSessionBackend(),
    workspaceRoot,
    appBinDir,
    emitChat: postChatEvent,
    modelSettings,
    customApps
  })
  startAcceptFixtures(proposals)
}

/** 第一次 ping/pong 之后预热 Main bot 会话，避免 SDK 首次加载影响启动健康检查。 */
function warmupMainBot(): void {
  if (warmupStarted || !manager) return
  warmupStarted = true
  setTimeout(() => {
    void manager?.warmupMainBot()
  }, 60)
}

async function handleMessage(message: MainToRuntimeMessage): Promise<void> {
  if (!message || typeof message !== 'object') return

  switch (message.type) {
    case 'ping': {
      const response: PongResponse = {
        type: 'pong',
        requestId: message.requestId,
        sentAt: message.sentAt,
        receivedAt: Date.now(),
        protocolVersion: RUNTIME_PROTOCOL_VERSION,
        runtimeVersion,
        pid: process.pid,
        uptimeMs: Date.now() - startedAt
      }
      post(response)
      warmupMainBot()
      return
    }

    case 'chat-get-state': {
      try {
        // 注意：读状态不等于用户打开了会话。这里**不写**活动会话，
        // 否则侧栏为每条会话拉预览时会把「上次会话」覆盖成最后返回的那条。
        const state = await requireManager().getState(message.conversationId)
        postChatAck(message.requestId, true, state)
      } catch (error) {
        postChatAck(message.requestId, false, undefined, errorText(error))
      }
      return
    }

    case 'chat-get-previews': {
      try {
        // 批量预览：只读最后一条消息，不建会话、不广播快照、不写活动会话。
        postChatPreviewsAck(message.requestId, true, requireManager().getPreviews(message.conversationIds))
      } catch (error) {
        postChatPreviewsAck(message.requestId, false, undefined, errorText(error))
      }
      return
    }

    case 'chat-set-active': {
      try {
        // 显式导航（界面真正打开了这条会话）：只有这里记录「上次活动会话」。
        if (recordActiveConversation(requireRepo(), message.conversationId)) {
          emitSnapshot()
        }
        postChatAck(message.requestId, true)
      } catch (error) {
        postChatAck(message.requestId, false, undefined, errorText(error))
      }
      return
    }

    case 'chat-send': {
      try {
        const state = await requireManager().send(message.conversationId, message.text)
        if (recordActiveConversation(requireRepo(), message.conversationId)) {
          emitSnapshot()
        }
        postChatAck(message.requestId, true, state)
      } catch (error) {
        console.error('[raya:runtime] chat send rejected', error)
        postChatAck(
          message.requestId,
          false,
          await safeChatState(message.conversationId),
          errorText(error)
        )
      }
      return
    }

    case 'chat-cancel': {
      try {
        const state = await requireManager().cancel(message.conversationId)
        postChatAck(message.requestId, true, state)
      } catch (error) {
        console.error('[raya:runtime] chat cancel failed', error)
        postChatAck(
          message.requestId,
          false,
          await safeChatState(message.conversationId),
          `取消失败：${errorText(error)}`
        )
      }
      return
    }

    case 'chat-new': {
      try {
        const state = await requireManager().newConversation(message.conversationId)
        postChatAck(message.requestId, true, state)
      } catch (error) {
        console.error('[raya:runtime] chat new failed', error)
        postChatAck(
          message.requestId,
          false,
          await safeChatState(message.conversationId),
          `新建会话失败：${errorText(error)}`
        )
      }
      return
    }

    case 'chat-get-debug-snapshot': {
      try {
        const snapshot = requireManager().getDebugSnapshot(message.conversationId)
        postChatAck(message.requestId, true, undefined, undefined, snapshot)
      } catch (error) {
        console.error('[raya:chat] read debug snapshot failed', error)
        postChatAck(message.requestId, false, undefined, errorText(error))
      }
      return
    }

    case 'org-get-snapshot': {
      try {
        postOrgAck(message.requestId, true, undefined, buildSnapshot())
      } catch (error) {
        console.error('[raya:runtime] org snapshot failed', error)
        postOrgAck(message.requestId, false, errorText(error))
      }
      return
    }

    case 'org-set-current': {
      try {
        requireRepo().setCurrentOrganization(message.organizationId)
        const snapshot = buildSnapshot()
        emitSnapshot()
        postOrgAck(message.requestId, true, undefined, snapshot)
      } catch (error) {
        console.error('[raya:runtime] set current organization failed', error)
        postOrgAck(message.requestId, false, errorText(error))
      }
      return
    }

    case 'org-confirm-proposal': {
      try {
        if (!proposals) throw new Error('变更服务尚未初始化。')
        const view = await proposals.confirm(message.proposalId)
        const snapshot = buildSnapshot()
        emitSnapshot()
        if (view.status === 'failed') {
          postOrgAck(message.requestId, false, view.resultText ?? '变更执行失败。', snapshot)
        } else {
          postOrgAck(message.requestId, true, undefined, snapshot)
        }
      } catch (error) {
        console.error('[raya:runtime] confirm proposal failed', error)
        postOrgAck(message.requestId, false, errorText(error))
      }
      return
    }

    case 'org-reject-proposal': {
      try {
        if (!proposals) throw new Error('变更服务尚未初始化。')
        await proposals.reject(message.proposalId)
        const snapshot = buildSnapshot()
        emitSnapshot()
        postOrgAck(message.requestId, true, undefined, snapshot)
      } catch (error) {
        console.error('[raya:runtime] reject proposal failed', error)
        postOrgAck(message.requestId, false, errorText(error))
      }
      return
    }

    case 'org-propose-ui': {
      try {
        if (!proposals) throw new Error('变更服务尚未初始化。')
        const view = proposals.proposeFromUi(message.payload)
        rememberUiProposal(message.requestId, view.id)
        postOrgAck(message.requestId, true, undefined, undefined, view)
      } catch (error) {
        console.error('[raya:runtime] propose ui failed', error)
        postOrgAck(message.requestId, false, errorText(error))
      }
      return
    }

    case 'org-discard-ui-proposal': {
      try {
        if (!proposals) throw new Error('变更服务尚未初始化。')
        // 应答没送到主进程 = 界面上永远不会出现这张卡：先把这次界面提案收口，
        // 否则它会一直占着界面确认槽位，之后从界面发起的变更只能重启才能继续。
        const proposalId =
          message.proposalId ??
          (message.proposalRequestId ? uiProposalByRequest.get(message.proposalRequestId) : undefined)
        if (proposalId) {
          proposals.cancelUiPending(
            proposalId,
            '界面没有收到确认结果，这次变更已取消（数据没有变化），可以重新发起。'
          )
          if (message.proposalRequestId) uiProposalByRequest.delete(message.proposalRequestId)
        }
        postOrgAck(message.requestId, true, undefined, buildSnapshot())
      } catch (error) {
        console.error('[raya:runtime] discard ui proposal failed', error)
        postOrgAck(message.requestId, false, errorText(error))
      }
      return
    }

    case 'task-start': {
      try {
        const result = await requireManager().startUserTask(message.input)
        recordActiveConversation(requireRepo(), result.task.conversationId)
        const snapshot = buildSnapshot()
        emitSnapshot()
        postTaskAck(message.requestId, true, {
          snapshot,
          task: result.task
        })
      } catch (error) {
        console.error('[raya:tasks] user task start failed', error)
        postTaskAck(message.requestId, false, { error: errorText(error) })
      }
      return
    }

    case 'task-archive': {
      try {
        const result = await requireManager().archiveTaskByUser(message.taskId)
        const snapshot = buildSnapshot()
        emitSnapshot()
        const view = taskStore?.listArchiveViews().find((item) => item.id === result.archive.id)
        postTaskAck(message.requestId, true, { snapshot, archive: view })
      } catch (error) {
        console.error('[raya:tasks] user archive failed', error)
        postTaskAck(message.requestId, false, { error: errorText(error) })
      }
      return
    }

    case 'task-delete': {
      try {
        await requireManager().deleteUserTask(message.taskId)
        const snapshot = buildSnapshot()
        emitSnapshot()
        postTaskAck(message.requestId, true, { snapshot })
      } catch (error) {
        console.error('[raya:tasks] user delete failed', error)
        postTaskAck(message.requestId, false, { error: errorText(error) })
      }
      return
    }

    case 'task-get-archive': {
      try {
        const detail = await requireManager().readArchive(message.archiveId)
        postTaskAck(message.requestId, true, { detail })
      } catch (error) {
        console.error('[raya:tasks] read archive failed', error)
        postTaskAck(message.requestId, false, { error: errorText(error) })
      }
      return
    }

    case 'task-list-workspace': {
      try {
        const workspaceList = await requireManager().listChiefWorkspace(
          message.input.organizationId,
          message.input.taskId,
          message.input.path
        )
        postTaskAck(message.requestId, true, { workspaceList })
      } catch (error) {
        console.error('[raya:tasks] list workspace failed', error)
        postTaskAck(message.requestId, false, { error: errorText(error) })
      }
      return
    }

    case 'task-read-workspace-file': {
      try {
        const workspaceFile = await requireManager().readChiefWorkspace(
          message.input.organizationId,
          message.input.taskId,
          message.input.path,
          { offset: message.input.offset, limit: message.input.limit }
        )
        postTaskAck(message.requestId, true, { workspaceFile })
      } catch (error) {
        console.error('[raya:tasks] read workspace file failed', error)
        postTaskAck(message.requestId, false, { error: errorText(error) })
      }
      return
    }

    case 'task-get-conversation': {
      try {
        const conversation = await requireManager().getChiefTaskConversation(
          message.organizationId,
          message.taskId
        )
        postTaskAck(message.requestId, true, { taskConversation: conversation })
      } catch (error) {
        console.error('[raya:tasks] read chief task conversation failed', error)
        postTaskAck(message.requestId, false, { error: errorText(error) })
      }
      return
    }

    case 'settings-get-catalog': {
      try {
        if (!modelSettings) throw new Error('模型设置服务尚未初始化。')
        postSettingsAck(message.requestId, true, { catalog: modelSettings.getCatalog() })
      } catch (error) {
        console.error('[raya:settings] get catalog failed', error)
        postSettingsAck(message.requestId, false, { error: errorText(error) })
      }
      return
    }

    case 'settings-get-general': {
      try {
        const activeRepo = requireRepo()
        postSettingsAck(message.requestId, true, {
          general: readGeneralSettings(activeRepo)
        })
      } catch (error) {
        console.error('[raya:settings] get general settings failed', error)
        postSettingsAck(message.requestId, false, { error: errorText(error) })
      }
      return
    }

    case 'settings-set-debug-mode': {
      try {
        if (typeof message.debugMode !== 'boolean') throw new Error('调试模式开关无效。')
        const activeRepo = requireRepo()
        const general = writeDebugMode(activeRepo, message.debugMode)
        postSettingsAck(message.requestId, true, { general })
      } catch (error) {
        console.error('[raya:settings] set debug mode failed', error)
        postSettingsAck(message.requestId, false, { error: errorText(error) })
      }
      return
    }

    case 'settings-get-model': {
      try {
        if (!modelSettings) throw new Error('模型设置服务尚未初始化。')
        postSettingsAck(message.requestId, true, { settings: modelSettings.getView() })
      } catch (error) {
        console.error('[raya:settings] get model settings failed', error)
        postSettingsAck(message.requestId, false, { error: errorText(error) })
      }
      return
    }

    case 'settings-apply-operation': {
      try {
        if (!modelSettings) throw new Error('模型设置服务尚未初始化。')
        await modelSettings.applyOperation(message.operation)
        // 与确认卡片路径共用同一套「已打开会话切换模型」逻辑。
        await manager?.refreshModelsForSettingsChange().catch((error: unknown) => {
          console.error('[raya:settings] refresh live models failed', error)
        })
        postSettingsAck(message.requestId, true, { settings: modelSettings.getView() })
      } catch (error) {
        console.error('[raya:settings] apply operation failed', error)
        postSettingsAck(message.requestId, false, { error: errorText(error) })
      }
      return
    }

    case 'settings-check-block': {
      try {
        if (!modelSettings) throw new Error('模型设置服务尚未初始化。')
        const blocked =
          message.kind === 'uncheck'
            ? modelSettings.checkUncheck(message.providerId, message.modelId ?? '')
            : modelSettings.checkRemove(message.providerId)
        postSettingsAck(message.requestId, true, { blocked })
      } catch (error) {
        console.error('[raya:settings] check block failed', error)
        postSettingsAck(message.requestId, false, { error: errorText(error) })
      }
      return
    }

    case 'apps-list': {
      try {
        if (!repo) throw new Error('数据库尚未初始化。')
        // 目录即事实：先扫描一次，新建 / 删除的应用立刻反映到设置页。
        await customApps?.sync(repo)
        postAppsAck(message.requestId, true, { apps: listAppAdminViews(repo) })
      } catch (error) {
        console.error('[raya:apps] list apps failed', error)
        postAppsAck(message.requestId, false, { error: errorText(error) })
      }
      return
    }

    case 'apps-delete': {
      try {
        const activeRepo = requireRepo()
        // 删除会清空开通关系，先记下曾开通它的 bot，删除后按新工具快照重建它们的会话。
        const affectedBotIds = activeRepo
          .listAppRegistrations(message.appId)
          .map((registration) => registration.botId)
        const deleted = await deleteCustomApp(activeRepo, customApps, message.appId)
        await manager?.rebuildSessionsForBots(
          affectedBotIds,
          '应用已删除，会话已按新工具重建。'
        )
        emitSnapshot()
        postAppsAck(message.requestId, true, {
          apps: listAppAdminViews(activeRepo),
          deleted
        })
      } catch (error) {
        console.error('[raya:apps] delete app failed', error)
        postAppsAck(message.requestId, false, { error: errorText(error) })
      }
      return
    }

    case 'runtime-close': {
      // 待确认卡片已写入 SQLite；退出时不得取消或自动应用，重启后仍待用户确认。
      // 关闭会话会 abort 正在等确认的工具调用，先标记退出，避免把卡片写成「已取消」。
      proposals?.beginShutdown()
      await manager?.closeAll().catch((error: unknown) => {
        console.error('[raya:runtime] close all conversations failed', error)
      })
      await repo?.close().catch((error: unknown) => {
        console.error('[raya:runtime] close sqlite failed', error)
      })
      const closed: RuntimeClosedMessage = {
        type: 'runtime-closed',
        requestId: message.requestId
      }
      post(closed)
      console.log('[raya:runtime] runtime close acknowledged')
      return
    }
  }
}

async function safeChatState(
  conversationId: string
): Promise<ChatSessionState | undefined> {
  try {
    return await requireManager().getState(conversationId)
  } catch {
    return undefined
  }
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function shutdown(reason: string): void {
  console.log(`[raya:runtime] shutdown reason=${reason}`)
  // 与 runtime-close 同一语义：待确认卡不在退出路径上被静默取消。
  proposals?.beginShutdown()
  const forceExit = setTimeout(() => process.exit(0), 1_500)
  forceExit.unref()
  void (manager?.closeAll() ?? Promise.resolve())
    .catch((error: unknown) => {
      console.error('[raya:runtime] close conversations during shutdown failed', error)
    })
    .then(() => repo?.close())
    .catch((error: unknown) => {
      console.error('[raya:runtime] close sqlite during shutdown failed', error)
    })
    .finally(() => {
      runtimePort?.close()
      process.exit(0)
    })
}

process.on('SIGTERM', () => shutdown('SIGTERM'))
process.on('SIGINT', () => shutdown('SIGINT'))

void bootstrap().catch((error: unknown) => {
  console.error('[raya:runtime] bootstrap failed', error)
  process.exit(1)
})
