/**
 * raya CLI ↔ 运行时本地 RPC。
 *
 * 管道名与身份令牌由 shell 工具按会话注入；CLI 不读取任何凭据文件。
 * 这里只做连接、超时与错误翻译；业务裁决全部在运行时能力表。
 */
const net = require('node:net')

const PIPE_ENV = 'RAYA_RPC_PIPE'
const TOKEN_ENV = 'RAYA_RPC_TOKEN'
const DEFAULT_TIMEOUT_MS = 30_000

const EXIT_BY_CODE = {
  usage: 2,
  forbidden: 3,
  not_found: 4,
  blocked: 5,
  cancelled: 6,
  conflict: 7,
  failed: 1
}

class RayaCliError extends Error {
  constructor(message, options = {}) {
    super(message)
    this.name = 'RayaCliError'
    this.code = options.code || 'failed'
    this.hint = options.hint
    this.details = options.details
    this.exitCode = options.exitCode ?? EXIT_BY_CODE[this.code] ?? 1
  }
}

function usageError(message, hint) {
  return new RayaCliError(message, { code: 'usage', hint })
}

function request(method, params, timeoutMs = DEFAULT_TIMEOUT_MS) {
  const pipe = process.env[PIPE_ENV]
  if (!pipe) {
    throw new RayaCliError(
      `当前命令不在 Raya 会话里运行：缺少 ${PIPE_ENV}。`,
      { code: 'failed', hint: '请通过 Raya 的 shell 调用 raya。' }
    )
  }
  const token = process.env[TOKEN_ENV]
  return new Promise((resolve, reject) => {
    const socket = net.connect(pipe)
    let buffer = ''
    let settled = false
    let timer = null
    const finish = (error, value) => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      socket.destroy()
      if (error) reject(error)
      else resolve(value)
    }
    timer = setTimeout(
      () =>
        finish(
          new RayaCliError('等待 Raya 响应超时。', {
            code: 'failed',
            hint: '长任务可能仍在后台执行；稍后用只读命令核对状态。'
          })
        ),
      timeoutMs
    )
    timer.unref?.()

    socket.setEncoding('utf8')
    socket.on('connect', () => {
      socket.write(
        `${JSON.stringify({
          id: `${process.pid}-${Date.now()}`,
          method,
          params,
          token
        })}\n`
      )
    })
    socket.on('data', (chunk) => {
      buffer += chunk
      const newline = buffer.indexOf('\n')
      if (newline < 0) return
      let response
      try {
        response = JSON.parse(buffer.slice(0, newline))
      } catch {
        finish(new RayaCliError('Raya 返回了无法解析的结果。'))
        return
      }
      if (!response || response.ok !== true) {
        const error = response && response.error ? response.error : {}
        finish(
          new RayaCliError(
            typeof error.message === 'string' ? error.message : 'Raya 执行失败。',
            {
              code: typeof error.code === 'string' ? error.code : 'failed',
              hint: typeof error.hint === 'string' ? error.hint : undefined,
              details: error.details
            }
          )
        )
        return
      }
      finish(null, response.data)
    })
    socket.on('error', (error) => {
      finish(
        new RayaCliError(`无法连接 Raya：${error.message}`, {
          code: 'failed',
          hint: '确认 Raya 正在运行，并从 Raya 的 shell 调用。'
        })
      )
    })
    socket.on('end', () => {
      if (!settled) finish(new RayaCliError('Raya 连接已关闭。'))
    })
  })
}

/** 读取命令定义；失败时返回空数组，让 help 走本地兜底。 */
async function describe() {
  try {
    const data = await request('describe', {})
    return Array.isArray(data.commands) ? data.commands : []
  } catch {
    return []
  }
}

module.exports = {
  RayaCliError,
  usageError,
  request,
  describe,
  EXIT_BY_CODE,
  PIPE_ENV,
  TOKEN_ENV
}
