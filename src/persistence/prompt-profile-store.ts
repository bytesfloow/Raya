import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type {
  CreatePromptProfileInput,
  PromptProfileRecord,
  PromptProfileRole,
  UpdatePromptProfileInput
} from '../shared/prompts'
import { nowIso, optionalText, requireText } from './db'
import { rowToPromptProfile } from './rows'
import type { PromptProfileRow } from './rows'

const APPLIES_TO = new Set<PromptProfileRole>(['chief', 'worker', 'any'])
const LIST_MAX_ITEMS = 24
const LIST_ITEM_MAX = 400

export function listPromptProfiles(db: DatabaseSync): PromptProfileRecord[] {
  const rows = db
    .prepare('SELECT * FROM prompt_profiles ORDER BY created_at ASC')
    .all() as unknown as PromptProfileRow[]
  return rows.map(rowToPromptProfile)
}

export function getPromptProfile(db: DatabaseSync, profileId: string): PromptProfileRecord | null {
  const row = db
    .prepare('SELECT * FROM prompt_profiles WHERE id = ?')
    .get(profileId) as PromptProfileRow | undefined
  return row ? rowToPromptProfile(row) : null
}

export function requirePromptProfile(
  db: DatabaseSync,
  profileId: string
): PromptProfileRecord {
  const profile = getPromptProfile(db, profileId)
  if (!profile) throw new Error('指定的角色模板不存在。')
  return profile
}

function normalizeAppliesTo(value: string | undefined): PromptProfileRole {
  const text = (value ?? 'any').trim() as PromptProfileRole
  if (!APPLIES_TO.has(text)) throw new Error('角色模板的适用角色无效。')
  return text
}

function normalizeList(value: string[] | undefined, field: string): string[] {
  if (value === undefined) return []
  if (!Array.isArray(value)) throw new Error(`${field}必须是字符串数组。`)
  const items = value
    .map((item) => (typeof item === 'string' ? item.trim() : ''))
    .filter((item) => item.length > 0)
  if (items.length > LIST_MAX_ITEMS) {
    throw new Error(`${field}最多 ${LIST_MAX_ITEMS} 条。`)
  }
  for (const item of items) {
    if (item.length > LIST_ITEM_MAX) {
      throw new Error(`${field}的每条内容最多 ${LIST_ITEM_MAX} 个字符。`)
    }
  }
  return items
}

function hasStructuredContent(profile: {
  description: string
  mission: string
  responsibilities: string[]
  methods: string[]
  outputContract: string
  boundaries: string[]
  style: string
}): boolean {
  return Boolean(
    profile.description ||
      profile.mission ||
      profile.responsibilities.length > 0 ||
      profile.methods.length > 0 ||
      profile.outputContract ||
      profile.boundaries.length > 0 ||
      profile.style
  )
}

function ensureUniquePromptProfileName(
  db: DatabaseSync,
  name: string,
  excludeId: string | null
): void {
  const row = db
    .prepare(
      `SELECT id FROM prompt_profiles
       WHERE name = ? AND (? IS NULL OR id <> ?)
       LIMIT 1`
    )
    .get(name, excludeId, excludeId) as { id: string } | undefined
  if (row) throw new Error(`已存在同名角色模板：「${name}」。`)
}

/** 修改适用范围时，不能把正在被其他角色使用的模板收窄。 */
function assertAppliesToCompatibleWithUsers(
  db: DatabaseSync,
  profileId: string,
  appliesTo: PromptProfileRole
): void {
  if (appliesTo === 'any') return
  const rows = db
    .prepare(
      `SELECT name, is_chief FROM bots WHERE prompt_profile_id = ?`
    )
    .all(profileId) as unknown as Array<{ name: string; is_chief: number }>
  const incompatible = rows.filter((row) =>
    appliesTo === 'chief' ? row.is_chief !== 1 : row.is_chief === 1
  )
  if (incompatible.length === 0) return
  throw new Error(
    `这个模板正被 ${incompatible.length} 名不适用该角色的成员使用（${incompatible
      .map((row) => row.name)
      .join('、')}）。请先调整他们的模板，或把适用角色改为「Chief 与成员」。`
  )
}

/** 给成员分配模板前的校验：模板必须存在，并且适用于该角色。 */
export function resolvePromptProfileForRole(
  db: DatabaseSync,
  profileId: string | null | undefined,
  role: 'chief' | 'worker'
): PromptProfileRecord | null {
  if (!profileId) return null
  const profile = requirePromptProfile(db, profileId)
  if (profile.appliesTo !== 'any' && profile.appliesTo !== role) {
    throw new Error(
      `角色模板「${profile.name}」只适用于 ${profile.appliesTo === 'chief' ? 'Chief' : '成员'}，不能分配给当前角色。`
    )
  }
  return profile
}

