/**
 * 技能服务：文件系统是技能内容的唯一事实，SQLite 只保存可见关系。
 *
 * 目录约定：
 * - 内置技能：<builtinRoot>/<目录>/SKILL.md，随安装包提供，只读；
 * - 用户技能：<userRoot>/<受管目录>/SKILL.md，由上传复制进来；
 * - <userRoot>/.trash 与 .upload-* 在扫描时跳过。
 *
 * 可见范围只影响系统提示词里的技能目录；未设为可见的技能仍然可被文件工具读取。
 */
import { randomUUID } from 'node:crypto'
import { copyFile, lstat, mkdir, open, readFile, readdir, rename, rm, stat } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import type { OrganizationRepository } from '../../persistence'
import {
  SKILL_BUILTIN_PREFIX,
  SKILL_MANIFEST_FILE,
  SKILL_MANAGED_DIR_PATTERN,
  SKILL_MAX_DESCRIPTION_LENGTH,
  SKILL_MAX_NAME_LENGTH,
  SKILL_NAME_PATTERN,
  SKILL_TRASH_DIR,
  SKILL_UPLOAD_DIR_PREFIX,
  parseSkillId,
  skillId,
  type SkillDetail,
  type SkillFileView,
  type SkillVisibilityResult,
  type SkillListResult,
  type SkillPromptEntry,
  type SkillRefreshResult,
  type SkillSource,
  type SkillStatus,
  type SkillSummary,
  type SkillUploadPreview,
  type SkillUploadResult
} from '../../shared/skills'
import { isPathInsideWorkspace } from '../workspace/paths'

const MAX_SKILL_BYTES = 10 * 1024 * 1024
const MAX_SKILL_FILES = 500
const MAX_SKILL_DEPTH = 8
const MAX_MANIFEST_BYTES = 1024 * 1024
const MAX_FILE_LIST = 200

interface SkillSdk {
  loadSkillsFromDir(options: { dir: string; source: string }): {
    skills: Array<{
      name: string
      description: string
      filePath: string
      baseDir: string
      disableModelInvocation: boolean
    }>
    diagnostics: Array<{ type: 'warning' | 'error'; message: string; path?: string }>
  }
}

let sdkPromise: Promise<SkillSdk> | null = null

/** runtime 是 CJS，PI SDK 是 ESM；与 sdk-backend 一样按需动态加载并缓存。 */
function loadSdk(): Promise<SkillSdk> {
  sdkPromise ??= import('@earendil-works/pi-coding-agent') as unknown as Promise<SkillSdk>
  return sdkPromise
}

interface ParsedSkill {
  /** frontmatter 里的 name；缺失时为空。 */
  name: string
  description: string
  manualOnly: boolean
  errors: string[]
  valid: boolean
}

interface ScannedSkill {
  id: string
  source: SkillSource
  dirName: string
  directory: string
  manifestPath: string
  parsed: ParsedSkill
  status: SkillStatus
  errors: string[]
  updatedAt: string | null
  visibleBotIds: string[]
}

interface ScanResult {
  skills: SkillSummary[]
  scanned: ScannedSkill[]
  fingerprint: Map<string, string>
  builtinRootAvailable: boolean
}

interface SkillServiceOptions {
  repo: OrganizationRepository
  userRoot: string
  builtinRoot: string
}

interface DirectoryEntry {
  source: SkillSource
  dirName: string
  directory: string
  manifestPath: string
}

