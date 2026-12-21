import { nowIso, runInTransaction, safeJsonParse, stmt } from "@/server/db/core/primitives"
import { getDb } from "@/server/db/core/connection"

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
      const runIdsJson = JSON.stringify(rolledBackRuns.map((r) => r.id))
      stmt(
        db,
        "UPDATE messages SET rolled_back = 1 WHERE thread_id = ? AND run_id IN (SELECT value FROM json_each(?))"
      ).run(threadId, runIdsJson)
      try {
        stmt(
          db,
          "DELETE FROM messages_fts WHERE message_id IN (SELECT id FROM messages WHERE thread_id = ? AND run_id IN (SELECT value FROM json_each(?)))"
        ).run(threadId, runIdsJson)
      } catch {}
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

    stmt(
      db,
      "UPDATE agent_sessions SET delivered_attachments_json = NULL, updated_at = ? WHERE thread_id = ? AND delivered_attachments_json IS NOT NULL"
    ).run(now, threadId)

    const threadRow = stmt(
      db,
      "SELECT context_cleared_after_ordinal, context_clear_ordinals_json FROM threads WHERE id = ?"
    ).get(threadId) as
      | { context_cleared_after_ordinal?: number | null; context_clear_ordinals_json?: string | null }
      | undefined
    if (threadRow) {
      const currentCleared = Number(threadRow.context_cleared_after_ordinal || 0)
      const clearHistory = safeJsonParse<number[]>(threadRow.context_clear_ordinals_json, []).filter(
        (n) => Number.isFinite(n) && n > 0 && n <= targetRunOrdinal
      )
      const nextCleared =
        targetRunOrdinal === 0
          ? 0
          : clearHistory.length > 0
            ? Math.max(...clearHistory)
            : currentCleared > targetRunOrdinal
              ? 0
              : currentCleared
      stmt(
        db,
        "UPDATE threads SET context_cleared_after_ordinal = ?, context_clear_ordinals_json = ?, updated_at = ? WHERE id = ?"
      ).run(nextCleared, JSON.stringify(clearHistory), now, threadId)
    } else {
      stmt(db, "UPDATE threads SET updated_at = ? WHERE id = ?").run(now, threadId)
    }
  })
}
