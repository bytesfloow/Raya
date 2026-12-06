#!/usr/bin/env node
/**
 * raya：Raya 的内置系统查询命令。
 *
 * 通过运行时启动的本地 RPC（命名管道）读取系统信息；本版只开放只读能力。
 * 管道名由 shell 工具通过 RAYA_RPC_PIPE 注入，不在命令行里传任何凭据。
 */
const net = require('node:net')

const RPC_ENV = 'RAYA_RPC_PIPE'
const RPC_TOKEN_ENV = 'RAYA_RPC_TOKEN'
const RPC_TIMEOUT_MS = 30_000

const FALLBACK_HELP = `raya —— Raya 系统命令

用法：
  raya provider list [--json]

通用：
  raya --help
  raya --schema

说明：
  通过 Raya 运行时查询系统信息；当前只开放模型提供商的只读查询。`

class UsageError extends Error {}

function usageError(message) {
  const error = new UsageError(message)
  error.usage = true
  return error
}

function request(method, params) {
  const pipe = process.env[RPC_ENV]
  if (!pipe) {
    throw new Error(`当前命令不在 Raya 会话里运行：缺少 ${RPC_ENV}。`)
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
    timer = setTimeout(() => finish(new Error('等待 Raya 响应超时。')), RPC_TIMEOUT_MS)
    timer.unref?.()

    socket.setEncoding('utf8')
    socket.on('connect', () => {
      socket.write(
        `${JSON.stringify({
          id: `${process.pid}-${Date.now()}`,
          method,
          params,
          token: process.env[RPC_TOKEN_ENV]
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

function findCommand(commands, path) {
  if (!Array.isArray(commands)) return null
  return (
    commands.find(
      (command) =>
        Array.isArray(command.command) &&
        command.command.length === path.length &&
        command.command.every((part, index) => part === path[index])
    ) || null
  )
}

async function describe() {
  try {
    const data = await request('describe', {})
    return Array.isArray(data.commands) ? data.commands : []
  } catch {
    return []
  }
}

function printHelp(commands, path) {
  const target = findCommand(commands, path)
  if (target) {
    console.log(`${target.title}\n\n用法：\n  ${target.usage}\n\n${target.description}`)
    return
  }
  if (commands.length === 0) {
    console.log(FALLBACK_HELP)
    return
  }
  console.log('raya —— Raya 系统命令\n')
  console.log('用法：')
  for (const command of commands) {
    console.log(`  ${command.usage}`)
  }
  console.log('\n通用：')
  console.log('  raya --help')
  console.log('  raya --schema')
  console.log('\n说明：')
  console.log('  通过 Raya 运行时查询系统信息；当前只开放模型提供商的只读查询。')
}

function printSchema(commands, path) {
  const target = findCommand(commands, path)
  const payload = target ? target : { commands }
  console.log(JSON.stringify(payload, null, 2))
}

function providerList(data, asJson) {
  if (!data || typeof data !== 'object') {
    console.log('Raya 没有返回可读的提供商数据。')
    return
  }
  if (asJson) {
    console.log(JSON.stringify(data, null, 2))
    return
  }

  const providers = Array.isArray(data.providers) ? data.providers : []
  const bound = providers.filter((provider) => provider.bound)
  const unbound = providers.filter((provider) => !provider.bound)

  if (data.customized && data.default) {
    const status = data.default.available ? '' : '（当前不可用：密钥缺失）'
    console.log(`默认模型：${data.default.providerName} / ${data.default.modelName}${status}`)
  } else {
    console.log('默认模型：沿用本机默认（未自定义）')
  }
  if (Array.isArray(data.overrides) && data.overrides.length > 0) {
    for (const override of data.overrides) {
      const team = override.teamName ? `（${override.teamName}）` : ''
      console.log(
        `覆盖：${override.botName}${team} → ${override.providerName} / ${override.modelName}`
      )
    }
  }
  if (providers.length === 0) {
    console.log(data.error ? `目录读取失败：${data.error}` : '本机 PI 没有发现任何提供商。')
    return
  }

  console.log('')
  console.log(`已绑定（${bound.length}）：`)
  if (bound.length === 0) console.log('- 无')
  for (const provider of bound) {
    const key = !provider.keyRequired
      ? '无需密钥'
      : provider.keyConfigured
        ? '密钥已配置'
        : provider.available
          ? '使用本机 PI 凭据'
          : '未配置密钥'
    const selected = provider.preselected.map((model) => model.name).join('、') || '无'
    const status = provider.available ? '' : '；当前不可用'
    console.log(`- ${provider.name}（${provider.id}）：${key}；预选 ${selected}${status}`)
  }

  console.log('')
  console.log(`未绑定（${unbound.length}）：`)
  if (unbound.length === 0) console.log('- 无')
  for (const provider of unbound) {
    const key = provider.keyRequired ? '需要密钥' : '无需密钥'
    console.log(
      `- ${provider.name}（${provider.id}）：${key}；本机有 ${provider.modelCount} 个模型`
    )
  }

  if (data.error) console.log(`\n注意：${data.error}`)
}

async function main(argv) {
  const wantsHelp = argv.includes('--help') || argv.includes('-h')
  const wantsSchema = argv.includes('--schema')
  const rest = argv.filter((arg) => arg !== '--help' && arg !== '-h' && arg !== '--schema')

  const path = []
  if (rest[0] === 'provider') path.push('provider')
  if (rest[0] === 'provider' && rest[1] === 'list') path.push('list')

  if (wantsHelp || wantsSchema || rest.length === 0) {
    const commands = await describe()
    if (wantsSchema) printSchema(commands, path)
    else printHelp(commands, path)
    return 0
  }

  if (rest[0] !== 'provider' || rest[1] !== 'list') {
    throw usageError(`未知命令「${rest.join(' ')}」。用 raya --help 查看可用命令。`)
  }

  const flags = rest.slice(2)
  const unknown = flags.filter((flag) => flag !== '--json')
  if (unknown.length > 0) {
    throw usageError(`未知参数「${unknown.join(' ')}」。`)
  }

  const data = await request('provider.list', {})
  providerList(data, flags.includes('--json'))
  return 0
}

main(process.argv.slice(2))
  .then((code) => {
    process.exitCode = code
  })
  .catch((error) => {
    console.error(`错误：${error instanceof Error ? error.message : String(error)}`)
    process.exitCode = error && error.usage ? 2 : 1
  })
