import { randomUUID } from 'node:crypto'
import { utilityProcess, type UtilityProcess } from 'electron'
import type { RuntimeHealth } from '../shared/ipc'
import type { ChatEvent, ChatSessionState } from '../shared/chat'
import type { OrganizationSnapshot } from '../shared/organization'
import {
  RUNTIME_PROTOCOL_VERSION,
  type ChatAckMessage,
  type ChatDeltaMessage,
  type ChatStateMessage,
  type MainToRuntimeMessage,
  type OrgAckMessage,
  type OrgSnapshotMessage,
  type PongResponse,
  type RuntimeReadyMessage,
  type RuntimeToMainMessage
} from '../shared/runtime-protocol'

const READY_TIMEOUT_MS = 8_000
const PING_TIMEOUT_MS = 4_000
const CHAT_REQUEST_TIMEOUT_MS = 30_000
const CHAT_NEW_TIMEOUT_MS = 60_000
const ORG_REQUEST_TIMEOUT_MS = 8_000
const CLOSE_TIMEOUT_MS = 3_000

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

type HealthListener = (health: RuntimeHealth) => void
type ChatListener = (event: ChatEvent) => void
type OrgListener = (snapshot: OrganizationSnapshot) => void

/**
 * 主进程侧的 runtime 看管器。
 * 负责拉起 utilityProcess、握手、健康检查、会话 / 组织命令转发与状态缓存。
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
    private readonly databasePath: string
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
        RAYA_DB_PATH: this.databasePath
      }
    })
    this.child = child

    child.stdout?.on('data', (chunk: Buffer) => {
      process.stdout.write(String(chunk))
    })
    child.stderr?.on('data', (chunk: Buffer) => {
      process.stderr.write(String(chunk))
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
          detail: '应用退出，后台运行时已停止'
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
      throw new Error('后台运行时尚未就绪，暂时无法读取组织数据。')
    }
    try {
      const ack = await this.request<OrgAckMessage>(
        { type: 'org-get-snapshot', requestId: randomUUID() },
        '读取组织数据',
        5_000
      )
      if (!ack.ok || !ack.snapshot) throw new Error(ack.error ?? '读取组织数据失败。')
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
      '切换当前组织'
    )
  }

  async confirmProposal(proposalId: string): Promise<OrganizationSnapshot> {
    return this.requestOrganization(
      { type: 'org-confirm-proposal', requestId: randomUUID(), proposalId },
      '确认变更',
      30_000
    )
  }

  async rejectProposal(proposalId: string): Promise<OrganizationSnapshot> {
    return this.requestOrganization(
      { type: 'org-reject-proposal', requestId: randomUUID(), proposalId },
      '拒绝变更'
    )
  }

  /** 应用退出时先请求 runtime 释放会话和 SQLite，再终止进程。 */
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
      detail: '应用退出，后台运行时已停止'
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
      case 'chat-delta':
        this.handleChatDelta(message)
        return
      case 'chat-ack':
        this.resolveRequest(message.requestId, message)
        return
      case 'org-snapshot':
        this.handleOrgSnapshot(message)
        return
      case 'org-ack':
        this.resolveRequest(message.requestId, message)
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
    // 主动取一次组织快照，避免错过 runtime 启动阶段发出的初始推送。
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

  private handleChatDelta(message: ChatDeltaMessage): void {
    const state = this.chatStates.get(message.conversationId)
    if (state) {
      const index = state.messages.findIndex((item) => item.id === message.messageId)
      if (index !== -1) {
        const messages = state.messages.slice()
        messages[index] = {
          ...messages[index],
          text: messages[index].text + message.delta
        }
        this.chatStates.set(message.conversationId, {
          ...state,
          messages,
          updatedAt: new Date().toISOString()
        })
      }
    }

    this.notifyChat({
      type: 'delta',
      conversationId: message.conversationId,
      messageId: message.messageId,
      delta: message.delta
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
      console.warn('[raya:main] ignoring unexpected runtime ack', requestId)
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
  }
}

function cloneChatState(state: ChatSessionState): ChatSessionState {
  return {
    ...state,
    messages: state.messages.map((message) => ({ ...message }))
  }
}

function cloneSnapshot(snapshot: OrganizationSnapshot): OrganizationSnapshot {
  return {
    ...snapshot,
    mainBot: { ...snapshot.mainBot },
    organizations: snapshot.organizations.map((organization) => ({
      ...organization,
      bots: organization.bots.map((bot) => ({ ...bot })),
      edges: organization.edges.map((edge) => ({ ...edge }))
    })),
    unassignedBots: snapshot.unassignedBots.map((bot) => ({ ...bot })),
    pendingProposals: snapshot.pendingProposals.map((proposal) => ({
      ...proposal,
      changes: proposal.changes.map((change) => ({ ...change })),
      warnings: [...proposal.warnings]
    })),
    recentProposals: snapshot.recentProposals.map((proposal) => ({
      ...proposal,
      changes: proposal.changes.map((change) => ({ ...change })),
      warnings: [...proposal.warnings]
    })),
    storage: { ...snapshot.storage }
  }
}

