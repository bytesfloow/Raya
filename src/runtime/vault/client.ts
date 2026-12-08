/**
 * runtime 侧的保险库客户端。
 *
 * runtime 里没有 safeStorage，也不持有保险库文档：每次只把「谁要用哪些条目」
 * 发给主进程，主进程校验授权后返回本次所需的值。值只在本进程内存和本次
 * shell 子进程环境中短暂存在，不写日志、不落盘。
 */
import { randomUUID } from 'node:crypto'
import type {
  MainToRuntimeMessage,
  RuntimeToMainMessage,
  VaultAckMessage
} from '../../shared/runtime-protocol'
import type { VaultAgentEntry, VaultRequestInspection } from '../../shared/vault'

interface RuntimePortLike {
  postMessage(message: unknown): void
  on(event: 'message', listener: (event: { data: unknown }) => void): void
}

type RuntimeScope = NodeJS.Process & { parentPort?: RuntimePortLike }
const port = (process as RuntimeScope).parentPort

interface PendingRequest {
  resolve: (ack: VaultAckMessage) => void
  timer: NodeJS.Timeout
}

const pending = new Map<string, PendingRequest>()

if (port) {
  port.on('message', (event) => {
    const message = event.data as MainToRuntimeMessage
    if (!message || message.type !== 'vault-ack') return
    const entry = pending.get(message.requestId)
    if (!entry) return
    pending.delete(message.requestId)
    clearTimeout(entry.timer)
    entry.resolve(message)
  })
}

export interface VaultCaller {
  botId: string
  organizationId: string | null
  conversationId: string
}

const REQUEST_TIMEOUT_MS = 5_000

function request(
  message: RuntimeToMainMessage & { requestId: string },
  action: string
): Promise<VaultAckMessage> {
  if (!port) {
    return Promise.reject(new Error('运行时消息通道不可用，无法访问保险库。'))
  }
  return new Promise<VaultAckMessage>((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(message.requestId)
      reject(new Error(`保险库请求超时（${action}）。`))
    }, REQUEST_TIMEOUT_MS)
    pending.set(message.requestId, {
      resolve: (ack) => {
        clearTimeout(timer)
        resolve(ack)
      },
      timer
    })
    try {
      port.postMessage(message)
    } catch (error) {
      pending.delete(message.requestId)
      clearTimeout(timer)
      reject(
        new Error(
          `无法向主进程发送保险库请求：${error instanceof Error ? error.message : String(error)}`
        )
      )
    }
  })
}

export const vaultClient = {
  /** `vault_list`：只拿条目名 / 用途，绝不含值。 */
  async list(caller: VaultCaller): Promise<VaultAgentEntry[]> {
    const ack = await request(
      {
        type: 'vault-list',
        requestId: `vault-${randomUUID()}`,
        botId: caller.botId,
        organizationId: caller.organizationId
      },
      '读取保险库条目'
    )
    if (!ack.ok || !ack.entries) {
      throw new Error(ack.error ?? '读取保险库条目失败。')
    }
    return ack.entries
  },

  /** `vault_request` 出卡片前检查条目元数据；不含密钥值。 */
  async inspect(caller: VaultCaller, name: string): Promise<VaultRequestInspection> {
    const ack = await request(
      {
        type: 'vault-inspect',
        requestId: `vault-${randomUUID()}`,
        botId: caller.botId,
        organizationId: caller.organizationId,
        name
      },
      '检查保险库条目'
    )
    if (!ack.ok || !ack.inspection) {
      throw new Error(ack.error ?? '检查保险库条目失败。')
    }
    return ack.inspection
  },

  /** 在主进程登记待填写请求；成功后卡片才能提交。 */
  async openRequest(input: {
    requestId: string
    conversationId: string
    botId: string
    organizationId: string | null
    name: string
    description: string
    rotate: boolean
    expiresAt: string
  }): Promise<void> {
    const ack = await request(
      {
        type: 'vault-request-open',
        ...input
      },
      '登记密钥填写请求'
    )
    if (!ack.ok || ack.requestOpened !== true) {
      throw new Error(ack.error ?? '登记密钥填写请求失败。')
    }
  },

  /** 超时 / 取消时清理主进程待处理记录；不需要回执。 */
  closeRequest(requestId: string): void {
    if (!port) return
    try {
      port.postMessage({
        type: 'vault-request-close',
        requestId
      } satisfies RuntimeToMainMessage)
    } catch {
      // 运行时正在退出时忽略；主进程会在自己的超时时间清理。
    }
  },

  /** shell 执行前解析：名称不存在 / 未授权 / 已停用都会整体失败。 */
  async resolve(caller: VaultCaller, names: string[]): Promise<Record<string, string>> {
    if (names.length === 0) return {}
    const ack = await request(
      {
        type: 'vault-resolve',
        requestId: `vault-${randomUUID()}`,
        botId: caller.botId,
        organizationId: caller.organizationId,
        conversationId: caller.conversationId,
        names
      },
      '解析保险库引用'
    )
    if (!ack.ok || !ack.values) {
      throw new Error(ack.error ?? '解析保险库引用失败。')
    }
    return ack.values
  }
}
