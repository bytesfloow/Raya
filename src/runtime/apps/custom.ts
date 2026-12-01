/**
 * 受控自定义应用目录与运行器。
 *
 * - 每个应用固定落在 `{appsRoot}/{appId}/`，与单次会话工作区无关；
 * - 清单固定为 `app.json`，入口必须是应用目录内的相对文件；
 * - 运行器只用参数数组启动 Node 子进程，不经过 shell；
 * - 子进程 cwd 为应用目录，环境变量使用最小白名单，不继承数据库路径、
 *   模型密钥、safeStorage 或任何 RAYA_* 特权变量；
 * - 有超时、非交互，并捕获 stdout / stderr。
 */
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { lstat, mkdir, readdir, readFile, realpath, rename, stat } from 'node:fs/promises'
import path from 'node:path'
import {
  APP_COMMAND_PATTERN,
  CUSTOM_APP_MANIFEST_FILE,
  CUSTOM_APP_MAX_PARAMETERS,
  CUSTOM_APP_PARAMETER_DESCRIPTION_LIMIT,
  OFFICIAL_RAYA_COMMAND,
  type AppBindingInput,
  type CustomAppManifest,
  type CustomAppParameterProperty,
  type CustomAppParameters
} from '../../shared/apps'

const APP_ID_PATTERN = /^[a-z][a-z0-9-]{1,63}$/
/** 参数名会被拼成 `--name`，只允许安全标识符。 */
const PARAMETER_NAME_PATTERN = /^[a-zA-Z][a-zA-Z0-9]{0,31}$/
const PARAMETER_TYPES: readonly CustomAppParameterProperty['type'][] = [
  'string',
  'number',
  'boolean',
  'array'
]
const PARAMETER_TOP_LEVEL_KEYS = ['properties', 'required']
const PARAMETER_PROPERTY_KEYS = ['type', 'description', 'enum', 'items', 'default']
const PARAMETER_ENUM_LIMIT = 20
const DEFAULT_TIMEOUT_MS = 15_000
const MAX_TIMEOUT_MS = 60_000
const MAX_OUTPUT_BYTES = 512 * 1024
/** 一次调用最多接受的 argv 项数；工具层的 schema 与运行器共用这个上限。 */
export const MAX_ARGV_ITEMS = 63
const TRASH_DIR = '.trash'

export class CustomAppError extends Error {
  constructor(
    readonly code:
      | 'invalid_app_id'
      | 'manifest_missing'
      | 'manifest_invalid'
      | 'entry_outside'
      | 'command_conflict'
      | 'manifest_changed'
      | 'parameter_invalid',
    message: string
  ) {
    super(message)
    this.name = 'CustomAppError'
  }
}

export interface ValidatedCustomApp {
  appId: string
  manifest: CustomAppManifest
  manifestHash: string
  appDir: string
  entryPath: string
  entryRelative: string
}

export interface CustomAppRunResult {
  exitCode: number
  stdout: string
  stderr: string
  timedOut: boolean
  truncated: boolean
}

export interface CustomAppRunOptions {
  signal?: AbortSignal
  timeoutMs?: number
}

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

function canonicalManifest(manifest: CustomAppManifest): string {
  // 固定字段顺序，忽略清单里的额外展示字段，保证确认前后哈希可比；
  // parameters.properties 的声明顺序有语义（决定 argv 顺序），因此原样保留。
  return JSON.stringify({
    id: manifest.id,
    name: manifest.name,
    command: manifest.command,
    description: manifest.description,
    entry: manifest.entry,
    version: manifest.version,
    ...(manifest.parameters ? { parameters: manifest.parameters } : {})
  })
}

function requireText(value: unknown, field: string, maxLength: number): string {
  const text = typeof value === 'string' ? value.trim() : ''
  if (!text) throw new CustomAppError('manifest_invalid', `清单字段「${field}」不能为空。`)
  if (text.length > maxLength) {
    throw new CustomAppError('manifest_invalid', `清单字段「${field}」过长（最多 ${maxLength} 个字符）。`)
  }
  return text
}

export function isSafeAppId(appId: string): boolean {
  return APP_ID_PATTERN.test(appId)
}

export function assertSafeAppId(appId: string): string {
  const text = (appId ?? '').trim()
  if (!isSafeAppId(text)) {
    throw new CustomAppError(
      'invalid_app_id',
      '应用 id 必须是 2–64 位小写字母、数字或短横线，且以字母开头。'
    )
  }
  return text
}

