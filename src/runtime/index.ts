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
import { mkdir } from 'node:fs/promises'
import { homedir } from 'node:os'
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
  type SessionAckMessage,
  type SkillsAckMessage,
  type ToolsAckMessage,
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
import { createSessionStoreService, type SessionStoreService } from './sessions/store'
import { ModelSettingsService } from './settings/model-settings'
import {
  readGeneralSettings,
  writeDebugMode,
  writeWorkingDirectory
} from './settings/general-settings'
import { VaultRequestBroker } from './vault/request-broker'
import { ProviderKeyRequestBroker } from './provider-keys/request-broker'
import { ToolAuthorizationService } from './tools/authorization'
import {
  recordActiveConversation,
  resolveActiveConversation
} from './navigation/active-conversation'

const runtimeVersion = '0.4.0-sessions'
const startedAt = Date.now()

type UtilityProcessScope = NodeJS.Process & { parentPort?: MessagePortMain }
const runtimePort = (process as UtilityProcessScope).parentPort

if (!runtimePort) {
  console.error('[raya:runtime] 未找到 process.parentPort，必须以 Electron utilityProcess 启动。')
  process.exit(1)
}

// 先挂消息监听再初始化服务：主进程可能在 runtime-ready 之前就发来设置 / 预览请求。
// 初始化完成前先排队，避免消息在 parentPort 还没有监听器时被丢掉。
const pendingRuntimeMessages: MainToRuntimeMessage[] = []
let runtimeMessageReady = false
runtimePort.on('message', (event) => {
  const message = event.data as MainToRuntimeMessage
  if (!runtimeMessageReady) {
    pendingRuntimeMessages.push(message)
    return
  }
  void handleMessage(message)
})

/**
 * 应用数据目录：数据库、会话文件与归档都放这里。
 * Windows 下默认 %APPDATA%\Raya，可用 RAYA_DATA_DIR 覆盖。
 */
function defaultDataDir(): string {
  const appData = process.env.APPDATA?.trim()
  return appData ? join(appData, 'Raya') : join(homedir(), '.raya')
}

const dataDir = resolve(process.env.RAYA_DATA_DIR ?? defaultDataDir())
const databasePath = resolve(process.env.RAYA_DB_PATH ?? join(dataDir, 'raya.db'))
const skillsRoot = resolve(process.env.RAYA_SKILLS_DIR ?? join(dataDir, 'skills'))
const builtinSkillsRoot = resolve(
  process.env.RAYA_BUILTIN_SKILLS_DIR ?? join(process.cwd(), 'skills', 'builtin')
)

let repo: OrganizationRepository | null = null
let actions: SystemActionService | null = null
let manager: ConversationManager | null = null
let sessionStore: SessionStoreService | null = null
/** 全局工作目录：来自通用设置，文件工具与 shell 都以它为基准。 */
let workingDirectory = join(homedir(), 'Raya')
let modelSettings: ModelSettingsService | null = null
let skillService: SkillService | null = null
let vaultBroker: VaultRequestBroker | null = null
let providerKeyBroker: ProviderKeyRequestBroker | null = null
let toolAuthorization: ToolAuthorizationService | null = null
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

