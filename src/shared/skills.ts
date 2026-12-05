/**
 * 技能（Agent Skills）共享 DTO。
 *
 * 设计约束：
 * - 技能内容以文件系统为唯一事实：一个技能目录 + SKILL.md；
 * - 内置技能随安装包提供，只读；用户技能由系统复制到受管目录；
 * - 可见范围只影响系统提示词里的技能目录，不改变文件可读性；
 * - 授权按具体 bot（成员级），由数据库持久化。
 */

export type SkillSource = 'builtin' | 'user'
export type SkillStatus = 'ok' | 'invalid' | 'conflict'

export const SKILL_MANIFEST_FILE = 'SKILL.md'
/** 用户技能根目录下的回收目录；扫描时跳过。 */
export const SKILL_TRASH_DIR = '.trash'
/** 上传过程中的临时目录前缀；扫描时跳过。 */
export const SKILL_UPLOAD_DIR_PREFIX = '.upload-'

/** Agent Skills 规范：小写字母 / 数字 / 短横线，无首尾或连续短横线。 */
export const SKILL_NAME_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
export const SKILL_MAX_NAME_LENGTH = 64
export const SKILL_MAX_DESCRIPTION_LENGTH = 1024

export const SKILL_BUILTIN_PREFIX = 'builtin:'
export const SKILL_USER_PREFIX = 'user:'

/** 受管技能目录名：由系统生成，不接受用户输入。 */
export const SKILL_MANAGED_DIR_PATTERN = /^[a-z0-9][a-z0-9-]{0,80}$/

export function skillId(source: SkillSource, dirName: string): string {
  return `${source}:${dirName}`
}

export interface ParsedSkillId {
  source: SkillSource
  dirName: string
}

/** 解析技能 id；非法格式返回 null，调用方负责拒绝。 */
export function parseSkillId(id: string): ParsedSkillId | null {
  if (typeof id !== 'string') return null
  const prefixed =
    id.startsWith(SKILL_BUILTIN_PREFIX) || id.startsWith(SKILL_USER_PREFIX)
      ? id
      : null
  if (!prefixed) return null
  const separator = prefixed.indexOf(':')
  const source = prefixed.slice(0, separator) as SkillSource
  const dirName = prefixed.slice(separator + 1)
  if (!SKILL_MANAGED_DIR_PATTERN.test(dirName)) return null
  return { source, dirName }
}

export interface SkillFileView {
  /** 相对技能目录的路径，统一使用 /。 */
  path: string
  bytes: number
}

/** 列表 / 详情共用的只读视图；绝不包含用户目录之外的路径。 */
export interface SkillSummary {
  /** `builtin:<目录名>` 或 `user:<受管目录名>`。 */
  id: string
  name: string
  description: string
  source: SkillSource
  status: SkillStatus
  /** invalid / conflict 的可读原因；ok 时为空。 */
  errors: string[]
  /** 声明了 disable-model-invocation，按规范不进入自动提示词。 */
  manualOnly: boolean
  /** 已设为可见的 bot id；只在系统提示词里展示名称、简介与路径。 */
  visibleBotIds: string[]
  updatedAt: string | null
}

export interface SkillDetail extends SkillSummary {
  /** SKILL.md 原文；读取失败时为空字符串。 */
  content: string
  /** 技能目录内的文件清单（含 SKILL.md）。 */
  files: SkillFileView[]
  /** SKILL.md 绝对路径；只给内部提示词与调试使用。 */
  skillFile: string
}

/** 注入系统提示词的最小技能条目。 */
export interface SkillPromptEntry {
  name: string
  description: string
  filePath: string
}

export interface SkillListResult {
  skills: SkillSummary[]
  /** 内置技能目录不存在 / 不可读时为 false；界面据此提示。 */
  builtinRootAvailable: boolean
}

export interface SkillUploadPreview {
  /** 解析到的 frontmatter name；无效时为空字符串。 */
  name: string
  description: string
  valid: boolean
  errors: string[]
  /** 同名的用户技能；存在时界面需要确认覆盖。 */
  overwriteTargetId: string | null
}

export interface SkillUploadResult {
  skill: SkillSummary
  overwritten: boolean
  /** 覆盖后需要重建会话的 bot；新上传为空。 */
  affectedBotIds: string[]
}

export interface SkillRefreshResult extends SkillListResult {
  changedSkillIds: string[]
  affectedBotIds: string[]
}

export interface SkillVisibilityResult extends SkillListResult {
  affectedBotIds: string[]
}

/** 把可能多行的简介压成一行，供提示词短目录使用。 */
export function collapseSkillDescription(description: string): string {
  return description.replace(/\s+/g, ' ').trim()
}