interface DirectoryScan {
  entries: DirectoryEntry[]
  /** 目录成功读取（即使为空）为 true；内置目录缺失 / 不可读为 false。 */
  available: boolean
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function isDirectoryInside(root: string, target: string): boolean {
  return isPathInsideWorkspace(resolve(root), resolve(target))
}

function skillFingerprint(skill: ScannedSkill): string {
  return JSON.stringify({
    name: skill.parsed.name,
    description: skill.parsed.description,
    status: skill.status,
    manualOnly: skill.parsed.manualOnly,
    errors: skill.errors
  })
}

/** 只检查 frontmatter 块里是否真的有 name / description 键，值合法性交给 SDK。 */
function frontmatterHasKey(raw: string, key: string): boolean {
  const text = raw.replace(/^\uFEFF/, '')
  const match = text.match(/^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/)
  if (!match) return false
  return new RegExp(`(^|\\n)\\s*["']?${key}["']?\\s*:`, 'i').test(match[1])
}

async function listSkillFiles(directory: string): Promise<SkillFileView[]> {
  const files: SkillFileView[] = []
  const walk = async (current: string, depth: number): Promise<void> => {
    if (files.length >= MAX_FILE_LIST || depth > MAX_SKILL_DEPTH) return
    const entries = await readdir(current, { withFileTypes: true }).catch(() => [])
    for (const entry of entries) {
      if (files.length >= MAX_FILE_LIST) return
      if (entry.name === '.git') continue
      const full = join(current, entry.name)
      const info = await lstat(full).catch(() => null)
      if (!info || info.isSymbolicLink()) continue
      if (info.isDirectory()) {
        await walk(full, depth + 1)
        continue
      }
      if (!info.isFile()) continue
      files.push({
        path: relative(directory, full).split(sep).join('/'),
        bytes: info.size
      })
    }
  }
  await walk(directory, 0)
  return files.sort((a, b) => a.path.localeCompare(b.path, 'zh-CN'))
}

interface CopyStats {
  files: number
  bytes: number
}

async function copySkillDirectory(source: string, target: string, stats: CopyStats): Promise<void> {
  await mkdir(target, { recursive: true })
  const entries = await readdir(source, { withFileTypes: true })
  for (const entry of entries) {
    if (entry.name === '.git') continue
    const from = join(source, entry.name)
    const to = join(target, entry.name)
    const info = await lstat(from)
    if (info.isSymbolicLink()) {
      throw new Error(`技能目录包含符号链接，已拒绝导入：${entry.name}`)
    }
    if (info.isDirectory()) {
      await copySkillDirectory(from, to, stats)
      continue
    }
    if (!info.isFile()) continue
    stats.files += 1
    stats.bytes += info.size
    if (stats.files > MAX_SKILL_FILES) {
      throw new Error(`技能文件过多（最多 ${MAX_SKILL_FILES} 个），已拒绝导入。`)
    }
    if (stats.bytes > MAX_SKILL_BYTES) {
      throw new Error(
        `技能体积过大（最多 ${Math.round(MAX_SKILL_BYTES / 1024 / 1024)} MB），已拒绝导入。`
      )
    }
    await copyFile(from, to)
  }
}

function slugify(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
  return slug || 'skill'
}

function newDirectoryName(name: string): string {
  return `${slugify(name)}-${randomUUID().replace(/-/g, '').slice(0, 6)}`
}

/**
 * Windows 上目录 rename 偶尔会因索引 / 杀毒扫描短暂占用而返回 EPERM。
 * 只对这类可重试错误做几次短等待，其余错误原样抛出。
 */
async function renameWithRetry(from: string, to: string, attempts = 6): Promise<void> {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      await rename(from, to)
      return
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      const retryable = code === 'EPERM' || code === 'EBUSY' || code === 'EACCES'
      if (!retryable || attempt === attempts - 1) throw error
      await new Promise((resolveDelay) => setTimeout(resolveDelay, 40 * (attempt + 1)))
    }
  }
}

export class SkillService {
  readonly userRoot: string
  readonly builtinRoot: string
  private readonly repo: OrganizationRepository
  /** 上一次刷新时的元数据指纹；启动时初始化，用于检测外部编辑。 */
  private fingerprint: Map<string, string> | null = null

  constructor(options: SkillServiceOptions) {
    this.repo = options.repo
    this.userRoot = resolve(options.userRoot)
    this.builtinRoot = resolve(options.builtinRoot)
  }

