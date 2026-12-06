/**
 * Raya 后台运行时入口。
 *
 * 本文件编译为 out/main/runtime.js，由主进程通过 Electron utilityProcess 拉起。
 * 职责：
 * 1. runtime-ready 握手与 ping/pong 健康检查；
 * 2. 在该进程内创建 / 驱动 Main bot 与各团队 Chief 的 PI 会话；
 * 3. 打开 SQLite，维护团队 / bot 结构；
 * 4. 执行系统命令与界面发起的系统变更；
 * 5. 把会话状态、团队快照和流式增量通过 parentPort 推给主进程。
 *
 * 会话实现通过 ConversationManager + SessionBackend 封装；以后换成
 * `pi --mode rpc` 只需要替换 backend，不影响 IPC 协议。
 */
import { randomBytes, randomUUID } from 'node:crypto'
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
  type SkillsAckMessage,
  type TaskAckMessage,
  type AppsAckMessage,
  type ProviderKeyAckMessage
} from '../shared/runtime-protocol'
import { SdkSessionBackend } from './chat/sdk-backend'
import { openPrimaryStorage } from './storage/primary'
import { ConversationManager } from './chat/manager'
import { SkillService } from './skills/service'
import {
  SystemActionService,
  type AppliedAction,
  type SystemAction
} from './organization/actions'
import { startAcceptFixtures } from './accept-fixtures'
import { createTaskStoreService, type TaskStoreService } from './tasks/store'
import { ModelSettingsService } from './settings/model-settings'
import { readGeneralSettings, writeDebugMode } from './settings/general-settings'
import { CustomAppService } from './apps/custom'
import { deleteCustomApp, listAppAdminViews, setAppGrants } from './apps/service'
import { createRpcServer, type RpcServer } from './rpc/server'
import { VaultRequestBroker } from './vault/request-broker'
import { ProviderKeyRequestBroker } from './provider-keys/request-broker'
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
const skillsRoot = resolve(process.env.RAYA_SKILLS_DIR ?? join(workspaceRoot, 'skills'))
const builtinSkillsRoot = resolve(
  process.env.RAYA_BUILTIN_SKILLS_DIR ?? join(process.cwd(), 'skills', 'builtin')
)

let repo: OrganizationRepository | null = null
let actions: SystemActionService | null = null
let manager: ConversationManager | null = null
let taskStore: TaskStoreService | null = null
let modelSettings: ModelSettingsService | null = null
let customApps: CustomAppService | null = null
let skillService: SkillService | null = null
let rpcServer: RpcServer | null = null
let vaultBroker: VaultRequestBroker | null = null
let providerKeyBroker: ProviderKeyRequestBroker | null = null
let storageStatus: RuntimeReadyMessage['storageStatus'] = 'error'
let storageMessage = 'SQLite 尚未初始化。'
/** 存储打不开时的可读说明；有值时所有需要数据库的请求都直接把它报给界面。 */
let storageFailure: string | null = null
let warmupStarted = false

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
    // 用户不再有直达任务；只把 Chief 派发的任务事件折进 Chief 窗口，
    // bot 与 bot 之间的任务事件只留在内部，不通过 snapshot 暴露给界面。
    if (task.dispatcherKind === 'user') return false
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
  if (!repo || !actions) return
  try {
    const message: OrgSnapshotMessage = { type: 'org-snapshot', snapshot: buildSnapshot() }
    post(message)
  } catch (error) {
    console.error('[raya:runtime] build org snapshot failed', error)
  }
}