/** 入口必须是目录内相对路径；拒绝绝对路径、盘符、`..` 与反斜杠穿越。 */
function normalizeEntry(entry: string): string {
  const text = entry.trim().replace(/\\/g, '/')
  if (!text) throw new CustomAppError('manifest_invalid', '清单字段「entry」不能为空。')
  if (text.length > 160) throw new CustomAppError('manifest_invalid', '入口路径过长。')
  if (text.startsWith('/') || /^[a-zA-Z]:/.test(text) || text.includes('\0')) {
    throw new CustomAppError('entry_outside', '入口必须是应用目录内的相对路径，不能是绝对路径。')
  }
  const parts = text.split('/')
  if (parts.some((part) => part === '' || part === '.' || part === '..')) {
    throw new CustomAppError('entry_outside', '入口不能包含空段、`.` 或 `..`，也不能逃出应用目录。')
  }
  return parts.join('/')
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parameterError(message: string): never {
  throw new CustomAppError('manifest_invalid', message)
}

/** 只白名单识别 type / description / enum / items / default，其他键一律拒绝。 */
function normalizeParameterProperty(
  name: string,
  raw: unknown
): CustomAppParameterProperty {
  if (!isPlainObject(raw)) parameterError(`参数「${name}」的定义必须是 JSON 对象。`)
  for (const key of Object.keys(raw)) {
    if (!PARAMETER_PROPERTY_KEYS.includes(key)) {
      parameterError(
        `参数「${name}」不支持字段「${key}」，只支持 type、description、enum、items、default。`
      )
    }
  }
  const type = raw.type
  if (typeof type !== 'string' || !PARAMETER_TYPES.includes(type as CustomAppParameterProperty['type'])) {
    parameterError(`参数「${name}」的 type 必须是 string、number、boolean 或 array。`)
  }
  const declaredType = type as CustomAppParameterProperty['type']
  const description = typeof raw.description === 'string' ? raw.description.trim() : ''
  if (!description) parameterError(`参数「${name}」缺少 description，请写一句话说明用途。`)
  if (description.length > CUSTOM_APP_PARAMETER_DESCRIPTION_LIMIT) {
    parameterError(
      `参数「${name}」的 description 过长（${description.length} 个字符，最多 ${CUSTOM_APP_PARAMETER_DESCRIPTION_LIMIT} 个）。`
    )
  }

  let enumValues: string[] | undefined
  if (raw.enum !== undefined) {
    if (declaredType !== 'string') {
      parameterError(`参数「${name}」的 enum 只能用于 string 类型。`)
    }
    if (!Array.isArray(raw.enum) || raw.enum.length === 0) {
      parameterError(`参数「${name}」的 enum 必须是非空字符串数组。`)
    }
    if (raw.enum.length > PARAMETER_ENUM_LIMIT) {
      parameterError(`参数「${name}」的 enum 最多 ${PARAMETER_ENUM_LIMIT} 项。`)
    }
    enumValues = []
    for (const item of raw.enum) {
      if (typeof item !== 'string' || !item.trim()) {
        parameterError(`参数「${name}」的 enum 只能包含非空字符串。`)
      }
      if (enumValues.includes(item)) {
        parameterError(`参数「${name}」的 enum 有重复值「${item}」。`)
      }
      enumValues.push(item)
    }
  }

  if (raw.items !== undefined && declaredType !== 'array') {
    parameterError(`参数「${name}」的 items 只能用于 array 类型。`)
  }
  if (declaredType === 'array' && raw.items === undefined) {
    parameterError(`参数「${name}」是 array 类型，必须声明 items: { "type": "string" }。`)
  }
  if (raw.items !== undefined) {
    if (!isPlainObject(raw.items)) {
      parameterError(`参数「${name}」的 items 必须是 { "type": "string" }。`)
    }
    for (const key of Object.keys(raw.items)) {
      if (key !== 'type') {
        parameterError(`参数「${name}」的 items 不支持字段「${key}」。`)
      }
    }
    if (raw.items.type !== 'string') {
      parameterError(`参数「${name}」的 items.type 只能是 string。`)
    }
  }

  let defaultValue: string | number | boolean | undefined
  if (raw.default !== undefined) {
    const value = raw.default
    const matches =
      declaredType === 'string'
        ? typeof value === 'string'
        : declaredType === 'number'
          ? typeof value === 'number' && Number.isFinite(value)
          : declaredType === 'boolean'
            ? typeof value === 'boolean'
            : false
    if (!matches) parameterError(`参数「${name}」的 default 必须是 ${declaredType} 类型。`)
    if (enumValues && typeof value === 'string' && !enumValues.includes(value)) {
      parameterError(`参数「${name}」的 default「${value}」不在 enum 允许的取值里。`)
    }
    defaultValue = value as string | number | boolean
  }

  return {
    type: declaredType,
    description,
    ...(enumValues ? { enum: enumValues } : {}),
    ...(raw.items !== undefined ? { items: { type: 'string' as const } } : {}),
    ...(defaultValue !== undefined ? { default: defaultValue } : {})
  }
}

function normalizeParameters(raw: unknown): CustomAppParameters | undefined {
  if (raw === undefined) return undefined
  if (!isPlainObject(raw)) parameterError('parameters 必须是 JSON 对象。')
  for (const key of Object.keys(raw)) {
    if (!PARAMETER_TOP_LEVEL_KEYS.includes(key)) {
      parameterError(`parameters 只支持 properties 与 required，不接受字段「${key}」。`)
    }
  }
  if (!isPlainObject(raw.properties)) parameterError('parameters.properties 必须是 JSON 对象。')
  const entries = Object.entries(raw.properties)
  if (entries.length === 0) parameterError('parameters.properties 至少要声明 1 个参数。')
  if (entries.length > CUSTOM_APP_MAX_PARAMETERS) {
    parameterError(
      `parameters 最多声明 ${CUSTOM_APP_MAX_PARAMETERS} 个参数，当前是 ${entries.length} 个。`
    )
  }
  const properties: Record<string, CustomAppParameterProperty> = {}
  for (const [name, value] of entries) {
    if (!PARAMETER_NAME_PATTERN.test(name)) {
      parameterError(
        `参数名「${name}」不合法：必须是 1–32 位字母或数字、以字母开头（会被拼成 --${name} 传给应用）。`
      )
    }
    properties[name] = normalizeParameterProperty(name, value)
  }

  let required: string[] | undefined
  if (raw.required !== undefined) {
    if (!Array.isArray(raw.required)) parameterError('parameters.required 必须是字符串数组。')
    required = []
    for (const item of raw.required) {
      if (typeof item !== 'string' || !item) {
        parameterError('parameters.required 只能包含非空字符串。')
      }
      if (required.includes(item)) parameterError(`parameters.required 重复列出「${item}」。`)
      if (!Object.prototype.hasOwnProperty.call(properties, item)) {
        parameterError(`parameters.required 里的「${item}」没有在 properties 中声明。`)
      }
      required.push(item)
    }
    if (required.length === 0) required = undefined
  }

  return { properties, ...(required ? { required } : {}) }
}

export function normalizeManifest(appId: string, raw: unknown): CustomAppManifest {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new CustomAppError('manifest_invalid', '应用清单必须是 JSON 对象。')
  }
  const record = raw as Record<string, unknown>
  const id = requireText(record.id, 'id', 64)
  if (id !== appId) {
    throw new CustomAppError('manifest_invalid', `清单 id「${id}」必须与目录名「${appId}」一致。`)
  }
  const command = requireText(record.command, 'command', 32)
  if (!APP_COMMAND_PATTERN.test(command)) {
    throw new CustomAppError(
      'manifest_invalid',
      'command 必须是 2–32 位小写字母、数字或短横线，且以字母开头。'
    )
  }
  if (command === OFFICIAL_RAYA_COMMAND) {
    throw new CustomAppError('manifest_invalid', 'raya 是官方内置命令名，自定义应用不能占用。')
  }
  if (/[\\/]/.test(command) || command.includes('..')) {
    throw new CustomAppError('manifest_invalid', 'command 不能是路径形式。')
  }
  const updatedAt =
    typeof record.updatedAt === 'string' && record.updatedAt.trim()
      ? record.updatedAt.trim().slice(0, 80)
      : undefined
  const versionRaw =
    typeof record.version === 'string' && record.version.trim() ? record.version.trim() : ''
  if (!versionRaw && !updatedAt) {
    throw new CustomAppError('manifest_invalid', '清单字段「version」或「updatedAt」至少提供一个。')
  }
  const manifest: CustomAppManifest = {
    id,
    name: requireText(record.name, 'name', 60),
    command,
    description: requireText(record.description, 'description', 200),
    entry: normalizeEntry(requireText(record.entry, 'entry', 160)),
    // 只写 updatedAt 时用它作为稳定版本号，避免应用登记出现空版本。
    version: versionRaw || updatedAt!.slice(0, 40)
  }
  if (updatedAt) manifest.updatedAt = updatedAt
  const parameters = normalizeParameters(record.parameters)
  if (parameters) manifest.parameters = parameters
  return manifest
}