  /** 启动时建立基线，并清理已不存在的技能授权。 */
  async initialize(): Promise<void> {
    await this.ensureUserRoot()
    const scan = await this.scan()
    this.fingerprint = scan.fingerprint
    this.repo.pruneSkillGrants(this.idsForPrune(scan))
  }

  async list(): Promise<SkillListResult> {
    const scan = await this.scan()
    return { skills: scan.skills, builtinRootAvailable: scan.builtinRootAvailable }
  }

  async detail(skillIdValue: string): Promise<SkillDetail> {
    if (!parseSkillId(skillIdValue)) throw new Error('技能标识无效。')
    const scan = await this.scan()
    const skill = scan.scanned.find((item) => item.id === skillIdValue)
    if (!skill) throw new Error('技能不存在或已被移除。')
    const content = await this.readManifestPreview(skill.manifestPath)
    const files = await listSkillFiles(skill.directory)
    return {
      ...this.toSummary(skill),
      content,
      files,
      skillFile: skill.manifestPath
    }
  }

  /** 上传前只读解析：确认源目录、frontmatter 与同名用户技能。 */
  async inspectUpload(sourceDir: string): Promise<SkillUploadPreview> {
    const source = await this.validateSourceDirectory(sourceDir)
    const parsed = await this.parseDirectory(source, 'user')
    const errors = [...parsed.errors]
    let overwriteTargetId: string | null = null

    // 只有格式合法的技能才参与重名 / 覆盖判断，避免用坏内容覆盖正常技能。
    if (parsed.name && parsed.valid) {
      const scan = await this.scan()
      const builtinConflict = scan.scanned.find(
        (item) => item.source === 'builtin' && item.parsed.name === parsed.name
      )
      if (builtinConflict) {
        errors.push(`与内置技能「${parsed.name}」重名，不能导入。`)
      }
      const userMatches = scan.scanned.filter(
        (item) => item.source === 'user' && item.parsed.name === parsed.name
      )
      if (userMatches.length === 1) {
        overwriteTargetId = userMatches[0].id
      } else if (userMatches.length > 1) {
        errors.push(`存在 ${userMatches.length} 个同名用户技能，请先清理后再导入。`)
      }
    }

    return {
      name: parsed.name,
      description: parsed.description,
      valid: parsed.valid && errors.length === 0,
      errors,
      overwriteTargetId
    }
  }

  async upload(sourceDir: string, overwrite: boolean): Promise<SkillUploadResult> {
    const preview = await this.inspectUpload(sourceDir)
    const builtinConflict = preview.errors.find((message) => message.includes('与内置技能'))
    if (builtinConflict) throw new Error(builtinConflict)
    if (preview.errors.some((message) => message.includes('同名用户技能'))) {
      throw new Error('存在多个同名用户技能，请先清理后再导入。')
    }
    if (preview.overwriteTargetId && !overwrite) {
      throw new Error('存在同名用户技能，需要确认覆盖后才能导入。')
    }

    const source = await this.validateSourceDirectory(sourceDir)
    const scanBefore = await this.scan()
    const target = preview.overwriteTargetId
      ? scanBefore.scanned.find((item) => item.id === preview.overwriteTargetId) ?? null
      : null
    if (target && target.source !== 'user') throw new Error('只能覆盖用户技能。')

    const dirName = target?.dirName ?? (await this.nextDirectoryName(preview.name))
    const destination = join(this.userRoot, dirName)
    const temp = join(this.userRoot, `${SKILL_UPLOAD_DIR_PREFIX}${randomUUID()}`)
    const stats: CopyStats = { files: 0, bytes: 0 }

    try {
      await copySkillDirectory(source, temp, stats)
      if (stats.files === 0) throw new Error('所选文件夹为空，未导入任何技能文件。')

      if (target) await this.moveToTrash(dirName)
      try {
        await renameWithRetry(temp, destination)
      } catch (error) {
        // 覆盖时旧目录已进回收站：尽量恢复，避免用户同时丢新旧两版。
        if (target) await this.restoreFromTrash(dirName).catch(() => undefined)
        throw error
      }
    } catch (error) {
      await rm(temp, { recursive: true, force: true }).catch(() => undefined)
      throw error
    }

    const scanAfter = await this.scan()
    const after = scanAfter.scanned.find((item) => item.id === skillId('user', dirName))
    if (!after) throw new Error('技能导入后未能重新读取，请点击「刷新技能」。')

    const before = target ? this.toSummary(target) : null
    const afterSummary = this.toSummary(after)
    const metadataChanged =
      !before ||
      before.name !== afterSummary.name ||
      before.description !== afterSummary.description ||
      before.status !== afterSummary.status ||
      before.manualOnly !== afterSummary.manualOnly

    let affectedBotIds: string[] = []
    if (target) {
      if (after.status !== 'ok' || after.parsed.manualOnly) {
        // 覆盖后的版本不能自动加入系统提示词：清掉旧授权，避免 UI 显示“已可见但不可用”。
        affectedBotIds = this.repo.deleteSkillGrants(skillId('user', dirName))
      } else if (metadataChanged) {
        affectedBotIds = before?.visibleBotIds ?? []
      }
    }
    // 只更新本次上传的技能，保留其他技能的外部修改供下一次刷新检测。
    this.updateFingerprintFor(skillId('user', dirName), scanAfter)

    return {
      skill: afterSummary,
      overwritten: Boolean(target),
      affectedBotIds
    }
  }

