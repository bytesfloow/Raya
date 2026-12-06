/**
 * 保险库填写请求 broker（runtime 侧）。
 *
 * 流程：
 * 1. CLI 调 `vault.request`，runtime 校验身份 / 角色并检查条目状态；
 * 2. 主进程登记待处理请求（vault-request-open），成功后 runtime 把卡片 part
 *    追加到当前助手消息；
 * 3. 用户在界面提交，值只走 renderer → 主进程；主进程写库后回执
 *    `vault-request-result`，本 broker 更新卡片并唤醒挂起的 CLI；
 * 4. 超时 / 取消 / 会话关闭时更新卡片为失效并清理主进程记录。
 *
 * 本文件从不接触密钥值；CLI 只拿到条目名与 created 标记。
 */
import { randomUUID } from 'node:crypto'
import type {
  ChatVaultRequestGrant,
  ChatVaultRequestPart,
  ChatVaultRequestView
} from '../../shared/chat'
import {
  VAULT_NAME_PATTERN,
  type VaultAgentEntry,
  type VaultGrant,
  type VaultRequestInspection
} from '../../shared/vault'
import type { OrganizationRepository } from '../../persistence'
import type {
  VaultListOutcome,
  VaultRequestOutcome,
  VaultRequestParams,
  VaultRpcService
} from '../rpc/capabilities'
import { verifyRpcIdentity, type RpcIdentity } from '../rpc/auth'
import { vaultClient, type VaultCaller } from './client'

/** 卡片有效期；CLI 的 shell 等待上限由 shell 工具单独放宽。 */
export const VAULT_REQUEST_TIMEOUT_MS = 30 * 60_000
const MAX_DESCRIPTION_LENGTH = 500
const MAX_GRANT_LABELS = 20

/** ConversationService 由 ConversationManager 实现的最小卡片写入接口。 */
export interface VaultCardHost {
  appendVaultRequestCard(conversationId: string, part: ChatVaultRequestPart): boolean
  updateVaultRequestCard(conversationId: string, part: ChatVaultRequestPart): boolean
}

/** broker 只依赖这几个方法；验收脚本可以注入假客户端，不碰真实 IPC。 */
export interface VaultBrokerClient {
  list(caller: VaultCaller): Promise<VaultAgentEntry[]>
  inspect(caller: VaultCaller, name: string): Promise<VaultRequestInspection>
  openRequest(input: {
    requestId: string
    conversationId: string
    botId: string
    organizationId: string | null
    name: string
    description: string
    rotate: boolean
    expiresAt: string
  }): Promise<void>
  closeRequest(requestId: string): void
}

interface PendingRequest {
  requestId: string
  conversationId: string
  identity: RpcIdentity
  view: ChatVaultRequestView
  timer: NodeJS.Timeout
  signal?: AbortSignal
  onAbort?: () => void
  resolve: (outcome: VaultRequestOutcome) => void
  reject: (error: Error) => void
}

export class VaultRequestBroker implements VaultRpcService {
  private readonly byId = new Map<string, PendingRequest>()
  private readonly byConversation = new Map<string, PendingRequest>()
  private host: VaultCardHost | null = null

  constructor(
    private readonly repo: OrganizationRepository,
    private readonly secret: string,
    private readonly client: VaultBrokerClient = vaultClient
  ) {}

  attachHost(host: VaultCardHost): void {
    this.host = host
  }

  /** `vault list`：任何角色都能看自己可用的条目；worker 看不到 request 提示。 */
  async list(token: string | undefined): Promise<VaultListOutcome> {
    const identity = this.identity(token)
    const entries = await this.client.list({
      botId: identity.botId,
      organizationId: identity.organizationId,
      conversationId: identity.conversationId
    })
    return {
      entries,
      canRequest: identity.role === 'system' || identity.role === 'chief'
    }
  }

  /** `vault request`：只有系统管家 / Chief 能发起。 */
  request(
    token: string | undefined,
    params: VaultRequestParams,
    signal?: AbortSignal
  ): Promise<VaultRequestOutcome> {
    return this.startRequest(token, params, signal)
  }

