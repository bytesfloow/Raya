#!/usr/bin/env node
/**
 * raya：Raya 的内置系统命令。
 *
 * 通过运行时启动的本地 RPC（命名管道）查询和管理模型提供商：
 * 绑定 / 解绑、预选模型、供应商密钥卡片、全局默认与按 bot 覆盖。
 * 管道名由 shell 工具通过 RAYA_RPC_PIPE 注入，不在命令行里传任何凭据。
 *
 * 本文件只做参数解析、help 与结果排版；业务校验与落库全部在运行时。
 */
const rpc = require('./rpc')
const format = require('./format')

const VERSION = '1.1.0'
const LONG_WAIT_MS = 32 * 60_000

const TOP_DESCRIPTION =
  '查询并管理模型提供商绑定、预选模型、默认模型和 bot 覆盖；需要密钥时在对话里弹卡填写。'

const EXIT_HELP =
  '退出码：0 成功；1 其他错误；2 用法错误；3 权限不足；4 资源不存在；5 被引用拦截；6 用户取消/卡片超时；7 状态冲突。'

const { RayaCliError, usageError, request, describe } = rpc

/* ------------------------------- 参数解析 ------------------------------- */

function suggestFlag(name, candidates) {
  const normalized = name.replace(/^-+/, '')
  let best = null
  let bestDistance = Infinity
  for (const candidate of candidates) {
    if (candidate === normalized) return null
    const distance = editDistance(normalized, candidate)
    if (distance < bestDistance) {
      bestDistance = distance
      best = candidate
    }
  }
  if (best && bestDistance <= 3) return `你是不是想用 --${best}？`
  return null
}

function editDistance(left, right) {
  const rows = right.length + 1
  const cols = left.length + 1
  const table = Array.from({ length: rows }, () => new Array(cols).fill(0))
  for (let row = 0; row < rows; row += 1) table[row][0] = row
  for (let col = 0; col < cols; col += 1) table[0][col] = col
  for (let row = 1; row < rows; row += 1) {
    for (let col = 1; col < cols; col += 1) {
      const cost = right[row - 1] === left[col - 1] ? 0 : 1
      table[row][col] = Math.min(
        table[row - 1][col] + 1,
        table[row][col - 1] + 1,
        table[row - 1][col - 1] + cost
      )
    }
  }
  return table[rows - 1][cols - 1]
}

function parseArgs(args, spec) {
  const booleans = new Set(['json', ...(spec.booleans || [])])
  const values = new Set(spec.values || [])
  const known = [...booleans, ...values]
  const flags = {}
  const positionals = []
  let literal = false

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]
    if (literal) {
      positionals.push(arg)
      continue
    }
    if (arg === '--') {
      literal = true
      continue
    }
    if (!arg.startsWith('-') || arg === '-') {
      positionals.push(arg)
      continue
    }
    if (arg.startsWith('--')) {
      const equal = arg.indexOf('=')
      const name = equal >= 0 ? arg.slice(2, equal) : arg.slice(2)
      const inline = equal >= 0 ? arg.slice(equal + 1) : undefined
      if (booleans.has(name)) {
        if (inline !== undefined) {
          throw usageError(`--${name} 不需要值。`, `用 ${spec.command} --help 查看用法。`)
        }
        flags[name] = true
        continue
      }
      if (values.has(name)) {
        let value = inline
        if (value === undefined) {
          value = args[index + 1]
          if (
            value === undefined ||
            (value.startsWith('--') && !/^--?\d/.test(value))
          ) {
            throw usageError(
              `--${name} 后面需要跟一个值。`,
              spec.example ? `示例：${spec.example}` : `用 ${spec.command} --help 查看用法。`
            )
          }
          index += 1
        }
        flags[name] = value
        continue
      }
      throw usageError(
        `未知参数「${arg}」。`,
        suggestFlag(name, known) || `用 ${spec.command} --help 查看支持的参数。`
      )
    }
    throw usageError(`未知参数「${arg}」。`, `用 ${spec.command} --help 查看用法。`)
  }

  const min = spec.minPositionals ?? 0
  const max = spec.maxPositionals ?? min
  if (positionals.length < min) {
    throw usageError(
      `缺少${spec.positionalLabel || '位置参数'}。`,
      spec.example ? `示例：${spec.example}` : `用 ${spec.command} --help 查看用法。`
    )
  }
  if (positionals.length > max) {
    throw usageError(
      `参数过多：「${positionals.slice(max).join(' ')}」。`,
      `用 ${spec.command} --help 查看用法。`
    )
  }
  return { flags, positionals }
}

