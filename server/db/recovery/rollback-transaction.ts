import { stmt } from "@/server/db/core/statements"
import { getDb } from "@/server/db/core/connection"
import { nowIso } from "@/server/db/core/serialization"
import { runInTransaction } from "@/server/db/core/transactions"

export function commitRollbackTransaction(threadId: string, targetRunOrdinal: number): void {
  const db = getDb()
  const now = nowIso()
  runInTransaction(db, () => {
    const rolledBackRuns = stmt(
      db,
      "SELECT id FROM runs WHERE thread_id = ? AND ordinal > ? AND status != 'rolled_back'"
    ).all(threadId, targetRunOrdinal) as Array<{ id: string }>
    stmt(db, "UPDATE runs SET status = 'rolled_back' WHERE thread_id = ? AND ordinal > ?").run(
      threadId,
      targetRunOrdinal
    )

    if (rolledBackRuns.length > 0) {
      const markMsg = stmt(db, "UPDATE messages SET rolled_back = 1 WHERE thread_id = ? AND run_id = ?")
      const delFts = stmt(
        db,
        "DELETE FROM messages_fts WHERE message_id IN (SELECT id FROM messages WHERE thread_id = ? AND run_id = ?)"
      )
      for (const r of rolledBackRuns) {
        markMsg.run(threadId, r.id)
        try {
          delFts.run(threadId, r.id)
        } catch {}
      }
    } else if (targetRunOrdinal === 0) {
      stmt(db, "UPDATE messages SET rolled_back = 1 WHERE thread_id = ?").run(threadId)
      try {
        stmt(db, "DELETE FROM messages_fts WHERE thread_id = ?").run(threadId)
      } catch {}
    }

    stmt(db, "UPDATE checkpoints SET status = 'rolled_back' WHERE thread_id = ? AND run_ordinal > ?").run(
      threadId,
      targetRunOrdinal
    )
    stmt(db, "DELETE FROM thread_compactions WHERE thread_id = ? AND compacted_through_ordinal > ?").run(
      threadId,
      targetRunOrdinal
    )
    stmt(
      db,
      "UPDATE agent_sessions SET builtin_transcript_json = NULL, builtin_system_date = NULL, updated_at = ? WHERE thread_id = ? AND agent_id = 'builtin'"
    ).run(now, threadId)
    stmt(db, "UPDATE threads SET updated_at = ? WHERE id = ?").run(now, threadId)
  })
}