  /** 主进程写库完成 / 取消 / 过期回执。 */
  handleResult(message: {
    requestId: string
    ok: boolean
    state: 'submitted' | 'cancelled' | 'expired'
    name?: string
    created?: boolean
    error?: string
  }): void {
    const pending = this.byId.get(message.requestId)
    if (!pending) return
    if (message.state === 'submitted' && message.ok) {
      this.updateCard(pending, {
        ...pending.view,
        state: 'submitted',
        error: undefined
      })
      this.cleanup(pending)
      pending.resolve({
        name: message.name?.trim() || pending.view.name,
        created: message.created === true
      })
      return
    }
    if (message.state === 'cancelled') {
      this.updateCard(pending, {
        ...pending.view,
        state: 'cancelled',
        error: message.error
      })
      this.cleanup(pending)
      pending.reject(
        new Error(
          message.error ||
            '用户取消了密钥填写，条目未保存。不要自动重试，等用户明确要求后再发起。'
        )
      )
      return
    }
    this.updateCard(pending, {
      ...pending.view,
      state: 'expired',
      error: message.error
    })
    this.cleanup(pending)
    pending.reject(
      new Error(
        message.error ||
          `密钥填写等待超时（${Math.round(VAULT_REQUEST_TIMEOUT_MS / 60_000)} 分钟），条目未保存。可以重新发起请求。`
      )
    )
  }

  /** 用户停止生成 / 新对话 / 关闭会话时，取消该会话里挂起的卡片。 */
  cancelConversation(conversationId: string, reason: string): void {
    const pending = this.byConversation.get(conversationId)
    if (!pending) return
    this.updateCard(pending, {
      ...pending.view,
      state: 'cancelled',
      error: reason
    })
    this.cleanup(pending)
    pending.reject(new Error(reason))
    this.client.closeRequest(pending.requestId)
  }

  /** 运行时退出前清理所有挂起请求；主进程会在下次启动时丢弃旧记录。 */
  dispose(): void {
    for (const pending of [...this.byId.values()]) {
      this.updateCard(pending, {
        ...pending.view,
        state: 'expired',
        error: 'Raya 正在退出，密钥填写已失效。'
      })
      this.cleanup(pending)
      pending.reject(new Error('Raya 正在退出，密钥填写已失效。'))
    }
    this.byId.clear()
    this.byConversation.clear()
  }

  private async startRequest(
    token: string | undefined,
    params: VaultRequestParams,
    signal?: AbortSignal
  ): Promise<VaultRequestOutcome> {
    const identity = this.identity(token)
    if (identity.role !== 'system' && identity.role !== 'chief') {
      throw new Error('只有系统管家或团队 Chief 可以发起密钥填写请求。')
    }
    if (!this.host) throw new Error('聊天会话尚未就绪，无法展示密钥填写卡片。')
    if (signal?.aborted) throw new Error('本轮生成已停止，密钥填写已取消。')

    const name = params.name.trim().toUpperCase()
    if (!VAULT_NAME_PATTERN.test(name)) {
      throw new Error(
        '保险库引用名只能使用大写字母、数字和下划线，必须以字母开头，长度不超过 64。'
      )
    }
    const description = params.description.trim()
    if (!description) throw new Error('用途说明不能为空。')
    if (description.length > MAX_DESCRIPTION_LENGTH) {
      throw new Error(`用途说明不能超过 ${MAX_DESCRIPTION_LENGTH} 个字符。`)
    }
    if (this.byConversation.has(identity.conversationId)) {
      throw new Error('当前会话已有一张待填写的密钥卡片，请先提交或取消。')
    }

    const inspection = await this.client.inspect(
      {
        botId: identity.botId,
        organizationId: identity.organizationId,
        conversationId: identity.conversationId
      },
      name
    )
    if (inspection.usable && !params.rotate) {
      throw new Error(
        `当前 bot 已经可以使用条目「${name}」，无需填写；如需轮换密钥请加 --rotate。`
      )
    }

    const requestId = `vault-request-${randomUUID()}`
    const expiresAt = new Date(Date.now() + VAULT_REQUEST_TIMEOUT_MS).toISOString()
    const authorized = inspection.grants.some((grant) =>
      this.grantAllows(grant, identity)
    )
    const { labels, total } = this.grantLabels(inspection.grants)
    const view: ChatVaultRequestView = {
      requestId,
      name,
      description:
        inspection.exists && inspection.description
          ? inspection.description
          : description,
      requesterName: identity.botName,
      requesterRole: identity.role,
      exists: inspection.exists,
      enabled: inspection.enabled,
      hasValue: inspection.hasValue,
      authorized,
      rotate: params.rotate,
      grants: labels,
      grantsTotal: total,
      expiresAt,
      state: 'pending'
    }

    return new Promise<VaultRequestOutcome>((resolve, reject) => {
      let pending!: PendingRequest

      const failLocally = (
        state: 'cancelled' | 'expired',
        message: string
      ): void => {
        if (!this.byId.has(requestId)) return
        this.updateCard(pending, { ...pending.view, state, error: message })
        this.cleanup(pending)
        reject(new Error(message))
        this.client.closeRequest(requestId)
      }

      const timer = setTimeout(() => {
        failLocally(
          'expired',
          `密钥填写等待超时（${Math.round(VAULT_REQUEST_TIMEOUT_MS / 60_000)} 分钟），条目未保存。`
        )
      }, VAULT_REQUEST_TIMEOUT_MS)
      timer.unref?.()

      const onAbort = (): void => {
        failLocally('cancelled', '本轮生成已停止，密钥填写已取消。')
      }

      pending = {
        requestId,
        conversationId: identity.conversationId,
        identity,
        view,
        timer,
        signal,
        onAbort,
        resolve,
        reject
      }
      this.byId.set(requestId, pending)
      this.byConversation.set(identity.conversationId, pending)
      signal?.addEventListener('abort', onAbort, { once: true })

      void this.client
        .openRequest({
          requestId,
          conversationId: identity.conversationId,
          botId: identity.botId,
          organizationId: identity.organizationId,
          name,
          description,
          rotate: params.rotate,
          expiresAt
        })
        .then(() => {
          if (!this.byId.has(requestId)) return
          const part: ChatVaultRequestPart = {
            id: `vault-request:${requestId}`,
            kind: 'vault-request',
            status: 'complete',
            request: { ...view }
          }
          if (!this.host?.appendVaultRequestCard(identity.conversationId, part)) {
            this.cleanup(pending)
            this.client.closeRequest(requestId)
            reject(new Error('当前会话没有正在进行的回复，无法展示密钥填写卡片。'))
          }
        })
        .catch((error: unknown) => {
          this.cleanup(pending)
          this.client.closeRequest(requestId)
          reject(error instanceof Error ? error : new Error(String(error)))
        })
    })
  }