  async refresh(): Promise<SkillRefreshResult> {
    const scan = await this.scan()
    const previous = this.fingerprint
    const current = scan.fingerprint
    const changed = new Set<string>()
    const affected = new Set<string>()

    if (previous) {
      for (const id of new Set([...previous.keys(), ...current.keys()])) {
        if (previous.get(id) !== current.get(id)) changed.add(id)
      }
      const grants = this.repo.listSkillGrants()
      const bySkill = new Map<string, string[]>()
      for (const grant of grants) {
        const list = bySkill.get(grant.skillId) ?? []
        list.push(grant.botId)
        bySkill.set(grant.skillId, list)
      }
      for (const id of changed) {
        for (const botId of bySkill.get(id) ?? []) affected.add(botId)
      }
    }

    for (const botId of this.repo.pruneSkillGrants(this.idsForPrune(scan))) {
      affected.add(botId)
    }

    this.fingerprint = current
    return {
      skills: scan.skills,
      builtinRootAvailable: scan.builtinRootAvailable,
      changedSkillIds: Array.from(changed),
      affectedBotIds: Array.from(affected)
    }
  }

  /** 替换某个技能的全部可见对象；返回受影响 bot 供会话重建。 */
  async setVisibility(skillIdValue: string, botIds: string[]): Promise<SkillVisibilityResult> {
    if (!parseSkillId(skillIdValue)) throw new Error('技能标识无效。')
    const key = skillIdValue
    const scan = await this.scan()
    const skill = scan.scanned.find((item) => item.id === key)
    if (!skill) throw new Error('技能不存在或已被移除。')

    const next = new Set(botIds)
    for (const botId of next) {
      if (!this.repo.getBot(botId)) throw new Error(`可见对象不存在：${botId}`)
    }
    const before = new Set(skill.visibleBotIds)
    const additions = Array.from(next).filter((botId) => !before.has(botId))
    // 已失效 / 仅手动的技能不允许新增可见成员，但允许清空或保持原样，避免授权被卡死。
    if (additions.length > 0 && skill.status !== 'ok') {
      throw new Error('技能当前不可用，不能设为可见。请先修正技能内容并刷新。')
    }
    if (additions.length > 0 && skill.parsed.manualOnly) {
      throw new Error('该技能声明了 disable-model-invocation，不能自动注入系统提示词。')
    }

    const { added, removed } = this.repo.setSkillGrants(key, next)
    // 只有实际新增 / 移除的 bot 需要重建提示词；重复保存同一组授权不打断会话。
    const affected = Array.from(new Set([...added, ...removed]))

    const list = await this.list()
    return { ...list, affectedBotIds: affected }
  }

