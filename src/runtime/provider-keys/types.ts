/**
 * 供应商密钥填写请求的端口类型。
 *
 * 系统工具只依赖这个接口；真正的卡片、超时与提交由 ProviderKeyRequestBroker 实现。
 * `onSubmit` 拿到用户提交的明文后立即交给 ModelSettingsService；值不再回传。
 */
import type { AgentIdentity } from '../agent-tools/support'

export interface ProviderKeyRequestParams {
  providerId: string
  providerName: string
  /** 卡片上展示的用途，例如「绑定 DeepSeek 并预选 2 个模型」。 */
  purpose: string
  /** 已有 Raya 密钥，提交将覆盖。 */
  replacing: boolean
  onSubmit: (value: string) => Promise<void>
}

export interface ProviderKeyRequestService {
  request(
    identity: AgentIdentity,
    params: ProviderKeyRequestParams,
    signal?: AbortSignal
  ): Promise<void>
}

export type ProviderKeyRequestErrorCode = 'forbidden' | 'conflict' | 'cancelled' | 'expired'

export class ProviderKeyRequestError extends Error {
  constructor(
    readonly code: ProviderKeyRequestErrorCode,
    message: string,
    readonly hint?: string
  ) {
    super(message)
    this.name = 'ProviderKeyRequestError'
  }
}