function intFlag(flags, name, options = {}) {
  const raw = flags[name]
  if (raw === undefined) return undefined
  const value = Number(raw)
  const min = options.min ?? 0
  const max = options.max ?? 200
  if (!Number.isInteger(value) || value < min || value > max) {
    throw usageError(
      `--${name} 需要 ${min}–${max} 之间的整数。`,
      `示例：${options.example || `--${name} ${min}`}`
    )
  }
  return value
}

function modelSelection(flags) {
  const allModels = flags['all-models'] === true
  const raw = flags.models
  if (allModels && raw !== undefined) {
    throw usageError('--models 与 --all-models 只能选一个。')
  }
  if (allModels) return { allModels: true }
  if (typeof raw !== 'string' || !raw.trim()) {
    throw usageError(
      '请用 --models 指定至少一个模型，或用 --all-models 选择全部。',
      '先用 raya provider models <provider> 查看模型 id。'
    )
  }
  const models = raw
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean)
  if (models.length === 0) {
    throw usageError('--models 至少需要一个模型 id。', '模型 id 之间用逗号分隔。')
  }
  return { models }
}

function requireForce(flags, dryRun) {
  if (dryRun) return
  if (flags.force !== true) {
    throw usageError(
      '这是破坏性操作，必须加 --force。',
      '先加 --force 重试；只想看影响范围时用 --dry-run。'
    )
  }
}

function requiredFlag(flags, name, label, example) {
  const value = flags[name]
  if (typeof value !== 'string' || !value.trim()) {
    throw usageError(`请用 --${name} 指定${label}。`, example ? `示例：${example}` : undefined)
  }
  return value.trim()
}

/* -------------------------------- 命令表 -------------------------------- */

