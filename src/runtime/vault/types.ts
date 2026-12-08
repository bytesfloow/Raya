/**
 * 保险库工具对运行时暴露的端口类型。
 *
 * broker 只依赖身份与参数；密钥值不经过这里，工具只拿到条目名和 created 标记。
 */
import type { VaultAgentEntry } from '../../shared/vault'
import type { AgentIdentity } from '../agent-tools/support'

export interface VaultRequestParams {
  name: string
  description: string
  rotate: boolean
}

export interface VaultRequestOutcome {
  name: string
  created: boolean
}

export interface VaultListOutcome {
  entries: VaultAgentEntry[]
  /** 当前角色是否能发起 `vault_request`；worker 只能查看和使用已有条目。 */
  canRequest: boolean
}

/** 保险库工具需要的运行时能力；具体实现由 VaultRequestBroker 提供。 */
export interface VaultRequestService {
  list(identity: AgentIdentity): Promise<VaultListOutcome>
  request(
    identity: AgentIdentity,
    params: VaultRequestParams,
    signal?: AbortSignal
  ): Promise<VaultRequestOutcome>
}