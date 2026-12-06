#!/usr/bin/env node
/**
 * vault：Raya 的内置保险库命令。
 *
 * 通过运行时启动的本地 RPC 访问保险库：
 * - list：只读当前 bot 可用条目的名称 / 用途，绝不含密钥值；
 * - request：在对话里弹出填写卡片，挂起等待用户提交；
 *   用户提交后由主进程写库并授权给当前 bot，CLI 只拿到条目名。
 *
 * 管道名与身份令牌由 shell 工具按会话注入，CLI 不读取任何密钥文件。
 */
const net = require('node:net')

const PIPE_ENV = 'RAYA_RPC_PIPE'
const TOKEN_ENV = 'RAYA_RPC_TOKEN'
const LIST_TIMEOUT_MS = 15_000
/** 卡片最长等待 30 分钟；CLI 留出余量，避免自己先于 shell 超时。 */
const REQUEST_TIMEOUT_MS = 32 * 60_000

const FALLBACK_HELP = `vault —— Raya 保险库命令

用法：
  vault list [--json]
  vault request NAME --description "用途" [--rotate] [--json]

说明：
  list 只返回当前 bot 已授权且启用的条目名称和用途，不含密钥值。
  request 会在对话中弹出卡片，等用户填写后保存到保险库并授权给当前 bot；
  只有系统管家 / 团队 Chief 可以发起，等待最多 30 分钟。
  已有条目且当前 bot 已经可用时，必须显式加 --rotate 才会覆盖。

引用：
  在 shell 中用 $env:RAYA_VAULT_<名称> 引用，放在双引号里；
  不要回显、不要写入文件、不要贴进回复。

通用：
  vault --help
  vault --version`

class UsageError extends Error {}

function usageError(message) {
  const error = new UsageError(message)
  error.usage = true
  return error
}

function request(method, params, timeoutMs) {
  const pipe = process.env[PIPE_ENV]
  if (!pipe) {
    throw new Error(
      `当前命令不在 Raya 会话里运行：缺少 ${PIPE_ENV}。请通过 Raya 的 shell 调用。`
    )
  }
  const token = process.env[TOKEN_ENV]
  if (!token) {
    throw new Error('当前会话没有保险库身份令牌，无法访问保险库。')
  }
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
      () => finish(new Error('等待 Raya 响应超时。')),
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
        finish(new Error('Raya 返回了无法解析的结果。'))
        return
      }
      if (!response || response.ok !== true) {
        const message =
          response && response.error && response.error.message
            ? response.error.message
            : 'Raya 执行失败。'
        finish(new Error(message))
        return
      }
      finish(null, response.data)
    })
    socket.on('error', (error) => finish(new Error(`无法连接 Raya：${error.message}`)))
    socket.on('end', () => {
      if (!settled) finish(new Error('Raya 连接已关闭。'))
    })
  })
}

function printHelp(path) {
  if (path[0] === 'list') {
    console.log(`vault list —— 查看当前 bot 可用的保险库条目

用法：
  vault list [--json]

只返回已授权且启用的条目名称和用途，不含密钥值。
示例：
  vault list
  vault list --json`)
    return
  }
  if (path[0] === 'request') {
    console.log(`vault request —— 请求用户填写密钥

用法：
  vault request NAME --description "用途" [--rotate] [--json]

NAME 只能使用大写字母、数字和下划线，并以字母开头。
卡片提交后自动保存并授权给当前 bot；已有可用条目必须加 --rotate 才会覆盖。
只有系统管家 / 团队 Chief 可以发起；同一会话同时只能有一张待填卡片。
示例：
  vault request OPENAI_API_KEY --description "调用 OpenAI 接口"
  vault request OPENAI_API_KEY --description "轮换过期密钥" --rotate --json`)
    return
  }
  console.log(FALLBACK_HELP)
}

function printVersion() {
  console.log('vault 1.0.0')
}

function text(value) {
  return typeof value === 'string' ? value : ''
}

