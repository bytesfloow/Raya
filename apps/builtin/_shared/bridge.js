/**
 * CLI 侧的桥客户端：写请求、等回执。
 *
 * 宿主（shell 工具）在命令执行期间轮询 requests/，处理完写回 responses/。
 * 提案会一直等到用户在确认卡片上点完，所以这里的超时给得很宽。
 */
const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')

const LINK_ENV = 'RAYA_LINK_DIR'
const DEFAULT_TIMEOUT_MS = 30 * 60 * 1000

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
 * 发起变更：打印结论并返回退出码（0 生效、1 拒绝或失败）。
 * 传输层错误直接抛出，由入口按失败处理。
 * json 为 true 时只打印一行结构化结果，方便调用方解析。
 */
function propose(kind, input, options = {}) {
  const response = send('propose', kind, input)
  const message = response.data && response.data.message ? response.data.message : ''
  const code = response.code ?? null
  if (options.json) {
    console.log(
      JSON.stringify({
        ok: response.ok,
        outcome: response.outcome ?? null,
        code,
        message,
        proposalId: response.data ? response.data.proposalId : null,
        error: response.error ?? null
      })
    )
  } else if (response.outcome === 'applied') {
    console.log(message || '变更已生效。')
  } else if (response.outcome === 'rejected') {
    console.log(message || '用户取消了这次变更，数据没有变化。')
  } else {
    // 带上稳定错误码，调用方才能区分「有卡未处理 / 已生效过 / 被拦下 / 真失败」。
    console.error(`变更失败${code ? `[${code}]` : ''}：${response.error || message || '未知原因'}`)
  }
  return response.outcome === 'applied' ? 0 : 1
}

module.exports = { query, propose, send }
