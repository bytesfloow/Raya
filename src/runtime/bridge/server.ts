/**
 * 桥的宿主侧：在一条 shell 命令执行期间轮询请求目录，逐条处理并写回结果。
 *
 * - 串行处理：保持 CLI 的调用顺序；
 * - apply 直接校验并执行，命令拿到结果即可继续；
 * - 命令结束（进程退出 / 取消）时停止轮询并清理临时目录。
 */
import { mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import path from 'node:path'
import type { SystemAction } from '../../shared/organization'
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
  canApply,
  canQuery,
  parseAction,
  type BridgeCaller
} from './registry'
import type { BridgeContext } from './registry'

const POLL_INTERVAL_MS = 100

export interface BridgeHostOptions {
  linkDir: string
  ctx: BridgeContext
  caller: BridgeCaller
}

export interface BridgeHost {
  start(): void
  stop(): Promise<void>
}

export function createBridgeHost(options: BridgeHostOptions): BridgeHost {
  const { linkDir, ctx, caller } = options
  const requestsDir = path.join(linkDir, REQUESTS_DIR)
  const responsesDir = path.join(linkDir, RESPONSES_DIR)
  const handled = new Set<string>()
  let timer: NodeJS.Timeout | null = null
  let stopped = false
  let queue: Promise<void> = Promise.resolve()

  return {
    start(): void {
      void mkdir(requestsDir, { recursive: true })
      void mkdir(responsesDir, { recursive: true })
      timer = setInterval(() => {
        void drain()
      }, POLL_INTERVAL_MS)
      timer.unref?.()
    },

    async stop(): Promise<void> {
      stopped = true
      if (timer) clearInterval(timer)
      timer = null
      await queue.catch(() => undefined)
      await rm(linkDir, { recursive: true, force: true }).catch(() => undefined)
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

    if (!canApply(caller)) {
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

    let action: SystemAction
    try {
      action = parseAction(request.input)
    } catch (error) {
      await respond({
        id,
        ok: false,
        code: 'invalid_request',
        error: error instanceof Error ? error.message : String(error)
      })
      return
    }

    try {
      const outcome = await ctx.actions.execute(action)
      await respond({
        id,
        ok: true,
        data: { message: outcome.message }
      })
    } catch (error) {
      await respond({
        id,
        ok: false,
        code: 'failed',
        error: error instanceof Error ? error.message : String(error)
      })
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
