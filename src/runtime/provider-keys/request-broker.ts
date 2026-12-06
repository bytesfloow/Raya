/**
 * 供应商密钥填写请求 broker（runtime 侧）。
 *
 * 与保险库卡片的区别：密钥直接写进运行时的模型密钥存储，不经过主进程写库。
 * 流程：
 * 1. `raya provider bind` / `raya provider key set` 触发 request；
 * 2. broker 把卡片 part 追加到当前助手消息，挂起 CLI 的 RPC；
 * 3. 用户在卡片提交，值从 renderer → 主进程 → runtime；broker 调 onSubmit
 *    （内部走 ModelSettingsService.applyOperation），成功后唤醒 CLI；
 * 4. 取消 / 超时 / 会话关闭时更新卡片并结束挂起的 CLI。
 *
 * 本文件从不落盘或记录密钥值；值只在 submit 调用栈里短暂存在。
 */
import { randomUUID } from 'node:crypto'
import type {
  ChatProviderKeyRequestPart,
  ChatProviderKeyRequestView
} from '../../shared/chat'
import { verifyRpcIdentity } from '../rpc/auth'
import {
  ProviderKeyRequestError,
  type ProviderKeyRequestParams,
  type ProviderKeyRpcService
} from './types'

/** 卡片有效期；shell 工具会把绑定 / 填密钥的等待上限单独放宽到 31 分钟。 */
export const PROVIDER_KEY_REQUEST_TIMEOUT_MS = 30 * 60_000

export interface ProviderKeyCardHost {
  appendProviderKeyCard(conversationId: string, part: ChatProviderKeyRequestPart): boolean
  updateProviderKeyCard(conversationId: string, part: ChatProviderKeyRequestPart): boolean
}

interface PendingRequest {
  requestId: string
  conversationId: string
  params: ProviderKeyRequestParams
  view: ChatProviderKeyRequestView
  timer: NodeJS.Timeout
  signal?: AbortSignal
  onAbort?: () => void
  resolve: () => void
  reject: (error: Error) => void
  submitting: boolean
}

export interface ProviderKeySubmitInput {
  requestId: string
  conversationId: string
  value: string
}

export interface ProviderKeyCancelInput {
  requestId: string
  conversationId: string
}

export interface ProviderKeySubmitResult {
  ok: boolean
  error?: string
}

export class ProviderKeyRequestBroker implements ProviderKeyRpcService {
  private readonly byId = new Map<string, PendingRequest>()
  private readonly byConversation = new Map<string, PendingRequest>()
  private host: ProviderKeyCardHost | null = null

  constructor(
    private readonly secret: string,
    private readonly timeoutMs = PROVIDER_KEY_REQUEST_TIMEOUT_MS
  ) {}

  attachHost(host: ProviderKeyCardHost): void {
    this.host = host
  }

  request(
    token: string | undefined,
    params: ProviderKeyRequestParams,
    signal?: AbortSignal
  ): Promise<void> {
    const identity = verifyRpcIdentity(token, this.secret)
    if (!identity) {
      throw new ProviderKeyRequestError(
        'forbidden',
        '当前命令不在可识别的 Raya 会话中运行，缺少有效的身份令牌。',
        '请通过 Raya 的 shell 调用 raya。'
      )
    }
    if (identity.role !== 'system') {
      throw new ProviderKeyRequestError(
        'forbidden',
        '只有系统管家可以发起供应商密钥填写请求。'
      )
    }
    if (!this.host) {
      throw new Error('聊天会话尚未就绪，无法展示供应商密钥卡片。')
    }
    if (signal?.aborted) {
      throw new ProviderKeyRequestError('cancelled', '本轮生成已停止，密钥填写已取消。')
    }
    if (this.byConversation.has(identity.conversationId)) {
      throw new ProviderKeyRequestError(
        'conflict',
        '当前会话已有一张待填写的供应商密钥卡片，请先提交或取消。'
      )
    }

    const requestId = `provider-key-${randomUUID()}`
    const expiresAt = new Date(Date.now() + this.timeoutMs).toISOString()
    const view: ChatProviderKeyRequestView = {
      requestId,
      providerId: params.providerId,
      providerName: params.providerName,
      purpose: params.purpose,
      replacing: params.replacing === true,
      requesterName: identity.botName,
      expiresAt,
      state: 'pending'
    }

    return new Promise<void>((resolve, reject) => {
      let pending!: PendingRequest

      const fail = (
        state: 'cancelled' | 'expired',
        message: string,
        hint?: string
      ): void => {
        if (!this.byId.has(requestId)) return
        this.updateCard(pending, { ...pending.view, state, error: message })
        this.cleanup(pending)
        pending.reject(new ProviderKeyRequestError(state, message, hint))
      }

      const timer = setTimeout(() => {
        fail(
          'expired',
          `密钥填写等待超时（${Math.round(this.timeoutMs / 60_000)} 分钟），未做任何修改。`,
          '需要时重新运行同一条命令。'
        )
      }, this.timeoutMs)
      timer.unref?.()

      const onAbort = (): void => {
        fail('cancelled', '本轮生成已停止，密钥填写已取消。')
      }

      pending = {
        requestId,
        conversationId: identity.conversationId,
        params,
        view,
        timer,
        signal,
        onAbort,
        resolve,
        reject,
        submitting: false
      }
      this.byId.set(requestId, pending)
      this.byConversation.set(identity.conversationId, pending)
      signal?.addEventListener('abort', onAbort, { once: true })

      const part: ChatProviderKeyRequestPart = {
        id: `provider-key:${requestId}`,
        kind: 'provider-key-request',
        status: 'complete',
        request: { ...view }
      }
      if (!this.host?.appendProviderKeyCard(identity.conversationId, part)) {
        this.cleanup(pending)
        reject(new Error('当前会话没有正在进行的回复，无法展示供应商密钥卡片。'))
      }
    })
  }