function describeValue(value: unknown): string {
  if (value === null) return 'null'
  if (Array.isArray(value)) return 'array'
  return typeof value
}

/**
 * 把模型给的参数对象翻译成入口脚本收到的 argv 片段。
 *
 * 入口脚本的契约是 `--flag value`：
 * - boolean：true → `['--name']`；false 或省略 → 不传；
 * - string / number：`['--name', String(value)]`；
 * - array：每个元素一组 `['--name', element]`；
 * - 按 properties 的声明顺序输出，同一输入的 argv 恒定；
 * - 未声明的键或类型不符直接报错，不做隐式转换。
 */
export function buildArgsFromParameters(
  manifest: CustomAppManifest,
  input: Record<string, unknown>
): string[] {
  const parameters = manifest.parameters
  if (!parameters) {
    throw new CustomAppError(
      'parameter_invalid',
      '应用清单没有声明 parameters，不能按参数生成 argv。'
    )
  }
  if (!isPlainObject(input)) {
    throw new CustomAppError('parameter_invalid', '参数输入必须是 JSON 对象。')
  }
  const properties = parameters.properties
  for (const name of Object.keys(input)) {
    if (!Object.prototype.hasOwnProperty.call(properties, name)) {
      throw new CustomAppError(
        'parameter_invalid',
        `参数「${name}」没有在应用清单里声明；可用参数：${Object.keys(properties).join('、')}。`
      )
    }
  }

  const args: string[] = []
  for (const [name, property] of Object.entries(properties)) {
    const value = input[name]
    if (value === undefined) continue
    const flag = `--${name}`
    if (property.type === 'boolean') {
      if (typeof value !== 'boolean') {
        throw new CustomAppError(
          'parameter_invalid',
          `参数「${name}」期望 boolean，实际是 ${describeValue(value)}。`
        )
      }
      if (value) args.push(flag)
      continue
    }
    if (property.type === 'array') {
      if (!Array.isArray(value)) {
        throw new CustomAppError(
          'parameter_invalid',
          `参数「${name}」期望 string 数组，实际是 ${describeValue(value)}。`
        )
      }
      for (const item of value) {
        if (typeof item !== 'string') {
          throw new CustomAppError(
            'parameter_invalid',
            `参数「${name}」期望 string 数组，元素实际是 ${describeValue(item)}。`
          )
        }
        args.push(flag, item)
      }
      continue
    }
    if (property.type === 'number') {
      if (typeof value !== 'number' || !Number.isFinite(value)) {
        throw new CustomAppError(
          'parameter_invalid',
          `参数「${name}」期望 number，实际是 ${describeValue(value)}。`
        )
      }
      args.push(flag, String(value))
      continue
    }
    if (typeof value !== 'string') {
      throw new CustomAppError(
        'parameter_invalid',
        `参数「${name}」期望 string，实际是 ${describeValue(value)}。`
      )
    }
    args.push(flag, value)
  }
  return args
}

