import type { DatabaseSync } from 'node:sqlite'

/** app_state 是纯键值表：不参与聚合约束，也不触发 revision。 */
export function getAppStateValue(db: DatabaseSync, key: string): string | null {
  const row = db.prepare('SELECT value FROM app_state WHERE key = ?').get(key) as
    | { value: string }
    | undefined
  return row ? row.value : null
}

export function setAppStateValue(db: DatabaseSync, key: string, value: string): void {
  db.prepare(
    `INSERT INTO app_state (key, value) VALUES (?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`
  ).run(key, value)
}

/** 删除一个键值；不存在时静默成功。 */
export function deleteAppStateValue(db: DatabaseSync, key: string): void {
  db.prepare('DELETE FROM app_state WHERE key = ?').run(key)
}