  /** 主进程转来的用户提交；apply 失败时卡片保留，用户可以重试。 */
  async submit(input: ProviderKeySubmitInput): Promise<ProviderKeySubmitResult> {
    const pending = this.byId.get(input.requestId)
    if (!pending) return { ok: false, error: '这张密钥卡片已失效，请重新发起请求。' }
    if (pending.conversationId !== input.conversationId) {
      return { ok: false, error: '这张密钥卡片不属于当前会话。' }
    }
    if (pending.submitting) return { ok: false, error: '正在保存，请稍候。' }
    if (typeof input.value !== 'string' || input.value.trim().length === 0) {
      return { ok: false, error: '密钥值不能为空。' }
    }

    pending.submitting = true
    try {
      await pending.params.onSubmit(input.value)
      this.updateCard(pending, { ...pending.view, state: 'submitted', error: undefined })
      this.cleanup(pending)
      pending.resolve()
      return { ok: true }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      // 失败原因只包含供应商 / 模型信息，不含密钥值。
      this.updateCard(pending, { ...pending.view, error: message })
      return { ok: false, error: message }
    } finally {
      pending.submitting = false
    }
  }

  cancel(input: ProviderKeyCancelInput): ProviderKeySubmitResult {
    const pending = this.byId.get(input.requestId)
    if (!pending) return { ok: false, error: '这张密钥卡片已失效。' }
    if (pending.conversationId !== input.conversationId) {
      return { ok: false, error: '这张密钥卡片不属于当前会话。' }
    }
    this.fail(pending, 'cancelled', '用户取消了密钥填写，未做任何修改。')
    return { ok: true }
  }

  /** 用户停止生成 / 新对话 / 关闭会话时，取消该会话里挂起的卡片。 */
  cancelConversation(conversationId: string, reason: string): void {
    const pending = this.byConversation.get(conversationId)
    if (!pending) return
    this.fail(pending, 'cancelled', reason)
  }

  /** 运行时退出前清理所有挂起请求。 */
  dispose(): void {
    for (const pending of [...this.byId.values()]) {
      this.fail(pending, 'expired', 'Raya 正在退出，密钥填写已失效。')
    }
    this.byId.clear()
    this.byConversation.clear()
  }

  private fail(
    pending: PendingRequest,
    state: 'cancelled' | 'expired',
    message: string
  ): void {
    this.updateCard(pending, { ...pending.view, state, error: message })
    this.cleanup(pending)
    pending.reject(new ProviderKeyRequestError(state, message))
  }

  private updateCard(
    pending: PendingRequest,
    view: ChatProviderKeyRequestView
  ): void {
    pending.view = view
    const part: ChatProviderKeyRequestPart = {
      id: `provider-key:${pending.requestId}`,
      kind: 'provider-key-request',
      status: 'complete',
      request: { ...view }
    }
    this.host?.updateProviderKeyCard(pending.conversationId, part)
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
}
