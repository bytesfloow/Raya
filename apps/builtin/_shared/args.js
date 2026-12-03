/**
 * 极简命令行解析：`--flag value` / `--flag=value` / `--flag`（布尔）。
 * 重复出现的 flag 会聚成数组，供 `--add-member a --add-member b` 这类用法。
 */

class UsageError extends Error {
  constructor(message) {
    super(message)
    this.name = 'UsageError'
    this.usage = true
  }
}

function parseArgs(argv) {
  const positional = []
  const flags = Object.create(null)
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]
    if (token === '--') {
      positional.push(...argv.slice(index + 1))
      break
    }
    if (!token.startsWith('--')) {
      positional.push(token)
      continue
    }
    const eq = token.indexOf('=')
    let name
    let value
    if (eq > 2) {
      name = token.slice(2, eq)
      value = token.slice(eq + 1)
    } else {
      name = token.slice(2)
      const next = argv[index + 1]
      if (next !== undefined && !next.startsWith('--')) {
        value = next
        index += 1
      } else {
        value = true
      }
    }
    if (name in flags) {
      flags[name] = [].concat(flags[name], value)
    } else {
      flags[name] = value
    }
  }
  return { positional, flags }
}

function text(flags, name) {
  const value = flags[name]
  if (value === undefined) return undefined
  if (Array.isArray(value)) return value[value.length - 1]
  if (value === true) throw new UsageError(`--${name} 需要一个值。`)
  return value
}

function texts(flags, name) {
  const value = flags[name]
  if (value === undefined) return []
  return [].concat(value).filter((item) => item !== true)
}

function has(flags, name) {
  return flags[name] !== undefined && flags[name] !== false
}

function required(flags, name, label) {
  const value = text(flags, name)
  if (!value) throw new UsageError(`缺少 --${name}（${label}）。`)
  return value
}

function assertKnown(flags, allowed) {
  for (const name of Object.keys(flags)) {
    if (name === 'help' || name === 'json') continue
    if (!allowed.includes(name)) {
      throw new UsageError(`不认识的参数 --${name}。可用参数：${allowed.map((item) => `--${item}`).join('、') || '无'}。`)
    }
  }
}

module.exports = { UsageError, parseArgs, text, texts, has, required, assertKnown }