const COMMANDS = [
  {
    path: ['provider', 'list'],
    method: 'provider.list',
    usage: 'raya provider list [--json]',
    parse(args) {
      const { flags } = parseArgs(args, {
        command: 'raya provider list',
        booleans: [],
        values: [],
        minPositionals: 0,
        maxPositionals: 0,
        example: 'raya provider list --json'
      })
      return { json: flags.json === true, params: {} }
    },
    print: format.providerList
  },
  {
    path: ['provider', 'show'],
    method: 'provider.show',
    usage: 'raya provider show PROVIDER [--json]',
    parse(args) {
      const { flags, positionals } = parseArgs(args, {
        command: 'raya provider show',
        booleans: [],
        values: [],
        minPositionals: 1,
        maxPositionals: 1,
        positionalLabel: '供应商标识',
        example: 'raya provider show deepseek'
      })
      return { json: flags.json === true, params: { provider: positionals[0] } }
    },
    print: format.providerShow
  },
  {
    path: ['provider', 'models'],
    method: 'provider.models',
    usage:
      'raya provider models PROVIDER [--query TEXT] [--limit N] [--offset N] [--json]',
    parse(args) {
      const { flags, positionals } = parseArgs(args, {
        command: 'raya provider models',
        booleans: [],
        values: ['query', 'limit', 'offset'],
        minPositionals: 1,
        maxPositionals: 1,
        positionalLabel: '供应商标识',
        example: 'raya provider models deepseek --query reasoner'
      })
      const params = { provider: positionals[0] }
      if (typeof flags.query === 'string') params.query = flags.query
      const limit = intFlag(flags, 'limit', {
        min: 1,
        max: 200,
        example: '--limit 20'
      })
      if (limit !== undefined) params.limit = limit
      const offset = intFlag(flags, 'offset', { min: 0, max: 100000, example: '--offset 20' })
      if (offset !== undefined) params.offset = offset
      return { json: flags.json === true, params }
    },
    print: format.providerModels
  },
  {
    path: ['provider', 'bind'],
    method: 'provider.bind',
    usage: 'raya provider bind PROVIDER (--models a,b | --all-models) [--json]',
    timeout: LONG_WAIT_MS,
    parse(args) {
      const { flags, positionals } = parseArgs(args, {
        command: 'raya provider bind',
        booleans: ['all-models'],
        values: ['models'],
        minPositionals: 1,
        maxPositionals: 1,
        positionalLabel: '供应商标识',
        example: 'raya provider bind deepseek --models deepseek-chat,deepseek-reasoner'
      })
      return {
        json: flags.json === true,
        params: { provider: positionals[0], ...modelSelection(flags) }
      }
    },
    print: format.providerBind
  },
  {
    path: ['provider', 'unbind'],
    method: 'provider.unbind',
    usage: 'raya provider unbind PROVIDER --force [--dry-run] [--json]',
    parse(args) {
      const { flags, positionals } = parseArgs(args, {
        command: 'raya provider unbind',
        booleans: ['force', 'dry-run'],
        values: [],
        minPositionals: 1,
        maxPositionals: 1,
        positionalLabel: '供应商标识',
        example: 'raya provider unbind deepseek --dry-run'
      })
      const dryRun = flags['dry-run'] === true
      requireForce(flags, dryRun)
      return {
        json: flags.json === true,
        params: {
          provider: positionals[0],
          force: flags.force === true,
          dryRun
        }
      }
    },
    print: format.providerUnbind
  },
  {
    path: ['provider', 'select'],
    method: 'provider.select',
    usage: 'raya provider select PROVIDER (--models a,b | --all-models) [--json]',
    parse(args) {
      const { flags, positionals } = parseArgs(args, {
        command: 'raya provider select',
        booleans: ['all-models'],
        values: ['models'],
        minPositionals: 1,
        maxPositionals: 1,
        positionalLabel: '供应商标识',
        example: 'raya provider select deepseek --models deepseek-chat'
      })
      return {
        json: flags.json === true,
        params: { provider: positionals[0], ...modelSelection(flags) }
      }
    },
    print: format.providerSelect
  },
  {
    path: ['provider', 'key', 'set'],
    method: 'provider.keySet',
    usage: 'raya provider key set PROVIDER [--json]',
    timeout: LONG_WAIT_MS,
    parse(args) {
      const { flags, positionals } = parseArgs(args, {
        command: 'raya provider key set',
        booleans: [],
        values: [],
        minPositionals: 1,
        maxPositionals: 1,
        positionalLabel: '供应商标识',
        example: 'raya provider key set deepseek'
      })
      return { json: flags.json === true, params: { provider: positionals[0] } }
    },
    print: format.providerKey
  },
  {
    path: ['provider', 'key', 'remove'],
    method: 'provider.keyRemove',
    usage: 'raya provider key remove PROVIDER --force [--dry-run] [--json]',
    parse(args) {
      const { flags, positionals } = parseArgs(args, {
        command: 'raya provider key remove',
        booleans: ['force', 'dry-run'],
        values: [],
        minPositionals: 1,
        maxPositionals: 1,
        positionalLabel: '供应商标识',
        example: 'raya provider key remove deepseek --force'
      })
      const dryRun = flags['dry-run'] === true
      requireForce(flags, dryRun)
      return {
        json: flags.json === true,
        params: {
          provider: positionals[0],
          force: flags.force === true,
          dryRun
        }
      }
    },
    print: format.providerKeyRemove
  },
  {
    path: ['model', 'default', 'set'],
    method: 'model.defaultSet',
    usage: 'raya model default set PROVIDER --model MODEL [--json]',
    parse(args) {
      const { flags, positionals } = parseArgs(args, {
        command: 'raya model default set',
        booleans: [],
        values: ['model'],
        minPositionals: 1,
        maxPositionals: 1,
        positionalLabel: '供应商标识',
        example: 'raya model default set deepseek --model deepseek-chat'
      })
      return {
        json: flags.json === true,
        params: {
          provider: positionals[0],
          model: requiredFlag(
            flags,
            'model',
            '模型 id 或名称',
            'raya model default set deepseek --model deepseek-chat'
          )
        }
      }
    },
    print: format.modelDefault
  },
  {
    path: ['model', 'override', 'set'],
    method: 'model.overrideSet',
    usage:
      'raya model override set --bot BOT --provider PROVIDER --model MODEL [--json]',
    parse(args) {
      const { flags } = parseArgs(args, {
        command: 'raya model override set',
        booleans: [],
        values: ['bot', 'provider', 'model'],
        minPositionals: 0,
        maxPositionals: 0,
        example:
          'raya model override set --bot "研发一组/小明" --provider deepseek --model deepseek-chat'
      })
      return {
        json: flags.json === true,
        params: {
          bot: requiredFlag(
            flags,
            'bot',
            'bot 名称或 id',
            'raya model override set --bot "研发一组/小明" --provider deepseek --model deepseek-chat'
          ),
          provider: requiredFlag(flags, 'provider', '供应商标识'),
          model: requiredFlag(flags, 'model', '模型 id 或名称')
        }
      }
    },
    print: format.modelOverride
  },
  {
    path: ['model', 'override', 'clear'],
    method: 'model.overrideClear',
    usage: 'raya model override clear --bot BOT --force [--dry-run] [--json]',
    parse(args) {
      const { flags } = parseArgs(args, {
        command: 'raya model override clear',
        booleans: ['force', 'dry-run'],
        values: ['bot'],
        minPositionals: 0,
        maxPositionals: 0,
        example: 'raya model override clear --bot "研发一组/小明" --force'
      })
      const dryRun = flags['dry-run'] === true
      requireForce(flags, dryRun)
      return {
        json: flags.json === true,
        params: {
          bot: requiredFlag(
            flags,
            'bot',
            'bot 名称或 id',
            'raya model override clear --bot "研发一组/小明" --force'
          ),
          force: flags.force === true,
          dryRun
        }
      }
    },
    print: format.modelOverrideClear
  }
]

