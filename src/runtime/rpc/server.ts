/**
 * 常驻本地 RPC：运行时启动时监听命名管道，CLI 用一行 JSON 请求、一行 JSON 回执。
 *
 * 只做请求校验、能力分发与错误转换；业务校验和数据都在运行时服务里。
 * 管道名只注入受信任的会话；需要身份的方法由能力处理函数校验令牌。
 */
import { createServer, type Server, type Socket } from 'node:net'
import {
  MAX_REQUEST_BYTES,
  isRpcRequest,
  type RpcRequest,
  type RpcResponse
} from './protocol'
import {
  CAPABILITIES,
  describeCapabilities,
  toRpcError,
  type RpcContext
} from './capabilities'

export interface RpcServerOptions {
  pipeName: string
  context: RpcContext
}

export interface RpcServer {
  start(): Promise<void>
  stop(): Promise<void>
}

/** CLI 一次只发一个请求；空闲连接不无限挂着。 */
const SOCKET_IDLE_TIMEOUT_MS = 30_000

export function createRpcServer(options: RpcServerOptions): RpcServer {
  const server: Server = createServer()
  const sockets = new Set<Socket>()
  let started = false

  server.on('connection', (socket) => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
    handleConnection(socket)
  })

  function handleConnection(socket: Socket): void {
    let buffer = ''
    let handled = false
    const controller = new AbortController()
    const timer = setTimeout(() => socket.destroy(), SOCKET_IDLE_TIMEOUT_MS)
    timer.unref?.()

    socket.setEncoding('utf8')
    socket.on('data', (chunk) => {
      if (handled) return
      buffer += String(chunk)
      if (Buffer.byteLength(buffer, 'utf8') > MAX_REQUEST_BYTES) {
        handled = true
        clearTimeout(timer)
        void respond(socket, {
          ok: false,
          error: { code: 'bad_request', message: '请求过大，已拒绝。' }
        })
        return
      }
      const newline = buffer.indexOf('\n')
      if (newline < 0) return
      handled = true
      clearTimeout(timer)
      const line = buffer.slice(0, newline)
      void handleLine(line, controller.signal).then((response) => respond(socket, response))
    })
    socket.on('error', () => {
      controller.abort()
    })
    socket.on('close', () => {
      clearTimeout(timer)
      controller.abort()
    })
  }

  async function handleLine(line: string, signal: AbortSignal): Promise<RpcResponse> {
    let parsed: unknown
    try {
      parsed = JSON.parse(line)
    } catch {
      return { ok: false, error: { code: 'bad_request', message: '请求不是合法 JSON。' } }
    }
    if (!isRpcRequest(parsed)) {
      return {
        ok: false,
        error: { code: 'bad_request', message: '请求格式不正确：需要 method。' }
      }
    }
    const request: RpcRequest = parsed

    if (request.method === 'describe') {
      const method = readDescribeMethod(request.params)
      const commands = describeCapabilities(method)
      if (method && commands.length === 0) {
        return {
          id: request.id,
          ok: false,
          error: {
            code: 'unknown_method',
            message: `没有名为「${method}」的能力。`
          }
        }
      }
      return { id: request.id, ok: true, data: { commands } }
    }

    const capability = CAPABILITIES.find((item) => item.method === request.method)
    if (!capability) {
      return {
        id: request.id,
        ok: false,
        error: {
          code: 'unknown_method',
          message: `不支持的方法「${request.method}」。`
        }
      }
    }

    try {
      const data = await capability.handler(request.params, options.context, {
        token: request.token,
        signal
      })
      return { id: request.id, ok: true, data }
    } catch (error) {
      const failure = toRpcError(error)
      console.error(`[raya:rpc] method=${request.method} failed code=${failure.code}`, error)
      return {
        id: request.id,
        ok: false,
        error: {
          code: failure.code,
          message: failure.message,
          ...(failure.hint ? { hint: failure.hint } : {}),
          ...(failure.details !== undefined ? { details: failure.details } : {})
        }
      }
    }
  }

  function readDescribeMethod(params: unknown): string | undefined {
    if (!params || typeof params !== 'object' || Array.isArray(params)) return undefined
    const method = (params as Record<string, unknown>).method
    return typeof method === 'string' && method.trim() ? method.trim() : undefined
  }

  function respond(socket: Socket, response: RpcResponse): Promise<void> {
    return new Promise((resolve) => {
      if (socket.destroyed) {
        resolve()
        return
      }
      socket.end(`${JSON.stringify(response)}\n`, () => resolve())
    })
  }

  return {
    start(): Promise<void> {
      if (started) return Promise.resolve()
      started = true
      return new Promise((resolve, reject) => {
        const onError = (error: Error) => {
          server.off('listening', onListening)
          started = false
          reject(error)
        }
        const onListening = () => {
          server.off('error', onError)
          // 监听成功后仍要保留错误监听，避免管道异常变成 unhandled 'error'。
          server.on('error', (error) => {
            console.error('[raya:rpc] server error', error)
          })
          console.log(`[raya:rpc] listening pipe=${options.pipeName}`)
          resolve()
        }
        server.once('error', onError)
        server.once('listening', onListening)
        server.listen(options.pipeName)
      })
    },

    async stop(): Promise<void> {
      for (const socket of sockets) socket.destroy()
      sockets.clear()
      if (!started) return
      started = false
      await new Promise<void>((resolve) => {
        server.close(() => resolve())
      }).catch(() => undefined)
    }
  }
}
