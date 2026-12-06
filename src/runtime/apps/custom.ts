/**
 * 受控工具包目录与命令入口生成。
 *
 * - 工具包就是普通 CLI 程序：`{appsRoot}/{appId}/app.json` 加一个入口文件；
 * - 目录即事实：扫描到合法清单就登记进 apps 表，删掉目录就等于卸载；
 * - 每个工具包在 bin 目录生成一个 `{command}.cmd` 包一层解释器，agent 在 shell 里
 *   直接按命令名调用，不需要写脚本路径；
 * - 命令名全局唯一：工具包之间、以及与系统已有命令冲突时都会拒绝登记。
 */
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { lstat, mkdir, readdir, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import {
  APP_COMMAND_PATTERN,
  BUILTIN_APP_ENTRY_PREFIX,
  CUSTOM_APP_ENTRY_PREFIX,
  CUSTOM_APP_MANIFEST_FILE,
  CUSTOM_APP_RUNTIMES,
  isReservedCommand,
  type CreateAppInput,
  type CustomAppManifest,
  type CustomAppRuntime
} from '../../shared/apps'
import type { OrganizationRepository } from '../../persistence'

const APP_ID_PATTERN = /^[a-z][a-z0-9-]{1,63}$/
const MAX_USAGE_LENGTH = 200
const MAX_GUIDE_PATH_LENGTH = 160
const TRASH_DIR = '.trash'

/** 这些命令名会劫持系统或 Raya 自己的工具，一律不允许登记。 */
const RESERVED_COMMANDS = new Set([
  'raya',
  'node',
  'nodejs',
  'npm',
  'npx',
  'pnpm',
  'yarn',
  'git',
  'python',
  'python3',
  'py',
  'powershell',
  'pwsh',
  'cmd',
  'bash',
  'sh',
  'wsl',
  'curl',
  'where',
  'findstr',
  'taskkill',
  'electron',
  'whoami',
  'set',
  'echo',
  'cd',
  'dir',
  'copy',
  'del',
  'move',
  'start'
])

export class CustomAppError extends Error {
  constructor(
    readonly code:
      | 'invalid_app_id'
      | 'manifest_missing'
      | 'manifest_invalid'
      | 'entry_outside'
      | 'command_conflict'
      | 'command_reserved',
    message: string
  ) {
    super(message)
    this.name = 'CustomAppError'
  }
}

export type AppSource = 'user' | 'builtin'

export interface ScannedApp {
  appId: string
  source: AppSource
  appDir: string
  manifest: CustomAppManifest
  entryPath: string
  /** 已解析的使用指南入口文档绝对路径；未声明或文件无效时为空。 */
  guideFile?: string
  manifestHash: string
}

export interface AppScanResult {
  apps: ScannedApp[]
  problems: Array<{ appId: string; message: string }>
  /** 成功读到的目录数；两个都读不到时不做任何删除，避免把登记一起清空。 */
  readableRoots: number
  /** 内置目录是否可读；只有可读时才能清掉安装包里已不存在的内置登记。 */
  readableBuiltin: boolean
}

export interface AppSyncResult {
  apps: number
  changed: boolean
}

export interface AppRoots {
  /** 用户创建的工具包，可写；删除时移入回收目录。 */
  userRoot: string
  /** 随程序分发的内置工具包，可能只读；用户不能删除。 */
  builtinRoot: string
  /** 汇总两源的命令入口，必须在可写位置。 */
  binRoot: string
}

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

function canonicalManifest(manifest: CustomAppManifest): string {
  return JSON.stringify({
    id: manifest.id,
    name: manifest.name,
    command: manifest.command,
    description: manifest.description,
    runtime: manifest.runtime,
    entry: manifest.entry,
    version: manifest.version,
    usage: manifest.usage ?? '',
    guide: manifest.guide ?? '',
    updatedAt: manifest.updatedAt ?? ''
  })
}

export function manifestHashOf(manifest: CustomAppManifest): string {
  return sha256(canonicalManifest(manifest))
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
      '工具包 id 必须是 2–64 位小写字母、数字或短横线，且以字母开头。'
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
    throw new CustomAppError('entry_outside', '入口必须是工具包目录内的相对路径，不能是绝对路径。')
  }
  const parts = text.split('/')
  if (parts.some((part) => part === '' || part === '.' || part === '..')) {
    throw new CustomAppError('entry_outside', '入口不能包含空段、`.` 或 `..`，也不能逃出工具包目录。')
  }
  return parts.join('/')
}