export function createPromptProfileRecord(
  db: DatabaseSync,
  input: CreatePromptProfileInput
): PromptProfileRecord {
  const name = requireText(input.name, '角色模板名称', 60)
  ensureUniquePromptProfileName(db, name, null)
  const profile = {
    description: optionalText(input.description, '模板说明', 400),
    appliesTo: normalizeAppliesTo(input.appliesTo),
    mission: optionalText(input.mission, '角色定位', 1200),
    responsibilities: normalizeList(input.responsibilities, '职责清单'),
    methods: normalizeList(input.methods, '工作方式'),
    outputContract: optionalText(input.outputContract, '交付标准', 3000),
    boundaries: normalizeList(input.boundaries, '边界'),
    style: optionalText(input.style, '表达偏好', 500)
  }
  if (!hasStructuredContent(profile)) {
    throw new Error('角色模板至少需要填写简介或职责。')
  }
  const id = `profile-${randomUUID()}`
  const now = nowIso()
  db.prepare(
    `INSERT INTO prompt_profiles
      (id, name, description, applies_to, mission, responsibilities_json, methods_json,
       output_contract, boundaries_json, style, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    id,
    name,
    profile.description,
    profile.appliesTo,
    profile.mission,
    JSON.stringify(profile.responsibilities),
    JSON.stringify(profile.methods),
    profile.outputContract,
    JSON.stringify(profile.boundaries),
    profile.style,
    now,
    now
  )
  return requirePromptProfile(db, id)
}

export function updatePromptProfileRecord(
  db: DatabaseSync,
  input: UpdatePromptProfileInput
): PromptProfileRecord {
  const current = requirePromptProfile(db, input.profileId)
  const name =
    input.name === undefined ? current.name : requireText(input.name, '角色模板名称', 60)
  const next = {
    description:
      input.description === undefined
        ? current.description
        : optionalText(input.description, '模板说明', 400),
    appliesTo:
      input.appliesTo === undefined ? current.appliesTo : normalizeAppliesTo(input.appliesTo),
    mission:
      input.mission === undefined ? current.mission : optionalText(input.mission, '角色定位', 1200),
    responsibilities:
      input.responsibilities === undefined
        ? current.responsibilities
        : normalizeList(input.responsibilities, '职责清单'),
    methods:
      input.methods === undefined ? current.methods : normalizeList(input.methods, '工作方式'),
    outputContract:
      input.outputContract === undefined
        ? current.outputContract
        : optionalText(input.outputContract, '交付标准', 3000),
    boundaries:
      input.boundaries === undefined
        ? current.boundaries
        : normalizeList(input.boundaries, '边界'),
    style: input.style === undefined ? current.style : optionalText(input.style, '表达偏好', 500)
  }
  if (!hasStructuredContent(next)) {
    throw new Error('角色模板至少需要保留简介或职责。')
  }
  if (
    name === current.name &&
    next.description === current.description &&
    next.appliesTo === current.appliesTo &&
    next.mission === current.mission &&
    arraysEqual(next.responsibilities, current.responsibilities) &&
    arraysEqual(next.methods, current.methods) &&
    next.outputContract === current.outputContract &&
    arraysEqual(next.boundaries, current.boundaries) &&
    next.style === current.style
  ) {
    throw new Error('没有检测到需要修改的内容。')
  }
  ensureUniquePromptProfileName(db, name, current.id)
  assertAppliesToCompatibleWithUsers(db, current.id, next.appliesTo)
  db.prepare(
    `UPDATE prompt_profiles
     SET name = ?, description = ?, applies_to = ?, mission = ?,
         responsibilities_json = ?, methods_json = ?, output_contract = ?,
         boundaries_json = ?, style = ?, updated_at = ?
     WHERE id = ?`
  ).run(
    name,
    next.description,
    next.appliesTo,
    next.mission,
    JSON.stringify(next.responsibilities),
    JSON.stringify(next.methods),
    next.outputContract,
    JSON.stringify(next.boundaries),
    next.style,
    nowIso(),
    current.id
  )
  return requirePromptProfile(db, current.id)
}

export function deletePromptProfileRecord(
  db: DatabaseSync,
  profileId: string
): { affectedBotIds: string[] } {
  const profile = requirePromptProfile(db, profileId)
  const rows = db
    .prepare('SELECT id FROM bots WHERE prompt_profile_id = ?')
    .all(profile.id) as unknown as Array<{ id: string }>
  db.prepare('DELETE FROM prompt_profiles WHERE id = ?').run(profile.id)
  return { affectedBotIds: rows.map((row) => row.id) }
}

export function listBotIdsUsingPromptProfile(db: DatabaseSync, profileId: string): string[] {
  const rows = db
    .prepare('SELECT id FROM bots WHERE prompt_profile_id = ?')
    .all(profileId) as unknown as Array<{ id: string }>
  return rows.map((row) => row.id)
}

function arraysEqual(left: string[], right: string[]): boolean {
  return left.length === right.length && left.every((item, index) => item === right[index])
}