export class CustomAppService {
  readonly appsRoot: string

  constructor(appsRoot: string) {
    this.appsRoot = path.resolve(appsRoot)
  }

  appDir(appId: string): string {
    return path.join(this.appsRoot, assertSafeAppId(appId))
  }

  manifestPath(appId: string): string {
    return path.join(this.appDir(appId), CUSTOM_APP_MANIFEST_FILE)
  }

  async ensureRoot(): Promise<void> {
    await mkdir(this.appsRoot, { recursive: true })
  }

  async readManifest(appId: string): Promise<CustomAppManifest> {
    const safeId = assertSafeAppId(appId)
    let raw: string
    try {
      raw = await readFile(this.manifestPath(safeId), 'utf8')
    } catch {
      throw new CustomAppError(
        'manifest_missing',
        `应用目录 ${safeId} 中缺少 ${CUSTOM_APP_MANIFEST_FILE}，请先写清单。`
      )
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(raw) as unknown
    } catch {
      throw new CustomAppError('manifest_invalid', `应用 ${safeId} 的 ${CUSTOM_APP_MANIFEST_FILE} 不是合法 JSON。`)
    }
    return normalizeManifest(safeId, parsed)
  }

  async validate(appId: string): Promise<ValidatedCustomApp> {
    const safeId = assertSafeAppId(appId)
    const appDir = this.appDir(safeId)
    let realDir: string
    try {
      realDir = await realpath(appDir)
    } catch {
      throw new CustomAppError('manifest_missing', `受控目录中不存在应用「${safeId}」。`)
    }
    const manifest = await this.readManifest(safeId)
    const entryPath = path.resolve(realDir, manifest.entry)
    if (!isInside(realDir, entryPath)) {
      throw new CustomAppError('entry_outside', '入口路径逃出了应用目录，已拒绝。')
    }
    let realEntry: string
    try {
      realEntry = await realpath(entryPath)
    } catch {
      throw new CustomAppError('manifest_invalid', `入口脚本不存在：${manifest.entry}`)
    }
    if (!isInside(realDir, realEntry)) {
      throw new CustomAppError('entry_outside', '入口脚本经链接指向应用目录之外，已拒绝。')
    }
    const info = await lstat(realEntry)
    if (!info.isFile()) {
      throw new CustomAppError('manifest_invalid', '入口必须是应用目录中的普通文件。')
    }
    return {
      appId: safeId,
      manifest,
      manifestHash: sha256(canonicalManifest(manifest)),
      appDir: realDir,
      entryPath: realEntry,
      entryRelative: manifest.entry
    }
  }