function normalizeRuntime(raw: unknown): CustomAppRuntime {
  if (raw === undefined) return 'node'
  if (typeof raw === 'string' && CUSTOM_APP_RUNTIMES.includes(raw as CustomAppRuntime)) {
    return raw as CustomAppRuntime
  }
  throw new CustomAppError(
    'manifest_invalid',
    `清单字段「runtime」只能是 ${CUSTOM_APP_RUNTIMES.join(' / ')}。`
  )
}

export function normalizeManifest(
  appId: string,
  raw: unknown,
  options: { allowReservedCommand?: boolean } = {}
): CustomAppManifest {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new CustomAppError('manifest_invalid', '工具包清单必须是 JSON 对象。')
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
      'command 必须是 2–32 位小写字母、数字、下划线或短横线，且以字母开头。'
    )
  }
  if (isReservedCommand(command) && !options.allowReservedCommand) {
    throw new CustomAppError(
      'manifest_invalid',
      'raya 与 raya-* 是系统命令保留名，只有内置工具包可以使用。'
    )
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
  const usageRaw = typeof record.usage === 'string' ? record.usage.trim() : ''
  if (usageRaw.length > MAX_USAGE_LENGTH) {
    throw new CustomAppError('manifest_invalid', `清单字段「usage」过长（最多 ${MAX_USAGE_LENGTH} 个字符）。`)
  }
  // guide 只是辅助文档：路径是否可用在 validate 时软校验，不阻塞工具包登记。
  const guideRaw = typeof record.guide === 'string' ? record.guide.trim() : ''
  const manifest: CustomAppManifest = {
    id,
    name: requireText(record.name, 'name', 60),
    command,
    description: requireText(record.description, 'description', 200),
    runtime: normalizeRuntime(record.runtime),
    entry: normalizeEntry(requireText(record.entry, 'entry', 160)),
    version: versionRaw || updatedAt!.slice(0, 40)
  }
  if (usageRaw) manifest.usage = usageRaw
  if (guideRaw) manifest.guide = guideRaw
  if (updatedAt) manifest.updatedAt = updatedAt
  return manifest
}

function isInside(root: string, target: string): boolean {
  const relative = path.relative(root, target)
  if (!relative) return true
  return !relative.startsWith('..') && !path.isAbsolute(relative)
}

/**
 * 解析 app.json 里的 guide：必须是目录内的 Markdown 相对路径。
 * 指南是辅助文档，任何问题都只记警告并返回空，不阻塞工具包登记。
 */
async function resolveGuideFile(
  appDir: string,
  guide: string | undefined,
  appId: string
): Promise<string | undefined> {
  if (!guide) return undefined
  const reject = (reason: string): undefined => {
    console.warn(`[raya:toolkits] 工具包 ${appId} 的 guide 已忽略：${reason}`)
    return undefined
  }

  const text = guide.trim().replace(/\\/g, '/')
  if (!text) return undefined
  if (text.length > MAX_GUIDE_PATH_LENGTH) {
    return reject(`路径过长（最多 ${MAX_GUIDE_PATH_LENGTH} 个字符）。`)
  }
  if (text.startsWith('/') || /^[a-zA-Z]:/.test(text) || text.includes('\0')) {
    return reject('必须是工具包目录内的相对路径。')
  }
  const parts = text.split('/')
  if (parts.some((part) => part === '' || part === '.' || part === '..')) {
    return reject('路径不能包含空段、`.` 或 `..`。')
  }
  if (!text.toLowerCase().endsWith('.md')) {
    return reject('入口文档必须是 Markdown 文件（.md）。')
  }

  const candidate = path.resolve(appDir, ...parts)
  if (!isInside(appDir, candidate)) return reject('路径逃出了工具包目录。')
  let real: string
  try {
    real = await realpath(candidate)
  } catch {
    return reject(`文件不存在：${text}`)
  }
  if (!isInside(appDir, real)) return reject('文件经链接指向工具包目录之外。')
  const info = await lstat(real).catch(() => null)
  if (!info?.isFile()) return reject(`不是普通文件：${text}`)
  return real
}