function postChatEvent(event: ChatEvent): void {
  // 执行者的任务会话只通过 task-get-conversation 只读读取，不向界面广播、也不让主进程缓存。
  const conversationId =
    event.type === 'state' ? event.state.conversationId : event.conversationId
  if (conversationId.startsWith('task:')) return

  if (event.type === 'state') {
    const message: ChatStateMessage = { type: 'chat-state', state: event.state }
    post(message)
    return
  }
  if (event.type === 'part') {
    post({
      type: 'chat-part',
      conversationId: event.conversationId,
      messageId: event.messageId,
      part: event.part
    })
    return
  }
  if (event.type === 'reasoning') {
    post({
      type: 'chat-reasoning',
      conversationId: event.conversationId,
      messageId: event.messageId,
      partId: event.partId,
      delta: event.delta
    })
    return
  }
  if (event.type === 'tool') {
    post({
      type: 'chat-tool',
      conversationId: event.conversationId,
      messageId: event.messageId,
      partId: event.partId,
      tool: event.tool
    })
    return
  }
  post({
    type: 'chat-delta',
    conversationId: event.conversationId,
    messageId: event.messageId,
    partId: event.partId,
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
  snapshot?: OrganizationSnapshot
): void {
  const message: OrgAckMessage = { type: 'org-ack', requestId, ok, error, snapshot }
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

function postSkillsAck(
  requestId: string,
  ok: boolean,
  payload: Omit<SkillsAckMessage, 'type' | 'requestId' | 'ok'> = {}
): void {
  const message: SkillsAckMessage = { type: 'skills-ack', requestId, ok, ...payload }
  post(message)
}

function postProviderKeyAck(requestId: string, ok: boolean, error?: string): void {
  const message: ProviderKeyAckMessage = {
    type: 'provider-key-ack',
    requestId,
    ok,
    ...(error ? { error } : {})
  }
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

  customApps = new CustomAppService({ userRoot: appsRoot, builtinRoot: builtinAppsRoot, binRoot: appBinDir })
  await customApps.ensureRoots().catch((error: unknown) => {
    console.error(`[raya:runtime] 创建工具包目录失败 path=${appsRoot}`, error)
  })
  await customApps.sync(activeRepo).catch((error: unknown) => {
    console.error('[raya:runtime] 扫描工具包目录失败', error)
  })
  activeRepo.syncBuiltinAppGrants()
  const settings = await ModelSettingsService.create(activeRepo, databasePath)
  modelSettings = settings
  skillService = new SkillService({
    repo: activeRepo,
    userRoot: skillsRoot,
    builtinRoot: builtinSkillsRoot
  })
  await skillService.initialize().catch((error: unknown) => {
    // 技能目录出问题不应阻塞 Raya 启动；设置页会显示具体错误。
    console.error('[raya:skills] initialize failed', error)
  })
  actions = new SystemActionService(
    activeRepo,
    () => emitSnapshot(),
    (action: SystemAction, applied: AppliedAction) =>
      manager?.handleActionApplied(action, applied),
    modelSettings,
    // 删除团队时要真正清掉磁盘上的工作区目录。
    { workspaceRoot }
  )
  taskStore = createTaskStoreService({
    repo: activeRepo,
    workspaceRoot,
    onChanged: () => emitSnapshot()
  })
  // 用户只能与团队 Chief 对话：清掉旧版本遗留的用户–成员直达会话。
  taskStore.purgeUserDirectTasks()

  // 系统命令的本地 RPC：CLI 通过命名管道把请求送进运行时。
  let rpcPipe: string | undefined
  const rpcPipeName = `\\\\.\\pipe\\raya-runtime-${randomUUID()}`
  const rpcAuthSecret = randomBytes(32).toString('hex')
  const broker = new VaultRequestBroker(activeRepo, rpcAuthSecret)
  vaultBroker = broker
  const keyBroker = new ProviderKeyRequestBroker(rpcAuthSecret)
  providerKeyBroker = keyBroker
  const server = createRpcServer({
    pipeName: rpcPipeName,
    context: {
      modelSettings: settings,
      rpcAuthSecret,
      vault: broker,
      providerKeys: keyBroker
    }
  })
  try {
    await server.start()
    rpcServer = server
    rpcPipe = rpcPipeName
  } catch (error) {
    console.error('[raya:rpc] start failed', error)
    await server.stop().catch(() => undefined)
  }

  manager = new ConversationManager({
    repo: activeRepo,
    actions,
    tasks: taskStore,
    backend: new SdkSessionBackend(),
    workspaceRoot,
    appBinDir,
    rpcPipe,
    rpcAuthSecret,
    vaultRequests: broker,
    providerKeys: keyBroker,
    emitChat: postChatEvent,
    modelSettings,
    customApps,
    skills: skillService ?? undefined
  })
  broker.attachHost(manager)
  keyBroker.attachHost(manager)
  startAcceptFixtures(actions)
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

    case 'org-apply': {
      try {
        if (!actions) throw new Error('系统变更服务尚未初始化。')
        await actions.execute(message.action)
        const snapshot = buildSnapshot()
        emitSnapshot()
        postOrgAck(message.requestId, true, undefined, snapshot)
      } catch (error) {
        console.error('[raya:runtime] apply system action failed', error)
        postOrgAck(message.requestId, false, errorText(error))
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
        // 设置页与系统命令共用同一套「已打开会话切换模型」逻辑。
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
        // 目录即事实：先扫描一次，新建 / 删除的工具包立刻反映到设置页。
        await customApps?.sync(repo)
        // 新出现的内置工具包也要立即补上系统管家的授权，避免列表与提示词短窗口不一致。
        repo.syncBuiltinAppGrants()
        postAppsAck(message.requestId, true, { apps: listAppAdminViews(repo) })
      } catch (error) {
        console.error('[raya:toolkits] list toolkits failed', error)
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
          '工具包已删除，会话已按新工具重建。'
        )
        emitSnapshot()
        postAppsAck(message.requestId, true, {
          apps: listAppAdminViews(activeRepo),
          deleted
        })
      } catch (error) {
        console.error('[raya:toolkits] delete toolkit failed', error)
        postAppsAck(message.requestId, false, { error: errorText(error) })
      }
      return
    }

    case 'apps-set-grants': {
      try {
        const activeRepo = requireRepo()
        const grants = setAppGrants(activeRepo, message.appId, message.botIds)
        if (grants.affectedBotIds.length > 0) {
          await manager?.rebuildSessionsForBots(
            grants.affectedBotIds,
            '工具包授权对象已变更，会话已按新的工具包目录重建。'
          )
        }
        console.log(
          `[raya:toolkits] grants updated app=${message.appId} affected=${grants.affectedBotIds.join(',') || 'none'}`
        )
        postAppsAck(message.requestId, true, {
          apps: grants.apps,
          affectedBotIds: grants.affectedBotIds
        })
      } catch (error) {
        console.error('[raya:toolkits] set grants failed', error)
        postAppsAck(message.requestId, false, { error: errorText(error) })
      }
      return
    }

    case 'skills-list': {
      try {
        if (!skillService) throw new Error('技能服务尚未初始化。')
        const list = await skillService.list()
        postSkillsAck(message.requestId, true, {
          skills: list.skills,
          builtinRootAvailable: list.builtinRootAvailable
        })
      } catch (error) {
        console.error('[raya:skills] list failed', error)
        postSkillsAck(message.requestId, false, { error: errorText(error) })
      }
      return
    }

    case 'skills-detail': {
      try {
        if (!skillService) throw new Error('技能服务尚未初始化。')
        const detail = await skillService.detail(message.skillId)
        postSkillsAck(message.requestId, true, { detail })
      } catch (error) {
        console.error('[raya:skills] detail failed', error)
        postSkillsAck(message.requestId, false, { error: errorText(error) })
      }
      return
    }

    case 'skills-inspect-upload': {
      try {
        if (!skillService) throw new Error('技能服务尚未初始化。')
        const preview = await skillService.inspectUpload(message.sourceDir)
        postSkillsAck(message.requestId, true, { preview })
      } catch (error) {
        console.error('[raya:skills] inspect upload failed', error)
        postSkillsAck(message.requestId, false, { error: errorText(error) })
      }
      return
    }

    case 'skills-upload': {
      try {
        if (!skillService) throw new Error('技能服务尚未初始化。')
        const upload = await skillService.upload(message.sourceDir, message.overwrite)
        await manager?.rebuildSessionsForBots(
          upload.affectedBotIds,
          '技能已更新，会话已按新的技能目录重建。'
        )
        postSkillsAck(message.requestId, true, { upload })
      } catch (error) {
        console.error('[raya:skills] upload failed', error)
        postSkillsAck(message.requestId, false, { error: errorText(error) })
      }
      return
    }

    case 'skills-refresh': {
      try {
        if (!skillService) throw new Error('技能服务尚未初始化。')
        const refresh = await skillService.refresh()
        await manager?.rebuildSessionsForBots(
          refresh.affectedBotIds,
          '技能已刷新，会话已按新的技能目录重建。'
        )
        postSkillsAck(message.requestId, true, { refresh })
      } catch (error) {
        console.error('[raya:skills] refresh failed', error)
        postSkillsAck(message.requestId, false, { error: errorText(error) })
      }
      return
    }

    case 'skills-set-visibility': {
      try {
        if (!skillService) throw new Error('技能服务尚未初始化。')
        const grants = await skillService.setVisibility(message.skillId, message.botIds)
        await manager?.rebuildSessionsForBots(
          grants.affectedBotIds,
          '技能可见范围已变更，会话已按新的技能目录重建。'
        )
        postSkillsAck(message.requestId, true, { visibility: grants })
      } catch (error) {
        console.error('[raya:skills] set grants failed', error)
        postSkillsAck(message.requestId, false, { error: errorText(error) })
      }
      return
    }

    case 'skills-delete': {
      try {
        if (!skillService) throw new Error('技能服务尚未初始化。')
        const grants = await skillService.delete(message.skillId)
        await manager?.rebuildSessionsForBots(
          grants.affectedBotIds,
          '技能已删除，会话已按新的技能目录重建。'
        )
        postSkillsAck(message.requestId, true, { visibility: grants })
      } catch (error) {
        console.error('[raya:skills] delete failed', error)
        postSkillsAck(message.requestId, false, { error: errorText(error) })
      }
      return
    }

    case 'provider-key-submit': {
      if (!providerKeyBroker) {
        postProviderKeyAck(message.requestId, false, '供应商密钥服务尚未初始化。')
        return
      }
      try {
        const result = await providerKeyBroker.submit({
          requestId: message.cardRequestId,
          conversationId: message.conversationId,
          value: message.value
        })
        postProviderKeyAck(message.requestId, result.ok, result.error)
      } catch (error) {
        console.error('[raya:provider-keys] submit failed', error)
        postProviderKeyAck(message.requestId, false, errorText(error))
      }
      return
    }

    case 'provider-key-cancel': {
      if (!providerKeyBroker) {
        postProviderKeyAck(message.requestId, false, '供应商密钥服务尚未初始化。')
        return
      }
      const result = providerKeyBroker.cancel({
        requestId: message.cardRequestId,
        conversationId: message.conversationId
      })
      postProviderKeyAck(message.requestId, result.ok, result.error)
      return
    }

    case 'vault-request-result': {
      vaultBroker?.handleResult(message)
      return
    }

    case 'runtime-close': {
      vaultBroker?.dispose()
      providerKeyBroker?.dispose()
      await rpcServer?.stop().catch((error: unknown) => {
        console.error('[raya:rpc] stop failed', error)
      })
      rpcServer = null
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
  const forceExit = setTimeout(() => process.exit(0), 1_500)
  forceExit.unref()
  vaultBroker?.dispose()
  providerKeyBroker?.dispose()
  void (rpcServer?.stop() ?? Promise.resolve())
    .catch((error: unknown) => {
      console.error('[raya:rpc] stop during shutdown failed', error)
    })
    .then(() => manager?.closeAll() ?? Promise.resolve())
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
