/**
 * 工具授权覆盖（tool_grants）的 SQL。
 *
 * 只存与角色默认不同的项：删除记录即恢复默认。
 * 这里不校验工具是否存在或角色是否允许，业务规则由 ToolAuthorizationService 负责。
 */
import type { DatabaseSync } from 'node:sqlite'
import { nowIso } from './db'
import type { ToolGrantRecord } from './repository'

interface ToolGrantRow {
  tool_id: string
  bot_id: string
  granted: number
  updated_at: string
}

function toRecord(row: ToolGrantRow): ToolGrantRecord {
  return {
    toolId: row.tool_id,
    botId: row.bot_id,
    granted: row.granted === 1,
    updatedAt: row.updated_at
  }
}

export function listToolGrants(db: DatabaseSync): ToolGrantRecord[] {
  const rows = db
    .prepare('SELECT tool_id, bot_id, granted, updated_at FROM tool_grants ORDER BY tool_id, bot_id')
    .all() as unknown as ToolGrantRow[]
  return rows.map(toRecord)
}

/** 返回是否真的写入了变化；相同状态不重复写。 */
export function setToolGrant(
  db: DatabaseSync,
  toolId: string,
  botId: string,
  granted: boolean | null
): boolean {
  const existing = db
    .prepare('SELECT granted FROM tool_grants WHERE tool_id = ? AND bot_id = ?')
    .get(toolId, botId) as { granted: number } | undefined

  if (granted === null) {
    if (!existing) return false
    db.prepare('DELETE FROM tool_grants WHERE tool_id = ? AND bot_id = ?').run(toolId, botId)
    return true
  }

  const next = granted ? 1 : 0
  if (existing?.granted === next) return false

  db.prepare(
    `INSERT INTO tool_grants (tool_id, bot_id, granted, updated_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(tool_id, bot_id) DO UPDATE SET
       granted = excluded.granted,
       updated_at = excluded.updated_at`
  ).run(toolId, botId, next, nowIso())
  return true
}

export function pruneToolGrants(db: DatabaseSync, existingToolIds: Iterable<string>): number {
  const keep = new Set(existingToolIds)
  const rows = db.prepare('SELECT tool_id FROM tool_grants').all() as Array<{ tool_id: string }>
  const stale = rows.map((row) => row.tool_id).filter((toolId) => !keep.has(toolId))
  if (stale.length === 0) return 0
  const remove = db.prepare('DELETE FROM tool_grants WHERE tool_id = ?')
  for (const toolId of stale) remove.run(toolId)
  return stale.length
}