/* --------------------------------- help --------------------------------- */

const HELP = {
  'provider list': `raya provider list —— 列出模型提供商

用法：
  raya provider list [--json]

列出本机 PI 支持的全部提供商，以及绑定 / 密钥 / 预选模型状态。
示例：
  raya provider list
  raya provider list --json`,
  'provider show': `raya provider show —— 查看供应商详情

用法：
  raya provider show PROVIDER [--json]

PROVIDER 可以是 id 或唯一名称。
示例：
  raya provider show deepseek
  raya provider show DeepSeek --json`,
  'provider models': `raya provider models —— 列出供应商模型

用法：
  raya provider models PROVIDER [--query TEXT] [--limit N] [--offset N] [--json]

模型 id 用于 --models；--limit 默认 50，最大 200。
示例：
  raya provider models deepseek
  raya provider models deepseek --query reasoner --limit 20 --json`,
  'provider bind': `raya provider bind —— 绑定供应商并选择预选模型

用法：
  raya provider bind PROVIDER (--models a,b | --all-models) [--json]

需要密钥且 Raya / 本机 PI 都没有凭据时，会先在对话里弹卡片；
用户提交后才会完成绑定，取消则不做任何修改。
绑定后若还没有默认模型，会自动选第一个可用预选模型。
示例：
  raya provider bind deepseek --models deepseek-chat,deepseek-reasoner
  raya provider bind openai --all-models --json`,
  'provider unbind': `raya provider unbind —— 解除供应商绑定

用法：
  raya provider unbind PROVIDER --force [--dry-run] [--json]

会一并移除 Raya 保存的密钥；被全局默认或 bot 覆盖引用时拒绝。
示例：
  raya provider unbind deepseek --dry-run
  raya provider unbind deepseek --force`,
  'provider select': `raya provider select —— 调整预选模型

用法：
  raya provider select PROVIDER (--models a,b | --all-models) [--json]

整表替换；被默认或 bot 覆盖引用的模型不能取消。
示例：
  raya provider select deepseek --models deepseek-chat`,
  'provider key set': `raya provider key set —— 填写供应商密钥

用法：
  raya provider key set PROVIDER [--json]

在对话里弹卡片；值不会进入命令行、日志或模型上下文。
已有密钥时卡片会提示覆盖；供应商必须已绑定。
示例：
  raya provider key set deepseek`,
  'provider key remove': `raya provider key remove —— 移除供应商密钥

用法：
  raya provider key remove PROVIDER --force [--dry-run] [--json]

只移除 Raya 保存的密钥；本机 PI 凭据不受影响。
被默认或 bot 覆盖引用时拒绝。
示例：
  raya provider key remove deepseek --force`,
  'model default set': `raya model default set —— 设置默认模型

用法：
  raya model default set PROVIDER --model MODEL [--json]

模型必须已在候选池且可用。
示例：
  raya model default set deepseek --model deepseek-chat`,
  'model override set': `raya model override set —— 设置 bot 模型覆盖

用法：
  raya model override set --bot BOT --provider PROVIDER --model MODEL [--json]

BOT 可以是 id、唯一名称或「团队/名称」；重名时必须带团队。
示例：
  raya model override set --bot "研发一组/小明" --provider deepseek --model deepseek-chat`,
  'model override clear': `raya model override clear —— 清除 bot 模型覆盖

用法：
  raya model override clear --bot BOT --force [--dry-run] [--json]

示例：
  raya model override clear --bot "研发一组/小明" --force`
}

function findCommand(tokens) {
  let found = null
  for (const command of COMMANDS) {
    if (command.path.length > tokens.length) continue
    if (!command.path.every((part, index) => tokens[index] === part)) continue
    if (!found || command.path.length > found.path.length) found = command
  }
  return found
}

