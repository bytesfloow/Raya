/**
 * CLI RPC 身份令牌。
 *
 * shell 工具把当前会话的 bot / 团队 / 角色签进一个短令牌，CLI 随每次请求带回；
 * 运行时校验签名后按令牌里的身份处理，CLI 无法通过参数冒充其他 bot。
 * 令牌里没有密钥，只有身份字段；它等同于当前 shell 会话的权限。
 */
import { createHmac, timingSafeEqual } from 'node:crypto'
import { RpcError } from './errors'

export type RpcIdentityRole = 'system' | 'chief' | 'worker'

export interface RpcIdentity {
  botId: string
  botName: string
  role: RpcIdentityRole
  organizationId: string | null
  conversationId: string
  taskId: string | null
  dispatcherKind: 'user' | 'bot' | null
}

export function signRpcIdentity(identity: RpcIdentity, secret: string): string {
  const payload = Buffer.from(JSON.stringify(identity), 'utf8').toString('base64url')
  const signature = createHmac('sha256', secret).update(payload).digest('base64url')
  return `${payload}.${signature}`
}

export function verifyRpcIdentity(token: string | undefined, secret: string): RpcIdentity | null {
  if (typeof token !== 'string' || !token) return null
  const dot = token.lastIndexOf('.')
  if (dot <= 0 || dot === token.length - 1) return null
  const payload = token.slice(0, dot)
  const signature = token.slice(dot + 1)
  const expected = createHmac('sha256', secret).update(payload).digest('base64url')
  const left = Buffer.from(signature, 'utf8')
  const right = Buffer.from(expected, 'utf8')
  if (left.length !== right.length || !timingSafeEqual(left, right)) return null
  try {
    const parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as unknown
    return parseIdentity(parsed)
  } catch {
    return null
  }
}

/** 令牌只能由运行时签发；这里仍做结构校验，避免异常载荷进入业务层。 */
function parseIdentity(value: unknown): RpcIdentity | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const record = value as Record<string, unknown>
  const botId = text(record.botId)
  const botName = text(record.botName)
  const conversationId = text(record.conversationId)
  const role = record.role
  if (!botId || !botName || !conversationId) return null
  if (role !== 'system' && role !== 'chief' && role !== 'worker') return null
  const organizationId =
    record.organizationId === null ? null : text(record.organizationId)
  const taskId = record.taskId === null ? null : text(record.taskId)
  const dispatcherKind =
    record.dispatcherKind === null || record.dispatcherKind === undefined
      ? null
      : record.dispatcherKind
  if (
    dispatcherKind !== null &&
    dispatcherKind !== 'user' &&
    dispatcherKind !== 'bot'
  ) {
    return null
  }
  return {
    botId,
    botName,
    role,
    organizationId,
    conversationId,
    taskId,
    dispatcherKind
  }
}

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

/** 只读能力按角色放行；不满足时抛出可读错误，由 RPC 层转成 failed。 */
export function requireRpcIdentity(
  token: string | undefined,
  secret: string,
  allowedRoles?: readonly RpcIdentityRole[]
): RpcIdentity {
  const identity = verifyRpcIdentity(token, secret)
  if (!identity) {
    throw new RpcError(
      'forbidden',
      '当前命令不在可识别的 Raya 会话中运行，缺少有效的身份令牌。',
      '请通过 Raya 的 shell 调用 raya。'
    )
  }
  if (allowedRoles && !allowedRoles.includes(identity.role)) {
    throw new RpcError(
      'forbidden',
      '当前角色没有执行这个命令的权限。',
      '供应商与模型管理只对系统管家开放。'
    )
  }
  return identity
}