  private updateCard(pending: PendingRequest, view: ChatVaultRequestView): void {
    pending.view = view
    const part: ChatVaultRequestPart = {
      id: `vault-request:${pending.requestId}`,
      kind: 'vault-request',
      status: 'complete',
      request: { ...view, grants: view.grants.map((grant) => ({ ...grant })) }
    }
    this.host?.updateVaultRequestCard(pending.conversationId, part)
  }

  private cleanup(pending: PendingRequest): void {
    clearTimeout(pending.timer)
    if (pending.onAbort) {
      pending.signal?.removeEventListener('abort', pending.onAbort)
    }
    this.byId.delete(pending.requestId)
    if (this.byConversation.get(pending.conversationId) === pending) {
      this.byConversation.delete(pending.conversationId)
    }
  }

  private identity(token: string | undefined): RpcIdentity {
    const identity = verifyRpcIdentity(token, this.secret)
    if (!identity) {
      throw new Error('当前命令不在可识别的 Raya 会话中运行，缺少有效的身份令牌。')
    }
    return identity
  }

  private grantLabels(grants: VaultGrant[]): {
    labels: ChatVaultRequestGrant[]
    total: number
  } {
    const labels: ChatVaultRequestGrant[] = []
    for (const grant of grants) {
      if (labels.length >= MAX_GRANT_LABELS) break
      if (grant.type === 'all') {
        labels.push({ type: 'all', label: '所有成员' })
        continue
      }
      if (grant.type === 'organization') {
        const organization = this.repo.getOrganization(grant.id)
        labels.push({
          type: 'organization',
          label: organization ? `团队「${organization.name}」` : '已删除团队'
        })
        continue
      }
      const bot = this.repo.getBot(grant.id)
      labels.push({
        type: 'bot',
        label: bot ? bot.name : '已删除成员'
      })
    }
    return { labels, total: Math.max(grants.length, labels.length) }
  }

  private grantAllows(grant: VaultGrant, identity: RpcIdentity): boolean {
    if (grant.type === 'all') return true
    if (grant.type === 'organization') {
      return Boolean(identity.organizationId && grant.id === identity.organizationId)
    }
    return grant.id === identity.botId
  }
}