/** cmd 里 `%` 会被当成变量展开，路径里的百分号要写成两个。 */
function escapeCmdPath(target: string): string {
  return target.replace(/%/g, '%%')
}

function shimContent(app: ScannedApp, electronPath: string): string {
  const entry = escapeCmdPath(app.entryPath)
  const lines = ['@echo off', 'setlocal']
  if (app.manifest.runtime === 'node') {
    lines.push('set "ELECTRON_RUN_AS_NODE=1"', `"${escapeCmdPath(electronPath)}" "${entry}" %*`)
  } else if (app.manifest.runtime === 'python') {
    lines.push(`python "${entry}" %*`)
  } else {
    lines.push(`"${entry}" %*`)
  }
  return lines.join('\r\n') + '\r\n'
}

export class CustomAppService {
  readonly userRoot: string
  readonly builtinRoot: string
  readonly binRoot: string
  private scanned = new Map<string, ScannedApp>()
  private byCommand = new Map<string, ScannedApp>()
  private systemCommandCache = new Map<string, boolean>()
  private lastProblems: Array<{ appId: string; message: string }> = []

  constructor(roots: AppRoots) {
    this.userRoot = path.resolve(roots.userRoot)
    this.builtinRoot = path.resolve(roots.builtinRoot)
    this.binRoot = path.resolve(roots.binRoot)
  }

  async ensureRoots(): Promise<void> {
    await mkdir(this.userRoot, { recursive: true })
    await mkdir(this.binRoot, { recursive: true })
  }

  appDir(appId: string, source: AppSource = 'user'): string {
    const root = source === 'user' ? this.userRoot : this.builtinRoot
    return path.join(root, assertSafeAppId(appId))
  }

  manifestPath(appId: string, source: AppSource = 'user'): string {
    return path.join(this.appDir(appId, source), CUSTOM_APP_MANIFEST_FILE)
  }

  getProblems(): Array<{ appId: string; message: string }> {
    return this.lastProblems.map((item) => ({ ...item }))
  }

  list(): ScannedApp[] {
    return Array.from(this.scanned.values())
  }

  lookup(ref: string): ScannedApp | null {
    const text = (ref ?? '').trim()
    if (!text) return null
    return this.scanned.get(text) ?? this.byCommand.get(text) ?? null
  }

  async readManifest(appId: string, source: AppSource = 'user'): Promise<CustomAppManifest> {
    const safeId = assertSafeAppId(appId)
    let raw: string
    try {
      raw = await readFile(this.manifestPath(safeId, source), 'utf8')
    } catch {
      throw new CustomAppError(
        'manifest_missing',
        `工具包目录 ${safeId} 中缺少 ${CUSTOM_APP_MANIFEST_FILE}，请先写清单。`
      )
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(raw) as unknown
    } catch {
      throw new CustomAppError('manifest_invalid', `工具包 ${safeId} 的 ${CUSTOM_APP_MANIFEST_FILE} 不是合法 JSON。`)
    }
    return normalizeManifest(safeId, parsed, { allowReservedCommand: source === 'builtin' })
  }