  /**
   * 校验一组技能 id 是否可以设为某个 bot 的可见技能。
   * 空数组合法，表示明确关闭该成员的全部技能。
   */
  async validateBotSelection(skillIds: readonly string[]): Promise<void> {
    const scan = await this.scan()
    const byId = new Map(scan.scanned.map((skill) => [skill.id, skill]))
    const seen = new Set<string>()
    for (const id of skillIds) {
      if (seen.has(id)) continue
      seen.add(id)
      const skill = byId.get(id)
      if (!skill) throw new Error(`技能不存在或已被移除：${id}。`)
      if (skill.status !== 'ok') {
        throw new Error(
          `技能「${skill.parsed.name || skill.dirName}」当前不可用：${skill.errors.join('；') || skill.status}。`
        )
      }
      if (skill.parsed.manualOnly) {
        throw new Error(
          `技能「${skill.parsed.name || skill.dirName}」声明了 disable-model-invocation，不能自动注入系统提示词。`
        )
      }
    }
  }

  /**
   * 用一组技能 id 精确替换某个 bot 的可见技能。
   *
   * 先校验目标技能可用，再逐项调整 skill_grants；不在目标集合里的技能会从
   * 该 bot 的可见列表中移除。返回实际发生变化的 bot（供会话重建）。
   */
  async setBotSkillVisibility(
    botId: string,
    skillIds: readonly string[]
  ): Promise<{ affectedBotIds: string[] }> {
    if (!this.repo.getBot(botId)) throw new Error('该 bot 不存在，可能已被删除。')
    const scan = await this.scan()
    const byId = new Map(scan.scanned.map((skill) => [skill.id, skill]))
    const target = new Set(skillIds)
    for (const id of target) {
      const skill = byId.get(id)
      if (!skill) throw new Error(`技能不存在或已被移除：${id}。`)
      if (skill.status !== 'ok') {
        throw new Error(
          `技能「${skill.parsed.name || skill.dirName}」当前不可用：${skill.errors.join('；') || skill.status}。`
        )
      }
      if (skill.parsed.manualOnly) {
        throw new Error(
          `技能「${skill.parsed.name || skill.dirName}」声明了 disable-model-invocation，不能自动注入系统提示词。`
        )
      }
    }

    let changed = false
    for (const skill of scan.scanned) {
      const visible = skill.visibleBotIds.includes(botId)
      const desired = target.has(skill.id)
      if (visible === desired) continue
      const next = desired
        ? [...skill.visibleBotIds, botId]
        : skill.visibleBotIds.filter((id) => id !== botId)
      this.repo.setSkillGrants(skill.id, next)
      changed = true
    }
    return { affectedBotIds: changed ? [botId] : [] }
  }

  /** 删除用户技能：目录进 .trash，授权清除；内置技能拒绝。 */
  async delete(skillIdValue: string): Promise<SkillVisibilityResult> {
    const parsed = parseSkillId(skillIdValue)
    if (!parsed) throw new Error('技能标识无效。')
    if (parsed.source !== 'user') throw new Error('内置技能不能删除。')
    const scan = await this.scan()
    const skill = scan.scanned.find((item) => item.id === skillIdValue)
    if (!skill) throw new Error('技能不存在或已被移除。')

    await this.moveToTrash(parsed.dirName)
    const affectedBotIds = this.repo.deleteSkillGrants(skillIdValue)
    const afterScan = await this.scan()
    this.updateFingerprintFor(skillIdValue, afterScan)

    return {
      skills: afterScan.skills,
      builtinRootAvailable: afterScan.builtinRootAvailable,
      affectedBotIds
    }
  }

