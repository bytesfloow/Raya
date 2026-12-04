import type { DatabaseSync } from 'node:sqlite'
import { rowToProposal } from './rows'
import type { ProposalRecord, ProposalRow } from './rows'

export function upsertProposal(db: DatabaseSync, record: ProposalRecord): void {
  db.prepare(
    `INSERT INTO proposals (
       id, conversation_id, kind, title, summary,
       changes_json, warnings_json, payload_json,
       status, created_at, resolved_at, result_text,
       confirm_text, has_secret
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       conversation_id = excluded.conversation_id,
       kind = excluded.kind,
       title = excluded.title,
       summary = excluded.summary,
       changes_json = excluded.changes_json,
       warnings_json = excluded.warnings_json,
       payload_json = excluded.payload_json,
       status = excluded.status,
       created_at = excluded.created_at,
       resolved_at = excluded.resolved_at,
       result_text = excluded.result_text,
       confirm_text = excluded.confirm_text,
       has_secret = excluded.has_secret`
  ).run(
    record.id,
    record.conversationId,
    record.kind,
    record.title,
    record.summary,
    JSON.stringify(record.changes),
    JSON.stringify(record.warnings),
    record.payloadJson,
    record.status,
    record.createdAt,
    record.resolvedAt,
    record.resultText,
    record.confirmText ?? null,
    record.hasSecret ? 1 : 0
  )
}

export function listProposals(db: DatabaseSync, conversationId?: string): ProposalRecord[] {
  const rows = (
    conversationId
      ? db
          .prepare(
            `SELECT * FROM proposals
             WHERE conversation_id = ?
             ORDER BY created_at ASC, rowid ASC`
          )
          .all(conversationId)
      : db.prepare('SELECT * FROM proposals ORDER BY created_at ASC, rowid ASC').all()
  ) as unknown as ProposalRow[]
  return rows.map(rowToProposal)
}

export function getProposal(db: DatabaseSync, id: string): ProposalRecord | null {
  const row = db.prepare('SELECT * FROM proposals WHERE id = ?').get(id) as ProposalRow | undefined
  return row ? rowToProposal(row) : null
}

export function deleteProposal(db: DatabaseSync, id: string): void {
  db.prepare('DELETE FROM proposals WHERE id = ?').run(id)
}

export function deleteProposalsForConversation(db: DatabaseSync, conversationId: string): void {
  db.prepare('DELETE FROM proposals WHERE conversation_id = ?').run(conversationId)
}