  /** 校验单个工具包目录：清单可读、入口在目录内且存在；guide 可选且只做软校验。 */
  async validate(appId: string, source: AppSource = 'user'): Promise<ScannedApp> {
    const safeId = assertSafeAppId(appId)
    const appDir = this.appDir(safeId, source)
    let realDir: string
    try {
      realDir = await realpath(appDir)
    } catch {
      throw new CustomAppError('manifest_missing', `工具包目录中不存在工具包「${safeId}」。`)
    }
    const manifest = await this.readManifest(safeId, source)
    const entryPath = path.resolve(realDir, manifest.entry)
    if (!isInside(realDir, entryPath)) {
      throw new CustomAppError('entry_outside', '入口路径逃出了工具包目录，已拒绝。')
    }
    let realEntry: string
    try {
      realEntry = await realpath(entryPath)
    } catch {
      throw new CustomAppError('manifest_invalid', `入口文件不存在：${manifest.entry}`)
    }
    if (!isInside(realDir, realEntry)) {
      throw new CustomAppError('entry_outside', '入口文件经链接指向工具包目录之外，已拒绝。')
    }
    const info = await lstat(realEntry)
    if (!info.isFile()) {
      throw new CustomAppError('manifest_invalid', '入口必须是工具包目录中的普通文件。')
    }
    // 内置工具包目录对文件工具是受保护的，指南无法用 read_file 读取；内置指南走 skills/builtin。
    const guideFile =
      source === 'user' ? await resolveGuideFile(realDir, manifest.guide, safeId) : undefined
    return {
      appId: safeId,
      source,
      appDir: realDir,
      manifest,
      entryPath: realEntry,
      guideFile,
      manifestHash: manifestHashOf(manifest)
    }
  }

  /** 扫描两源目录；内置工具包优先，同一 appId / 命令名都以先扫到的为准。 */
  async scan(): Promise<AppScanResult> {
    const apps: ScannedApp[] = []
    const problems: Array<{ appId: string; message: string }> = []
    const seenApps = new Set<string>()
    const takenCommands = new Map<string, string>()
    let readableRoots = 0
    let readableBuiltin = false

    for (const source of ['builtin', 'user'] as const) {
      const root = source === 'user' ? this.userRoot : this.builtinRoot
      let entries: string[]
      try {
        entries = await readdir(root)
        readableRoots += 1
        if (source === 'builtin') readableBuiltin = true
      } catch {
        continue
      }
      entries.sort()
      for (const name of entries) {
        if (name.startsWith('.') || !isSafeAppId(name)) continue
        if (seenApps.has(name)) {
          problems.push({
            appId: name,
            message: source === 'user'
              ? '同名工具包已由内置工具包占用，用户目录里的这一份被忽略。'
              : '同名工具包同时出现在内置目录与用户目录，已使用内置目录的版本。'
          })
          continue
        }
        // 目录存在即遮蔽同名工具包，即使它自己的清单有问题。
        seenApps.add(name)
        let app: ScannedApp
        try {
          app = await this.validate(name, source)
        } catch (error) {
          problems.push({
            appId: name,
            message: error instanceof Error ? error.message : String(error)
          })
          continue
        }
        const command = app.manifest.command
        if (source === 'user' && (RESERVED_COMMANDS.has(command) || isReservedCommand(command))) {
          problems.push({ appId: name, message: `命令名「${command}」是保留命令，已被拒绝登记。` })
          continue
        }
        // 内置工具包使用 raya / raya-* 这类保留名是设计的一部分：bin 目录在 PATH 最前面，
        // 由它接管这些名字；用户工具包仍然拒绝与系统命令重名。
        if (source === 'user' && (await this.commandExistsOnSystem(command))) {
          problems.push({
            appId: name,
            message: `命令名「${command}」与系统已有命令重名，会被 shell 优先解析到系统命令，已拒绝登记。`
          })
          continue
        }
        const owner = takenCommands.get(command)
        if (owner) {
          problems.push({
            appId: name,
            message: `命令名「${command}」已被工具包「${owner}」占用，已拒绝登记。`
          })
          continue
        }
        takenCommands.set(command, name)
        apps.push(app)
      }
    }

    this.scanned = new Map(apps.map((app) => [app.appId, app]))
    this.byCommand = new Map(apps.map((app) => [app.manifest.command, app]))
    this.lastProblems = problems
    for (const problem of problems) {
      console.warn(`[raya:toolkits] 跳过工具包 ${problem.appId}：${problem.message}`)
    }
    return { apps, problems, readableRoots, readableBuiltin }
  }

