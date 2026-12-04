/**
 * 桥的宿主侧：在一条 shell 命令执行期间轮询请求目录，逐条处理并写回结果。
 *
 * - 串行处理：保持 CLI 的调用顺序，也避免同一会话同时出两张确认卡；
 * - propose 会一直等到用户在卡片上确认，`isWaitingForUser()` 供 shell 暂停超时计时；
 * - 命令结束（进程退出 / 取消）时仍在等确认的提案会被取消，响应缺失由 CLI 自己超时兜底。
 */
import { mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import path from 'node:path'
import type { ProposalPayload } from '../../shared/organization'
import type { AgentIdentity } from '../agent-tools/support'
import {
  MAX_REQUEST_BYTES,
  REQUESTS_DIR,
  RESPONSES_DIR,
  isBridgeRequest,
  type BridgeRequest,
  type BridgeResponse
} from './protocol'
import {
  QUERY_KINDS,
  canPropose,
  canQuery,
  parseProposal,
  type BridgeCaller
} from './registry'
import type { BridgeContext } from './registry'
import {
  ProposalAlreadyAppliedError,
  ProposalAttemptBlockedError,
  ProposalConflictError
} from '../organization/proposals'

const POLL_INTERVAL_MS = 100

/** 提案层的稳定错误码：调用方（CLI / 模型）据此区分「有卡未处理 / 已生效过 / 被拦下 / 真失败」。 */
function proposalErrorCode(error: unknown): string {
  if (error instanceof ProposalConflictError) return 'proposal_pending_conflict'
  if (error instanceof ProposalAttemptBlockedError) return 'proposal_attempt_blocked'
  if (error instanceof ProposalAlreadyAppliedError) return 'proposal_already_applied'
  return 'failed'
}

export interface BridgeHostOptions {
  linkDir: string
  ctx: BridgeContext
  caller: BridgeCaller
  signal?: AbortSignal
}

export interface BridgeHost {
  start(): void
  stop(): Promise<void>
  /** 有提案正在等用户确认：shell 用它暂停命令超时。 */
  isWaitingForUser(): boolean
}

export function createBridgeHost(options: BridgeHostOptions): BridgeHost {
  const { linkDir, ctx, caller } = options
  const requestsDir = path.join(linkDir, REQUESTS_DIR)
  const responsesDir = path.join(linkDir, RESPONSES_DIR)
  const handled = new Set<string>()
  const internal = new AbortController()
  let timer: NodeJS.Timeout | null = null
  let stopped = false
  let waiting = 0
  let queue: Promise<void> = Promise.resolve()

  const onAbort = (): void => {
    internal.abort()
  }

  return {
    start(): void {
      void mkdir(requestsDir, { recursive: true })
      void mkdir(responsesDir, { recursive: true })
      options.signal?.addEventListener('abort', onAbort, { once: true })
      timer = setInterval(() => {
        void drain()
      }, POLL_INTERVAL_MS)
      timer.unref?.()
    },

    async stop(): Promise<void> {
      stopped = true
      if (timer) clearInterval(timer)
      timer = null
      options.signal?.removeEventListener('abort', onAbort)
      internal.abort()
      await queue.catch(() => undefined)
      await rm(linkDir, { recursive: true, force: true }).catch(() => undefined)
    },

    isWaitingForUser(): boolean {
      return waiting > 0
    }
  }

  async function drain(): Promise<void> {
    if (stopped) return
    let names: string[]
    try {
      names = await readdir(requestsDir)
    } catch {
      return
    }
    names.sort()
    for (const name of names) {
      if (!name.endsWith('.json')) continue
      const id = name.slice(0, -'.json'.length)
      if (handled.has(id)) continue
      handled.add(id)
      queue = queue.then(() => handleOnce(path.join(requestsDir, name), id)).catch(() => undefined)
      await queue
    }
  }

  async function handleOnce(filePath: string, id: string): Promise<void> {
    if (stopped) return
    let request: BridgeRequest
    try {
      const raw = await readFile(filePath, 'utf8')
      if (Buffer.byteLength(raw, 'utf8') > MAX_REQUEST_BYTES) {
        await respond({ id, ok: false, code: 'invalid_request', error: '请求过大，已拒绝。' })
        return
      }
      const parsed: unknown = JSON.parse(raw)
      if (!isBridgeRequest(parsed) || parsed.id !== id) {
        await respond({ id, ok: false, code: 'invalid_request', error: '请求格式不正确。' })
        return
      }
      request = parsed
    } catch (error) {
      await respond({
        id,
        ok: false,
        code: 'invalid_request',
        error: `无法读取请求：${error instanceof Error ? error.message : String(error)}`
      })
      return
    }

    if (request.verb === 'query') {
      if (!canQuery(caller)) {
        await respond({
          id,
          ok: false,
          code: 'forbidden',
          error: '当前会话不能使用系统命令的读取能力。'
        })
        return
      }
      const handler = QUERY_KINDS[request.kind]
      if (!handler) {
        await respond({
          id,
          ok: false,
          code: 'unknown_kind',
          error: `不支持的查询类型「${request.kind}」。可用类型：${Object.keys(QUERY_KINDS).join('、')}。`
        })
        return
      }
      try {
        const data = await handler(request.input, ctx)
        await respond({ id, ok: true, data })
      } catch (error) {
        await respond({
          id,
          ok: false,
          code: 'failed',
          error: error instanceof Error ? error.message : String(error)
        })
      }
      return
    }

    if (!canPropose(caller)) {
      await respond({
        id,
        ok: false,
        code: 'forbidden',
        error: caller.app
          ? `应用「${caller.app.command}」不能发起系统变更：只有内置系统命令可以。`
          : '系统变更必须由内置系统命令（raya-*）发起，且命令要单独执行。'
      })
      return
    }

    let payload: ProposalPayload
    try {
      payload = parseProposal(request.input)
    } catch (error) {
      await respond({
        id,
        ok: false,
        code: 'invalid_request',
        error: error instanceof Error ? error.message : String(error)
      })
      return
    }

    waiting += 1
    try {
      const outcome = await ctx.proposals.propose(payload, internal.signal, ctx.identity.conversationId)
      await respond({
        id,
        ok: outcome.status === 'applied' || outcome.status === 'rejected',
        code: outcome.status === 'failed' || outcome.status === 'cancelled' ? outcome.status : undefined,
        error: outcome.status === 'failed' || outcome.status === 'cancelled' ? outcome.message : undefined,
        outcome: outcome.status,
        data: {
          proposalId: outcome.proposal.id,
          title: outcome.proposal.title,
          message: outcome.message
        }
      })
    } catch (error) {
      await respond({
        id,
        ok: false,
        code: proposalErrorCode(error),
        error: error instanceof Error ? error.message : String(error)
      })
    } finally {
      waiting -= 1
    }
  }

  async function respond(response: BridgeResponse): Promise<void> {
    const target = path.join(responsesDir, `${response.id}.json`)
    const temp = `${target}.${randomUUID()}.tmp`
    try {
      await mkdir(responsesDir, { recursive: true })
      await writeFile(temp, JSON.stringify(response), 'utf8')
      await rename(temp, target)
    } catch {
      await rm(temp, { force: true }).catch(() => undefined)
    }
  }
}

export type { AgentIdentity }