  /** 会话创建时读取；只返回已设为可见且可自动调用的技能。 */
  async listForBot(botId: string): Promise<SkillPromptEntry[]> {
    const scan = await this.scan()
    return scan.scanned
      .filter(
        (skill) =>
          skill.status === 'ok' &&
          !skill.parsed.manualOnly &&
          skill.parsed.name &&
          skill.visibleBotIds.includes(botId)
      )
      .sort((a, b) => {
        if (a.source !== b.source) return a.source === 'builtin' ? -1 : 1
        return a.parsed.name.localeCompare(b.parsed.name, 'en')
      })
      .map((skill) => ({
        name: skill.parsed.name,
        description: skill.parsed.description,
        filePath: skill.manifestPath
      }))
  }

  /* ------------------------------- 内部实现 ------------------------------- */

  private async ensureUserRoot(): Promise<void> {
    await mkdir(this.userRoot, { recursive: true })
  }

  private async scan(): Promise<ScanResult> {
    await this.ensureUserRoot()
    const [builtin, user] = await Promise.all([
      this.listDirectories(this.builtinRoot, 'builtin'),
      this.listDirectories(this.userRoot, 'user')
    ])

    const grants = this.repo.listSkillGrants()
    const grantsBySkill = new Map<string, string[]>()
    for (const grant of grants) {
      const list = grantsBySkill.get(grant.skillId) ?? []
      list.push(grant.botId)
      grantsBySkill.set(grant.skillId, list)
    }

    const scanned: ScannedSkill[] = []
    for (const entry of [...builtin.entries, ...user.entries]) {
      const parsed = await this.parseDirectory(entry.directory, entry.source)
      const manifestInfo = await stat(entry.manifestPath).catch(() => null)
      const id = skillId(entry.source, entry.dirName)
      scanned.push({
        id,
        source: entry.source,
        dirName: entry.dirName,
        directory: entry.directory,
        manifestPath: entry.manifestPath,
        parsed,
        status: parsed.valid ? 'ok' : 'invalid',
        errors: [...parsed.errors],
        updatedAt: manifestInfo?.mtime ? manifestInfo.mtime.toISOString() : null,
        visibleBotIds: grantsBySkill.get(id) ?? []
      })
    }

    this.resolveNameConflicts(scanned)
    const skills = scanned.map((skill) => this.toSummary(skill))
    const fingerprint = new Map(scanned.map((skill) => [skill.id, skillFingerprint(skill)]))
    return { skills, scanned, fingerprint, builtinRootAvailable: builtin.available }
  }