  /**
   * 扫描后把结果同步进 apps 表，并重建命令入口。
   * 目录消失的自定义工具包会从表里移除（连同开通关系）；内置目录可读时，
   * 安装包里已不存在的内置工具包也会被清理，避免旧系统命令留在提示词里。
   */
  async sync(repo: OrganizationRepository): Promise<AppSyncResult> {
    const { apps, readableRoots, readableBuiltin } = await this.scan()
    let changed = false
    for (const app of apps) {
      const existing = repo.getApp(app.appId)
      const input: CreateAppInput = {
        id: app.appId,
        command: app.manifest.command,
        name: app.manifest.name,
        description: app.manifest.description,
        kind: app.source === 'builtin' ? 'builtin' : 'custom',
        entry:
          app.source === 'builtin'
            ? `${BUILTIN_APP_ENTRY_PREFIX}${app.appId}`
            : `${CUSTOM_APP_ENTRY_PREFIX}${app.appId}`,
        version: app.manifest.version
      }
      if (
        existing &&
        existing.command === input.command &&
        existing.name === input.name &&
        existing.description === input.description &&
        existing.entry === input.entry &&
        existing.version === input.version &&
        existing.status === 'active'
      ) {
        continue
      }
      try {
        repo.upsertApp(input)
        changed = true
      } catch (error) {
        console.warn(
          `[raya:toolkits] 登记工具包 ${app.appId} 失败：${error instanceof Error ? error.message : String(error)}`
        )
      }
    }
    for (const record of repo.listApps()) {
      if (readableRoots === 0) break
      if (this.scanned.has(record.id)) continue
      try {
        if (record.kind === 'custom') {
          repo.deleteApp(record.id)
          changed = true
          console.log(`[raya:toolkits] 工具包目录已不存在，移除登记 ${record.id}`)
        } else if (readableBuiltin && repo.removeStaleBuiltinApp(record.id)) {
          changed = true
          console.log(`[raya:toolkits] 内置工具包已从安装包移除，清理登记 ${record.id}`)
        }
      } catch (error) {
        console.warn(
          `[raya:toolkits] 移除失效工具包 ${record.id} 失败：${error instanceof Error ? error.message : String(error)}`
        )
      }
    }
    await this.rebuildBin(apps)
    return { apps: apps.length, changed }
  }

  /** 重建 bin 目录：先清掉旧的命令文件，再按当前扫描结果生成。 */
  private async rebuildBin(apps: ScannedApp[]): Promise<void> {
    await mkdir(this.binRoot, { recursive: true })
    let existing: string[] = []
    try {
      existing = await readdir(this.binRoot)
    } catch {
      existing = []
    }
    for (const name of existing) {
      if (!name.toLowerCase().endsWith('.cmd')) continue
      await rm(path.join(this.binRoot, name), { force: true }).catch(() => undefined)
    }
    const electronPath = process.execPath
    for (const app of apps) {
      const target = path.join(this.binRoot, `${app.manifest.command}.cmd`)
      await writeFile(target, shimContent(app, electronPath), 'utf8')
    }
  }

  /** 删除用户目录里的工具包：移入回收目录，等待下一次 sync 移除登记。 */
  async moveToTrash(appId: string): Promise<boolean> {
    const safeId = assertSafeAppId(appId)
    const app = this.scanned.get(safeId)
    if (app?.source === 'builtin') {
      throw new CustomAppError('entry_outside', '内置工具包随安装包提供，不能在设置页删除。')
    }
    const source = path.join(this.userRoot, safeId)
    try {
      const info = await stat(source)
      if (!info.isDirectory()) return false
    } catch {
      return false
    }
    const trashRoot = path.join(this.userRoot, TRASH_DIR)
    await mkdir(trashRoot, { recursive: true })
    const target = path.join(trashRoot, `${safeId}-${Date.now()}`)
    if (!isInside(trashRoot, target)) {
      throw new CustomAppError('entry_outside', '回收位置不在受控目录内，已拒绝移动。')
    }
    await rename(source, target)
    return true
  }

  private commandExistsOnSystem(command: string): Promise<boolean> {
    const cached = this.systemCommandCache.get(command)
    if (cached !== undefined) return Promise.resolve(cached)
    return new Promise<boolean>((resolve) => {
      execFile(
        process.platform === 'win32' ? 'where.exe' : 'which',
        [command],
        { timeout: 3000, windowsHide: true },
        (error, stdout) => {
          const found = !error && String(stdout).trim().length > 0
          this.systemCommandCache.set(command, found)
          resolve(found)
        }
      )
    })
  }
}
