/**
 * 技能可见关系（skill_grants）的 SQL。
 *
 * 技能内容不落库：文件系统是唯一事实；这里只保存「哪个 bot 能看到哪个技能」。
 * skill_id 使用 `builtin:` / `user:` 前缀，避免内置与用户技能目录重名。
 */
import type { DatabaseSync } from 'node:sqlite'
import { nowIso } from './db'
import type { SkillGrantRecord } from './repository'

interface SkillGrantRow {
  skill_id: string
  bot_id: string
  created_at: string
}

function toRecord(row: SkillGrantRow): SkillGrantRecord {
  return { skillId: row.skill_id, botId: row.bot_id, createdAt: row.created_at }
}

export function listSkillGrants(db: DatabaseSync): SkillGrantRecord[] {
  const rows = db
    .prepare('SELECT skill_id, bot_id, created_at FROM skill_grants ORDER BY skill_id, created_at ASC')
    .all() as unknown as SkillGrantRow[]
  return rows.map(toRecord)
}

/** 替换某个技能的全部授权；返回本次新增 / 移除的 bot id，供会话重建使用。 */
export function setSkillGrants(
  db: DatabaseSync,
  skillId: string,
  botIds: Iterable<string>
): { added: string[]; removed: string[] } {
  const previous = new Set(
    (db
      .prepare('SELECT bot_id FROM skill_grants WHERE skill_id = ?')
      .all(skillId) as Array<{ bot_id: string }>).map((row) => row.bot_id)
  )
  const next = new Set(Array.from(botIds).filter((botId) => Boolean(botId)))
  const added = Array.from(next).filter((botId) => !previous.has(botId))
  const removed = Array.from(previous).filter((botId) => !next.has(botId))

  const now = nowIso()
  db.prepare('DELETE FROM skill_grants WHERE skill_id = ?').run(skillId)
  const insert = db.prepare(
    'INSERT INTO skill_grants (skill_id, bot_id, created_at) VALUES (?, ?, ?)'
  )
  for (const botId of next) insert.run(skillId, botId, now)

  return { added, removed }
}

/** 删除某个技能的全部授权；返回曾授权的 bot id。 */
export function deleteSkillGrants(db: DatabaseSync, skillId: string): string[] {
  const previous = (db
    .prepare('SELECT bot_id FROM skill_grants WHERE skill_id = ?')
    .all(skillId) as Array<{ bot_id: string }>).map((row) => row.bot_id)
  db.prepare('DELETE FROM skill_grants WHERE skill_id = ?').run(skillId)
  return previous
}

/**
 * 清理已经不存在于磁盘上的技能授权。
 * 返回受影响（曾授权过已消失技能）的 bot id，用于重建它们的会话。
 */
export function pruneSkillGrants(
  db: DatabaseSync,
  existingSkillIds: Iterable<string>
): string[] {
  const existing = new Set(existingSkillIds)
  const rows = db
    .prepare('SELECT skill_id, bot_id FROM skill_grants')
    .all() as unknown as Array<{ skill_id: string; bot_id: string }>
  const affected = new Set<string>()
  const remove = db.prepare('DELETE FROM skill_grants WHERE skill_id = ?')
  const removeOne = db.prepare('DELETE FROM skill_grants WHERE skill_id = ? AND bot_id = ?')

  for (const row of rows) {
    if (existing.has(row.skill_id)) continue
    affected.add(row.bot_id)
    removeOne.run(row.skill_id, row.bot_id)
  }
  // 兜底：删除已不存在技能的空行（正常情况下上面的循环已处理）。
  for (const skillId of new Set(rows.map((row) => row.skill_id))) {
    if (!existing.has(skillId)) remove.run(skillId)
  }
  return Array.from(affected)
}