function printTopHelp(commands) {
  const usages =
    Array.isArray(commands) && commands.length > 0
      ? commands.map((command) => command.usage)
      : COMMANDS.map((command) => command.usage)
  const lines = ['raya —— Raya 系统命令', '', '用法：']
  for (const usage of usages) lines.push(`  ${usage}`)
  lines.push('')
  lines.push('通用：')
  lines.push('  raya --help')
  lines.push('  raya --schema')
  lines.push('  raya --version')
  lines.push('')
  lines.push('说明：')
  lines.push(`  ${TOP_DESCRIPTION}`)
  lines.push('')
  lines.push(EXIT_HELP)
  console.log(lines.join('\n'))
}

async function printCommandHelp(command) {
  const key = command.path.join(' ')
  if (HELP[key]) {
    console.log(HELP[key])
    return
  }
  const commands = await describe()
  const descriptor = commands.find((item) => item.method === command.method)
  if (descriptor) {
    console.log(`${descriptor.title}\n\n用法：\n  ${descriptor.usage}\n\n${descriptor.description}`)
    return
  }
  console.log(HELP[key] || `raya ${key}`)
}

/* ------------------------------ 错误与输出 ------------------------------ */

function printErrorDetails(error) {
  const details = error.details
  if (!details || typeof details !== 'object') return
  if (Array.isArray(details.references)) {
    for (const reference of details.references) {
      console.error(format.referenceLine(reference))
    }
  }
  if (Array.isArray(details.candidates)) {
    for (const candidate of details.candidates) {
      const team = candidate.teamName ? `${candidate.teamName} / ` : ''
      const id = candidate.id ? `（${candidate.id}）` : ''
      console.error(`- ${team}${candidate.name || candidate.id}${id}`)
    }
  }
}

function fail(error, wantsJson) {
  const normalized =
    error instanceof RayaCliError
      ? error
      : new RayaCliError(error instanceof Error ? error.message : String(error))
  if (wantsJson) {
    const payload = { error: { code: normalized.code, message: normalized.message } }
    if (normalized.hint) payload.error.hint = normalized.hint
    if (normalized.details !== undefined) payload.error.details = normalized.details
    console.error(JSON.stringify(payload, null, 2))
  } else {
    console.error(`错误：${normalized.message}`)
    if (normalized.hint) console.error(`提示：${normalized.hint}`)
    printErrorDetails(normalized)
  }
  process.exitCode = normalized.exitCode ?? 1
}

/* --------------------------------- main --------------------------------- */

async function main(argv) {
  const wantsHelp = argv.includes('--help') || argv.includes('-h')
  const wantsVersion = argv.includes('--version')
  const wantsSchema = argv.includes('--schema')
  const rest = argv.filter(
    (arg) => arg !== '--help' && arg !== '-h' && arg !== '--version' && arg !== '--schema'
  )

  if (rest[0] === 'help') {
    const command = findCommand(rest.slice(1))
    if (command) await printCommandHelp(command)
    else printTopHelp(await describe())
    return 0
  }
  if (wantsVersion) {
    console.log(`raya ${VERSION}`)
    return 0
  }

  const command = findCommand(rest)
  if (wantsSchema) {
    const commands = await describe()
    if (commands.length === 0) {
      throw new RayaCliError('无法读取命令定义：Raya 没有响应。', {
        code: 'failed',
        hint: '确认 Raya 正在运行，并从 Raya 的 shell 调用。'
      })
    }
    const payload = command
      ? commands.find((item) => item.method === command.method) ?? null
      : { commands }
    if (!payload) {
      throw new RayaCliError(`没有找到命令「${command.path.join(' ')}」的定义。`, {
        code: 'not_found'
      })
    }
    console.log(JSON.stringify(payload, null, 2))
    return 0
  }
  if (wantsHelp || rest.length === 0) {
    if (command) await printCommandHelp(command)
    else printTopHelp(await describe())
    return 0
  }
  if (!command) {
    const token = rest.find((arg) => !arg.startsWith('-')) || ''
    throw usageError(`未知命令「${token}」。`, '用 raya --help 查看可用命令。')
  }

  const parsed = command.parse(rest.slice(command.path.length))
  const data = await request(command.method, parsed.params, command.timeout)
  if (parsed.json) {
    console.log(JSON.stringify(data, null, 2))
  } else {
    console.log(command.print(data))
  }
  return 0
}

main(process.argv.slice(2))
  .then((code) => {
    process.exitCode = code
  })
  .catch((error) => {
    fail(error, process.argv.includes('--json'))
  })
