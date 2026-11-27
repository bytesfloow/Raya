/**
 * Raya 后台运行时入口。
 *
 * 本文件编译为 out/main/runtime.js，由主进程通过 Electron utilityProcess 拉起。
 * 职责：
 * 1. runtime-ready 握手与 ping/pong 健康检查；
 * 2. 在该进程内创建 / 驱动 Main bot 与各组织 Chief 的 PI 会话；
 * 3. 打开 SQLite，维护组织 / bot / 派发关系；
 * 4. 承载 Main bot 的组织管理工具与用户确认流程；
 * 5. 把会话状态、组织快照和流式增量通过 parentPort 推给主进程。
 *
 * 会话实现通过 ConversationManager + SessionBackend 封装；以后换成
 * `pi --mode rpc` 只需要替换 backend，不影响 IPC 协议。
 */
import { mkdir } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import type { MessagePortMain } from 'electron'
import type { ChatEvent, ChatSessionState } from '../shared/chat'
import type { OrganizationSnapshot } from '../shared/organization'
import { createOrganizationRepository, type OrganizationRepository } from '../persistence'
import {
  RUNTIME_PROTOCOL_VERSION,
  type ChatAckMessage,
  type ChatStateMessage,
  type MainToRuntimeMessage,
  type OrgAckMessage,
  type OrgSnapshotMessage,
  type PongResponse,
  type RuntimeClosedMessage,
  type RuntimeReadyMessage
} from '../shared/runtime-protocol'
import { SdkSessionBackend } from './chat/sdk-backend'
import { ConversationManager } from './chat/manager'
import { ProposalService, type ProposalPayload } from './organization/proposals'

const runtimeVersion = '0.3.0-main-bot'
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

let repo: OrganizationRepository | null = null
let proposals: ProposalService | null = null
let manager: ConversationManager | null = null
let storageStatus: RuntimeReadyMessage['storageStatus'] = 'error'
let storageMessage = 'SQLite 尚未初始化。'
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
    pendingProposals: proposals?.getPendingViews() ?? [],
    recentProposals: proposals?.getRecentViews() ?? [],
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
  if (event.type === 'state') {
    const message: ChatStateMessage = { type: 'chat-state', state: event.state }
    post(message)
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
  error?: string
): void {
  const message: ChatAckMessage = { type: 'chat-ack', requestId, ok, state, error }
  post(message)
}

function postOrgAck(requestId: string, ok: boolean, error?: string, snapshot?: OrganizationSnapshot): void {
  const message: OrgAckMessage = { type: 'org-ack', requestId, ok, error, snapshot }
  post(message)
}

async function bootstrap(): Promise<void> {
  const primary = createOrganizationRepository(databasePath)
  try {
    await primary.open()
    repo = primary
    storageStatus = 'ready'
    storageMessage = primary.health().message
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    console.error(`[raya:runtime] SQLite 打开失败，使用内存库兜底：${detail}`)
    const fallback = createOrganizationRepository(':memory:')
    await fallback.open()
    repo = fallback
    storageStatus = 'error'
    storageMessage = `SQLite 文件打开失败，本轮使用内存兜底，重启后数据会丢失。原因：${detail}`
  }

  await mkdir(workspaceRoot, { recursive: true }).catch((error: unknown) => {
    console.error(`[raya:runtime] 创建工作目录失败 path=${workspaceRoot}`, error)
  })

  proposals = new ProposalService(
    repo,
    () => emitSnapshot(),
    (payload: ProposalPayload, affectedOrganizationIds: string[]) => {
      manager?.handleProposalApplied(payload, affectedOrganizationIds)
    }
  )
  manager = new ConversationManager({
    repo,
    proposals,
    backend: new SdkSessionBackend(),
    workspaceRoot,
    emitChat: postChatEvent
  })

  console.log(
    `[raya:runtime] boot pid=${process.pid} version=${runtimeVersion} storage=${storageStatus} db=${repo.databasePath} workspace=${workspaceRoot}`
  )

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
    storageDriver: repo.driver,
    storageStatus,
    storageMessage
  }
  runtimePort!.postMessage(ready)
  emitSnapshot()

  console.log(
    `[raya:runtime] ready protocol=${RUNTIME_PROTOCOL_VERSION} main_bot=idle storage=${storageStatus}`
  )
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
        const state = await requireManager().getState(message.conversationId)
        postChatAck(message.requestId, true, state)
      } catch (error) {
        postChatAck(message.requestId, false, undefined, errorText(error))
      }
      return
    }

    case 'chat-send': {
      try {
        const state = await requireManager().send(message.conversationId, message.text)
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

    case 'runtime-close': {
      proposals?.cancelAll('应用正在退出，变更未生效。')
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
  proposals?.cancelAll('应用正在退出，变更未生效。')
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
