/**
 * 工具结果的密钥打码层。
 *
 * 目标：即使命令把环境变量原样 echo 出来，模型、界面、会话文件和任务归档
 * 也只会看到 {{vault:NAME}}，看不到明文。
 *
 * 实现要点：
 * - 只在本进程内存保留本次会话解析过的值，15 分钟后自动过期；
 * - 覆盖原文、URL 编码、Base64、JSON 转义四种常见形态；
 * - 长的值优先替换，避免短值先吃掉长值的一部分；
 * - 图片工具的 base64 data 不参与替换，避免破坏图片内容；
 * - 打码必须发生在自定义工具 execute 返回前——SDK 的 tool_execution_end
 *   触发时，结果已经进入模型上下文。
 */

const SECRET_TTL_MS = 15 * 60_000
const MAX_SECRETS = 200
/** 太短的值打码会误伤普通文本；设置页会提示短密钥无法可靠打码。 */
const MIN_REDACT_LENGTH = 6

interface SecretRecord {
  name: string
  value: string
  variants: string[]
  expiresAt: number
}

const records = new Map<string, SecretRecord>()

function variantsFor(value: string): string[] {
  const variants = new Set<string>()
  variants.add(value)
  try {
    const encoded = encodeURIComponent(value)
    if (encoded !== value) variants.add(encoded)
  } catch {
    // 某些非法代理对无法编码；保留原文变体即可。
  }
  try {
    const base64 = Buffer.from(value, 'utf8').toString('base64')
    if (base64 !== value) variants.add(base64)
  } catch {
    // 忽略编码失败。
  }
  try {
    const json = JSON.stringify(value)
    if (json.length > 2) {
      const escaped = json.slice(1, -1)
      if (escaped !== value) variants.add(escaped)
    }
  } catch {
    // 忽略转义失败。
  }
  return Array.from(variants).filter((item) => item.length >= MIN_REDACT_LENGTH)
}

/** shell 解析成功后登记本次值，供本进程后续所有工具结果打码。 */
export function registerVaultSecrets(values: Record<string, string>): void {
  const now = Date.now()
  for (const [name, value] of Object.entries(values)) {
    if (!value || value.length < MIN_REDACT_LENGTH) continue
    if (!records.has(name) && records.size >= MAX_SECRETS) {
      const oldest = records.keys().next().value
      if (typeof oldest === 'string') records.delete(oldest)
    }
    records.set(name, {
      name,
      value,
      variants: variantsFor(value),
      expiresAt: now + SECRET_TTL_MS
    })
  }
}

function pruneExpired(now: number): void {
  for (const [name, record] of records) {
    if (record.expiresAt <= now) records.delete(name)
  }
}

/** 把文本里出现的已知密钥值替换成安全的引用标记。 */
export function redactVaultText(text: string): string {
  if (!text || records.size === 0) return text
  pruneExpired(Date.now())
  if (records.size === 0) return text

  const replacements: Array<{ token: string; name: string }> = []
  for (const record of records.values()) {
    for (const variant of record.variants) {
      replacements.push({ token: variant, name: record.name })
    }
  }
  replacements.sort((a, b) => b.token.length - a.token.length)

  let result = text
  for (const replacement of replacements) {
    if (!result.includes(replacement.token)) continue
    result = result.split(replacement.token).join(`{{vault:${replacement.name}}}`)
  }
  return result
}

function isPlainObject(value: object): boolean {
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

/**
 * 深度打码工具结果里的所有字符串。
 * `read_image` 的 content 是 { type: 'image', data: base64 }：data 原样保留。
 */
export function redactVaultValue<T>(value: T): T {
  if (records.size === 0) return value
  if (typeof value === 'string') return redactVaultText(value) as T
  if (Array.isArray(value)) return value.map((item) => redactVaultValue(item)) as T
  if (!value || typeof value !== 'object') return value
  if (!isPlainObject(value)) return value

  const source = value as Record<string, unknown>
  const result: Record<string, unknown> = {}
  const isImagePart = source.type === 'image' && typeof source.data === 'string'
  for (const [key, item] of Object.entries(source)) {
    const next = isImagePart && key === 'data' ? item : redactVaultValue(item)
    if (key === '__proto__') {
      // 防止 app 返回的 JSON 通过 __proto__ 改写新对象的原型。
      Object.defineProperty(result, key, {
        value: next,
        enumerable: true,
        configurable: true,
        writable: true
      })
      continue
    }
    result[key] = next
  }
  return result as T
}

interface ToolLike {
  execute?: unknown
}

const wrapped = new WeakSet<object>()

/**
 * 给所有自定义工具套一层结果打码。保留工具对象上的 name / label / parameters /
 * annotations 等字段，只替换 execute；异常消息同样打码。
 */
export function wrapToolsWithVaultRedaction(tools: unknown[]): unknown[] {
  return tools.map((tool) => {
    if (!tool || typeof tool !== 'object') return tool
    const record = tool as ToolLike
    if (typeof record.execute !== 'function') return tool
    if (wrapped.has(tool)) return tool
    wrapped.add(tool)
    const originalExecute = record.execute as (...args: unknown[]) => unknown
    return {
      ...(tool as Record<string, unknown>),
      execute: async (...args: unknown[]): Promise<unknown> => {
        try {
          const result = await originalExecute.apply(tool, args)
          return redactVaultValue(result)
        } catch (error) {
          if (error instanceof Error) {
            const safe = redactVaultText(error.message)
            if (safe !== error.message) {
              try {
                error.message = safe
              } catch {
                // 只读 message 时放弃改写，原样抛出。
              }
            }
          } else if (typeof error === 'string') {
            throw new Error(redactVaultText(error))
          }
          throw error
        }
      }
    }
  })
}

/** 保险库关闭 / 进程退出时释放内存中的打码字典。 */
export function clearVaultSecrets(): void {
  records.clear()
}