function buildSnapshot(): OrganizationSnapshot {
  const activeRepo = requireRepo()
  const base = activeRepo.getSnapshotBase()
  return {
    ...base,
    sessions: sessionStore?.listSessionViews() ?? [],
    sessionEvents: sessionStore?.listSessionEvents() ?? [],
    archives: sessionStore?.listArchiveViews() ?? [],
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
  // 成员会话只通过 session-get-conversation 只读读取，不向界面广播、也不让主进程缓存。
  const conversationId =
    event.type === 'state' ? event.state.conversationId : event.conversationId
  if (conversationId.startsWith('session:')) return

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

function postSessionAck(
  requestId: string,
  ok: boolean,
  payload: Omit<SessionAckMessage, 'type' | 'requestId' | 'ok'> = {}
): void {
  const message: SessionAckMessage = { type: 'session-ack', requestId, ok, ...payload }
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

function postSkillsAck(
  requestId: string,
  ok: boolean,
  payload: Omit<SkillsAckMessage, 'type' | 'requestId' | 'ok'> = {}
): void {
  const message: SkillsAckMessage = { type: 'skills-ack', requestId, ok, ...payload }
  post(message)
}

function postToolsAck(
  requestId: string,
  ok: boolean,
  payload: Omit<ToolsAckMessage, 'type' | 'requestId' | 'ok'> = {}
): void {
  const message: ToolsAckMessage = { type: 'tools-ack', requestId, ok, ...payload }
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
    `[raya:runtime] boot pid=${process.pid} version=${runtimeVersion} storage=${storageStatus} db=${databasePath} data=${dataDir}`
  )

  // 握手与消息循环不依赖数据库：存储坏了也要能回答请求，界面才能显示错误。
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

  // 初始化期间排队的请求现在可以按到达顺序处理了。
  runtimeMessageReady = true
  for (const message of pendingRuntimeMessages.splice(0)) {
    void handleMessage(message)
  }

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
  // 全局工作目录来自通用设置；先把它建好，文件工具与 shell 才能直接用。
  workingDirectory = readGeneralSettings(activeRepo).workingDirectory
  await mkdir(workingDirectory, { recursive: true }).catch((error: unknown) => {
    console.error(`[raya:runtime] 创建工作目录失败 path=${workingDirectory}`, error)
  })
  await mkdir(dataDir, { recursive: true }).catch((error: unknown) => {
    console.error(`[raya:runtime] 创建数据目录失败 path=${dataDir}`, error)
  })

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
  toolAuthorization = new ToolAuthorizationService(activeRepo)
  const prunedToolGrants = toolAuthorization.initialize()
  if (prunedToolGrants > 0) {
    console.log(`[raya:tools] pruned ${prunedToolGrants} stale tool grant rows`)
  }
  actions = new SystemActionService(
    activeRepo,
    () => emitSnapshot(),
    (action: SystemAction, applied: AppliedAction) =>
      manager?.handleActionApplied(action, applied),
    modelSettings,
    // 删除团队时要真正清掉磁盘上的归档目录与会话文件；成员工具 / 技能也走同一条路径。
    {
      dataDir,
      toolAuthorization,
      skills: skillService ?? undefined
    }
  )
  sessionStore = createSessionStoreService({
    repo: activeRepo,
    dataDir,
    onChanged: () => emitSnapshot()
  })

  // 保险库 / 供应商密钥卡片 broker 直接给原生工具使用，不再经过 CLI RPC。
  const broker = new VaultRequestBroker(activeRepo)
  vaultBroker = broker
  const keyBroker = new ProviderKeyRequestBroker()
  providerKeyBroker = keyBroker

  manager = new ConversationManager({
    repo: activeRepo,
    actions,
    sessions: sessionStore,
    backend: new SdkSessionBackend(),
    dataDir,
    workingDirectory,
    vaultRequests: broker,
    providerKeys: keyBroker,
    emitChat: postChatEvent,
    modelSettings,
    skills: skillService ?? undefined,
    toolAuthorization
  })
  broker.attachHost(manager)
  keyBroker.attachHost(manager)
  startAcceptFixtures(actions)

  // 上一轮没结算的成员会话不会自己恢复：启动时补中断提示，并把结论折进幕僚长窗口。
  // 只写可见通知、不触发生成，避免刚启动时幕僚长自行派活。
  setTimeout(() => {
    void manager?.reconcileAbortedSessions().catch((error: unknown) => {
      console.error('[raya:sessions] reconcile aborted sessions failed', error)
    })
  }, 300)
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

    case 'session-get-archive': {
      try {
        const detail = await requireManager().readArchive(message.archiveId)
        postSessionAck(message.requestId, true, { detail })
      } catch (error) {
        console.error('[raya:sessions] read archive failed', error)
        postSessionAck(message.requestId, false, { error: errorText(error) })
      }
      return
    }

    case 'session-get-conversation': {
      try {
        const sessionConversation = await requireManager().getSessionConversation(
          message.organizationId,
          message.sessionId
        )
        postSessionAck(message.requestId, true, { sessionConversation })
      } catch (error) {
        console.error('[raya:sessions] read session conversation failed', error)
        postSessionAck(message.requestId, false, { error: errorText(error) })
      }
      return
    }

    case 'session-close': {
      try {
        await requireManager().closeSessionByUser(message.organizationId, message.sessionId)
        const sessionConversation = await requireManager().getSessionConversation(
          message.organizationId,
          message.sessionId
        )
        postSessionAck(message.requestId, true, { sessionConversation })
      } catch (error) {
        console.error('[raya:sessions] close session failed', error)
        postSessionAck(message.requestId, false, { error: errorText(error) })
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

    case 'settings-set-working-directory': {
      try {
        const target = (message.path ?? '').trim()
        if (!target) throw new Error('工作目录不能为空。')
        const resolvedPath = resolve(target)
        // 目录要先建好：文件工具与 shell 立刻就会以它为基准。
        await mkdir(resolvedPath, { recursive: true })
        const general = writeWorkingDirectory(requireRepo(), resolvedPath)
        await requireManager().setWorkingDirectory(general.workingDirectory)
        postSettingsAck(message.requestId, true, { general })
      } catch (error) {
        console.error('[raya:settings] set working directory failed', error)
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

    case 'tools-get-authorization': {
      try {
        if (!toolAuthorization) throw new Error('工具授权服务尚未初始化。')
        postToolsAck(message.requestId, true, { authorization: toolAuthorization.getView() })
      } catch (error) {
        console.error('[raya:tools] get authorization failed', error)
        postToolsAck(message.requestId, false, { error: errorText(error) })
      }
      return
    }

    case 'tools-set-grant': {
      try {
        if (!toolAuthorization) throw new Error('工具授权服务尚未初始化。')
        const authorization = toolAuthorization.setGrant(
          message.botId,
          message.toolId,
          message.granted
        )
        // 工具集是会话创建时的快照；改完授权后丢弃受影响会话，下一条消息按新授权重建。
        await manager?.rebuildSessionsForBots([message.botId], '工具授权已变更。')
        postToolsAck(message.requestId, true, { authorization })
      } catch (error) {
        console.error('[raya:tools] set grant failed', error)
        postToolsAck(message.requestId, false, { error: errorText(error) })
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
  void Promise.resolve()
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