  async buildBindingInput(appId: string): Promise<AppBindingInput> {
    const validated = await this.validate(appId)
    return {
      appId: validated.appId,
      manifest: validated.manifest,
      manifestHash: validated.manifestHash
    }
  }

  /** 确认时再次校验；目录内容在确认前变化则安全失败。 */
  async assertUnchanged(input: AppBindingInput): Promise<ValidatedCustomApp> {
    const validated = await this.validate(input.appId)
    if (validated.manifestHash !== input.manifestHash) {
      throw new CustomAppError(
        'manifest_changed',
        '应用目录在确认前发生了变化，请重新检查清单后再次发起绑定。'
      )
    }
    return validated
  }

  /** 应用开发 bot 自测时可以按 command 找到尚未登记到 apps 表的清单。 */
  async findByCommand(command: string): Promise<ValidatedCustomApp | null> {
    const target = (command ?? '').trim()
    if (!target) return null
    let entries: string[]
    try {
      entries = await readdir(this.appsRoot)
    } catch {
      return null
    }
    const matches: ValidatedCustomApp[] = []
    for (const name of entries) {
      if (name.startsWith('.') || !isSafeAppId(name)) continue
      try {
        const validated = await this.validate(name)
        if (validated.manifest.command === target) matches.push(validated)
      } catch {
        // 开发中的半成品目录不应影响其他应用；绑定与运行时会给出明确错误。
      }
    }
    if (matches.length === 0) return null
    if (matches.length > 1) {
      throw new CustomAppError(
        'command_conflict',
        `受控目录中有多个应用的 command 都是「${target}」，请先改成唯一命令名。`
      )
    }
    return matches[0]
  }