async function listCommand(flags) {
  const data = await request('vault.list', {}, LIST_TIMEOUT_MS)
  const entries = data && Array.isArray(data.entries) ? data.entries : []
  const canRequest = Boolean(data && data.canRequest === true)
  if (flags.json) {
    console.log(JSON.stringify({ entries, canRequest }, null, 2))
    return 0
  }
  if (entries.length === 0) {
    console.log('当前 bot 还没有被授权使用任何保险库条目。')
    console.log(
      canRequest
        ? '需要新密钥时，用 vault request NAME --description "用途" 让用户填写。'
        : '缺少密钥时，向直接派发者（Chief）说明缺少哪个条目，不要自己发起填写请求。'
    )
    return 0
  }
  console.log('当前可用的保险库条目（只有名称和用途，密钥值不可见）：')
  for (const entry of entries) {
    const description = text(entry.description)
    console.log(`- ${text(entry.name)}${description ? `：${description}` : ''}`)
  }
  console.log('')
  console.log('在 shell 中用 $env:RAYA_VAULT_<名称> 引用，放在双引号里；不要回显或写入文件。')
  if (!canRequest) {
    console.log('缺少密钥时，向直接派发者（Chief）说明缺少哪个条目，不要自己发起填写请求。')
  }
  return 0
}

function parseRequestArgs(rest) {
  let name = ''
  let description = ''
  let rotate = false
  let json = false
  for (let index = 0; index < rest.length; index += 1) {
    const arg = rest[index]
    if (arg === '--json') {
      json = true
      continue
    }
    if (arg === '--rotate') {
      rotate = true
      continue
    }
    if (arg === '--description') {
      const value = rest[index + 1]
      if (value === undefined || value.startsWith('--')) {
        throw usageError('--description 后面需要跟用途说明。')
      }
      description = value
      index += 1
      continue
    }
    if (arg.startsWith('--description=')) {
      description = arg.slice('--description='.length)
      continue
    }
    if (arg.startsWith('-')) {
      throw usageError(`未知参数「${arg}」。用 vault request --help 查看用法。`)
    }
    if (name) {
      throw usageError('vault request 一次只能请求一个条目。')
    }
    name = arg
  }
  if (!name) {
    throw usageError('请提供保险库引用名，例如 vault request OPENAI_API_KEY --description "调用接口"。')
  }
  if (!description.trim()) {
    throw usageError('请用 --description 说明这个密钥的用途。')
  }
  return { name, description: description.trim(), rotate, json }
}

async function requestCommand(rest) {
  const args = parseRequestArgs(rest)
  const data = await request(
    'vault.request',
    {
      name: args.name,
      description: args.description,
      rotate: args.rotate
    },
    REQUEST_TIMEOUT_MS
  )
  const name = text(data && data.name) || args.name.trim().toUpperCase()
  const created = Boolean(data && data.created === true)
  if (args.json) {
    console.log(JSON.stringify({ ok: true, name, created }, null, 2))
    return 0
  }
  console.log(`已保存并授权：${name}`)
  console.log(
    `现在可以在后续 shell 命令中用 "$env:RAYA_VAULT_${name}" 引用；不要回显或写入文件。`
  )
  return 0
}

async function main(argv) {
  const wantsHelp = argv.includes('--help') || argv.includes('-h')
  const wantsVersion = argv.includes('--version')
  const rest = argv.filter((arg) => arg !== '--help' && arg !== '-h' && arg !== '--version')

  if (wantsVersion) {
    printVersion()
    return 0
  }
  if (rest[0] === 'help') {
    printHelp(rest.slice(1))
    return 0
  }
  if (wantsHelp || rest.length === 0) {
    printHelp(rest[0] === 'list' || rest[0] === 'request' ? [rest[0]] : [])
    return 0
  }
  if (rest[0] === 'list') {
    const unknown = rest.slice(1).filter((arg) => arg !== '--json')
    if (unknown.length > 0) {
      throw usageError(`未知参数「${unknown.join(' ')}」。用 vault list --help 查看用法。`)
    }
    return listCommand({ json: rest.includes('--json') })
  }
  if (rest[0] === 'request') {
    return requestCommand(rest.slice(1))
  }
  throw usageError(`未知命令「${rest[0]}」。用 vault --help 查看可用命令。`)
}

main(process.argv.slice(2))
  .then((code) => {
    process.exitCode = code
  })
  .catch((error) => {
    const message = error instanceof Error ? error.message : String(error)
    const wantsJson = process.argv.includes('--json')
    if (wantsJson) {
      console.error(JSON.stringify({ error: { message } }, null, 2))
    } else {
      console.error(`错误：${message}`)
    }
    process.exitCode = error && error.usage ? 2 : 1
  })