  private async listDirectories(root: string, source: SkillSource): Promise<DirectoryScan> {
    let entries
    try {
      entries = await readdir(root, { withFileTypes: true })
    } catch (error) {
      if (source === 'user') throw new Error(`读取技能目录失败：${errorText(error)}`)
      return { entries: [], available: false }
    }

    const result: DirectoryEntry[] = []
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      if (entry.name.startsWith('.')) continue
      if (!SKILL_MANAGED_DIR_PATTERN.test(entry.name)) continue
      const directory = join(root, entry.name)
      const manifestPath = join(directory, SKILL_MANIFEST_FILE)
      const info = await lstat(manifestPath).catch(() => null)
      if (!info?.isFile()) continue
      result.push({ source, dirName: entry.name, directory, manifestPath })
    }
    return { entries: result, available: true }
  }

  private async parseDirectory(directory: string, source: SkillSource): Promise<ParsedSkill> {
    const manifestPath = join(directory, SKILL_MANIFEST_FILE)
    const manifestInfo = await stat(manifestPath).catch(() => null)
    if (!manifestInfo?.isFile()) {
      return {
        name: '',
        description: '',
        manualOnly: false,
        valid: false,
        errors: [`缺少可读取的 ${SKILL_MANIFEST_FILE}。`]
      }
    }
    if (manifestInfo.size > MAX_MANIFEST_BYTES) {
      return {
        name: '',
        description: '',
        manualOnly: false,
        valid: false,
        errors: [`${SKILL_MANIFEST_FILE} 超过 1 MB，无法作为技能使用。`]
      }
    }

    const raw = await readFile(manifestPath, 'utf8').catch(() => '')
    const errors: string[] = []
    if (!raw) errors.push(`无法读取 ${SKILL_MANIFEST_FILE}。`)
    if (raw && !frontmatterHasKey(raw, 'name')) errors.push('缺少 name（frontmatter 必填）。')
    if (raw && !frontmatterHasKey(raw, 'description')) {
      errors.push('缺少 description（frontmatter 必填）。')
    }

    const sdk = await loadSdk()
    let result: ReturnType<SkillSdk['loadSkillsFromDir']>
    try {
      result = sdk.loadSkillsFromDir({ dir: directory, source })
    } catch (error) {
      return {
        name: '',
        description: '',
        manualOnly: false,
        valid: false,
        errors: [...errors, `解析技能失败：${errorText(error)}`]
      }
    }

    const rootSkill = result.skills.find(
      (skill) =>
        basename(skill.filePath) === SKILL_MANIFEST_FILE &&
        resolve(dirname(skill.filePath)) === resolve(directory)
    )
    const diagnostics = result.diagnostics
      .filter(
        (item) =>
          item.path &&
          basename(item.path) === SKILL_MANIFEST_FILE &&
          resolve(dirname(item.path)) === resolve(directory)
      )
      .map((item) => item.message)

    if (!rootSkill) {
      return {
        name: '',
        description: '',
        manualOnly: false,
        valid: false,
        errors: [...errors, ...diagnostics, '技能内容不完整，无法读取 name / description。']
      }
    }

    const name = rootSkill.name.trim()
    if (!SKILL_NAME_PATTERN.test(name)) {
      errors.push(
        `技能名称不合规：只能使用小写字母、数字与短横线，且不能以短横线开头 / 结尾。当前为「${name}」。`
      )
    }
    if (name.length > SKILL_MAX_NAME_LENGTH) {
      errors.push(`技能名称过长（最多 ${SKILL_MAX_NAME_LENGTH} 个字符）。`)
    }
    if (!rootSkill.description.trim()) {
      errors.push('缺少 description（frontmatter 必填）。')
    }
    if (rootSkill.description.length > SKILL_MAX_DESCRIPTION_LENGTH) {
      errors.push(`description 过长（最多 ${SKILL_MAX_DESCRIPTION_LENGTH} 个字符）。`)
    }

    return {
      name,
      description: rootSkill.description.trim(),
      manualOnly: rootSkill.disableModelInvocation,
      errors,
      valid: errors.length === 0
    }
  }

  /**
   * 重名规则：内置优先；同一 name 只保留第一个内置 / 第一个用户技能为 ok，
   * 其余全部标 conflict 且禁止设为可见。无效技能不参与重名竞争。
   */
  private resolveNameConflicts(scanned: ScannedSkill[]): void {
    const groups = new Map<string, ScannedSkill[]>()
    for (const skill of scanned) {
      if (skill.status !== 'ok' || !skill.parsed.name) continue
      const group = groups.get(skill.parsed.name) ?? []
      group.push(skill)
      groups.set(skill.parsed.name, group)
    }

    for (const [name, group] of groups) {
      if (group.length <= 1) continue
      const winner = group.find((skill) => skill.source === 'builtin') ?? group[0]
      for (const skill of group) {
        if (skill === winner) continue
        skill.status = 'conflict'
        skill.errors = [
          ...skill.errors,
          winner.source === 'builtin'
            ? `与内置技能「${name}」重名，不能设为可见。`
            : `与其他用户技能「${name}」重名，不能设为可见。`
        ]
        skill.parsed = { ...skill.parsed, valid: false }
      }
    }
  }

  private toSummary(skill: ScannedSkill): SkillSummary {
    return {
      id: skill.id,
      name: skill.parsed.name || skill.dirName,
      description: skill.parsed.description,
      source: skill.source,
      status: skill.status,
      errors: [...skill.errors],
      manualOnly: skill.parsed.manualOnly,
      visibleBotIds: [...skill.visibleBotIds],
      updatedAt: skill.updatedAt
    }
  }

  /** 内置目录不可读时保留它的授权，避免临时故障把真正的可见关系清空。 */
  private idsForPrune(scan: ScanResult): Set<string> {
    const ids = new Set(scan.scanned.map((skill) => skill.id))
    if (!scan.builtinRootAvailable) {
      for (const grant of this.repo.listSkillGrants()) {
        if (grant.skillId.startsWith(SKILL_BUILTIN_PREFIX)) ids.add(grant.skillId)
      }
    }
    return ids
  }

  /**
   * 上传 / 删除后只更新受影响技能的指纹，不吸收其他技能的外部修改；
   * 否则下一次「刷新技能」会漏掉这些修改。
   */
  private updateFingerprintFor(id: string, scan: ScanResult): void {
    if (!this.fingerprint) {
      this.fingerprint = scan.fingerprint
      return
    }
    const skill = scan.scanned.find((item) => item.id === id)
    if (skill) this.fingerprint.set(id, skillFingerprint(skill))
    else this.fingerprint.delete(id)
  }

  private async readManifestPreview(manifestPath: string): Promise<string> {
    const info = await stat(manifestPath).catch(() => null)
    if (!info?.isFile()) return ''
    if (info.size <= MAX_MANIFEST_BYTES) return readFile(manifestPath, 'utf8')
    const handle = await open(manifestPath, 'r')
    try {
      const buffer = Buffer.alloc(MAX_MANIFEST_BYTES)
      const { bytesRead } = await handle.read(buffer, 0, MAX_MANIFEST_BYTES, 0)
      return `${buffer.subarray(0, bytesRead).toString('utf8')}\n\n（文件超过 1 MB，已截断预览。）`
    } finally {
      await handle.close()
    }
  }

  private async validateSourceDirectory(sourceDir: string): Promise<string> {
    if (!sourceDir || !isAbsolute(sourceDir)) throw new Error('技能目录必须是绝对路径。')
    const source = resolve(sourceDir)
    if (isDirectoryInside(this.userRoot, source) || isDirectoryInside(this.builtinRoot, source)) {
      throw new Error('不能从受管技能目录内再次导入技能。')
    }
    const info = await lstat(source).catch(() => null)
    if (!info?.isDirectory()) throw new Error('所选路径不是可读取的文件夹。')
    if (info.isSymbolicLink()) throw new Error('不能导入符号链接目录。')
    const manifest = join(source, SKILL_MANIFEST_FILE)
    const manifestInfo = await lstat(manifest).catch(() => null)
    if (!manifestInfo?.isFile()) {
      throw new Error(`所选文件夹根目录必须包含 ${SKILL_MANIFEST_FILE}。`)
    }
    if (manifestInfo.isSymbolicLink()) throw new Error('SKILL.md 不能是符号链接。')
    return source
  }

  private async nextDirectoryName(name: string): Promise<string> {
    let candidate = newDirectoryName(name)
    for (let attempt = 0; attempt < 20; attempt += 1) {
      const exists = await lstat(join(this.userRoot, candidate)).catch(() => null)
      if (!exists) return candidate
      candidate = newDirectoryName(name)
    }
    throw new Error('无法为技能分配目录，请重试。')
  }

  private async moveToTrash(dirName: string): Promise<void> {
    const trashRoot = join(this.userRoot, SKILL_TRASH_DIR)
    await mkdir(trashRoot, { recursive: true })
    const target = join(trashRoot, `${dirName}-${Date.now()}`)
    await renameWithRetry(join(this.userRoot, dirName), target)
  }

  private async restoreFromTrash(dirName: string): Promise<void> {
    const trashRoot = join(this.userRoot, SKILL_TRASH_DIR)
    const entries = await readdir(trashRoot).catch(() => [])
    const match = entries
      .filter((name) => name.startsWith(`${dirName}-`))
      .sort()
      .reverse()[0]
    if (!match) return
    await renameWithRetry(join(trashRoot, match), join(this.userRoot, dirName))
  }
}