  async run(
    app: ValidatedCustomApp | string,
    args: string[],
    options: CustomAppRunOptions = {}
  ): Promise<CustomAppRunResult> {
    const validated = typeof app === 'string' ? await this.validate(app) : app
    const runArgs = args.map((value) => String(value))
    if (runArgs.length > MAX_ARGV_ITEMS) {
      return {
        exitCode: 2,
        stdout: '',
        stderr: `自定义应用参数过多，最多 ${MAX_ARGV_ITEMS} 个参数。\n`,
        timedOut: false,
        truncated: false
      }
    }
    const timeoutMs = Math.min(
      MAX_TIMEOUT_MS,
      Math.max(100, Math.floor(options.timeoutMs ?? DEFAULT_TIMEOUT_MS))
    )
    return new Promise<CustomAppRunResult>((resolve) => {
      const child = spawn(process.execPath, [validated.entryPath, ...runArgs], {
        cwd: validated.appDir,
        env: buildSanitizedEnv(validated.manifest),
        shell: false,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe']
      })
      let stdout: Buffer<ArrayBufferLike> = Buffer.alloc(0)
      let stderr: Buffer<ArrayBufferLike> = Buffer.alloc(0)
      let truncated = false
      let timedOut = false
      let settled = false
      let timer: NodeJS.Timeout | null = null

      const append = (
        current: Buffer<ArrayBufferLike>,
        chunk: Buffer<ArrayBufferLike>
      ): Buffer<ArrayBufferLike> => {
        if (current.length >= MAX_OUTPUT_BYTES) {
          truncated = true
          return current
        }
        const next = Buffer.concat([current, chunk])
        if (next.length > MAX_OUTPUT_BYTES) {
          truncated = true
          return next.subarray(0, MAX_OUTPUT_BYTES)
        }
        return next
      }

      const finish = (exitCode: number, extraStderr?: string): void => {
        if (settled) return
        settled = true
        if (timer) clearTimeout(timer)
        options.signal?.removeEventListener('abort', onAbort)
        const finalStderr = extraStderr
          ? Buffer.concat([stderr, Buffer.from(extraStderr, 'utf8')]).subarray(0, MAX_OUTPUT_BYTES)
          : stderr
        resolve({
          exitCode,
          stdout: stdout.toString('utf8'),
          stderr: finalStderr.toString('utf8'),
          timedOut,
          truncated
        })
      }

      const onAbort = (): void => {
        child.kill()
        finish(5, '\n命令已取消，数据未修改。\n')
      }
      options.signal?.addEventListener('abort', onAbort, { once: true })
      if (options.signal?.aborted) {
        onAbort()
        return
      }

      child.stdout?.on('data', (chunk: Buffer) => {
        stdout = append(stdout, chunk)
      })
      child.stderr?.on('data', (chunk: Buffer) => {
        stderr = append(stderr, chunk)
      })
      child.on('error', (error) => {
        finish(1, `无法启动自定义应用：${error.message}\n`)
      })
      child.on('close', (code) => {
        finish(code ?? 1)
      })
      timer = setTimeout(() => {
        timedOut = true
        child.kill()
        finish(1, `\n自定义应用执行超时（${timeoutMs} ms），已终止。\n`)
      }, timeoutMs)
      timer.unref?.()
    })
  }

  /** 删除应用时把目录移入不可执行的回收位置；只移动受控目录内的应用目录。 */
  async moveToTrash(appId: string): Promise<void> {
    const safeId = assertSafeAppId(appId)
    const source = this.appDir(safeId)
    try {
      const info = await stat(source)
      if (!info.isDirectory()) return
    } catch {
      return
    }
    const trashRoot = path.join(this.appsRoot, TRASH_DIR)
    await mkdir(trashRoot, { recursive: true })
    const target = path.join(trashRoot, `${safeId}-${Date.now()}`)
    if (!isInside(trashRoot, target)) {
      throw new CustomAppError('entry_outside', '回收位置不在受控目录内，已拒绝移动。')
    }
    await rename(source, target)
  }
}

function isInside(root: string, target: string): boolean {
  const relative = path.relative(root, target)
  if (!relative) return true
  return !relative.startsWith('..') && !path.isAbsolute(relative)
}

function buildSanitizedEnv(manifest: CustomAppManifest): NodeJS.ProcessEnv {
  const allow = [
    'PATH',
    'Path',
    'PATHEXT',
    'SystemRoot',
    'SYSTEMROOT',
    'WINDIR',
    'COMSPEC',
    'TEMP',
    'TMP',
    'HOME',
    'USERPROFILE',
    'LANG',
    'LC_ALL',
    'PROCESSOR_ARCHITECTURE',
    'NUMBER_OF_PROCESSORS'
  ]
  const env: NodeJS.ProcessEnv = {}
  for (const name of allow) {
    const value = process.env[name]
    if (value !== undefined) env[name] = value
  }
  env.NODE_ENV = 'production'
  env.ELECTRON_RUN_AS_NODE = '1'
  env.RAYA_APP_ID = manifest.id
  env.RAYA_APP_COMMAND = manifest.command
  return env
}

export function manifestHashOf(manifest: CustomAppManifest): string {
  return sha256(canonicalManifest(manifest))
}