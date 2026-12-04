/**
 * CLI 侧的桥客户端：写请求、等回执。
 *
 * 宿主（shell 工具）在命令执行期间轮询 requests/，处理完写回 responses/。
 * 变更会直接执行；正常操作应在几秒内完成，超时留给大型团队删除等慢操作。
 */
const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')

const LINK_ENV = 'RAYA_LINK_DIR'
const DEFAULT_TIMEOUT_MS = 2 * 60 * 1000

function sleep(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

function send(verb, kind, input, timeoutMs) {
  const dir = process.env[LINK_ENV]
  if (!dir) {
    throw new Error('当前命令不在 Raya 会话里运行：缺少 RAYA_LINK_DIR。')
  }
  const id = `${process.pid}-${crypto.randomUUID()}`
  const requestDir = path.join(dir, 'requests')
  const responseDir = path.join(dir, 'responses')
  fs.mkdirSync(requestDir, { recursive: true })
  fs.writeFileSync(
    path.join(requestDir, `${id}.json`),
    JSON.stringify({ id, verb, kind, input }),
    'utf8'
  )

  const responsePath = path.join(responseDir, `${id}.json`)
  const deadline = Date.now() + (timeoutMs ?? DEFAULT_TIMEOUT_MS)
  while (Date.now() < deadline) {
    let raw = null
    try {
      raw = fs.readFileSync(responsePath, 'utf8')
    } catch {
      raw = null
    }
    if (raw) {
      try {
        return JSON.parse(raw)
      } catch {
        // 宿主是原子写（临时文件 + rename），读到半截只可能是异常情况，重试即可。
      }
    }
    sleep(100)
  }
  throw new Error('等待 Raya 响应超时：命令可能已被取消。')
}

function query(kind, input) {
  const response = send('query', kind, input)
  if (!response.ok) throw new Error(response.error || '查询失败。')
  return response.data
}

/**
 * 直接执行变更：成功打印结论并返回退出码 0，失败打印可读原因并返回 1。
 * 传输层错误直接抛出，由入口按失败处理。
 * json 为 true 时只打印一行结构化结果，方便调用方解析。
 */
function apply(kind, input, options = {}) {
  const response = send('apply', kind, input)
  const message = response.data && response.data.message ? response.data.message : ''
  const code = response.code ?? null
  if (options.json) {
    console.log(
      JSON.stringify({
        ok: response.ok,
        code,
        message,
        error: response.error ?? null
      })
    )
  } else if (response.ok) {
    console.log(message || '变更已生效。')
  } else {
    console.error(`变更失败${code ? `[${code}]` : ''}：${response.error || message || '未知原因'}`)
  }
  return response.ok ? 0 : 1
}

module.exports = { query, apply, send }
