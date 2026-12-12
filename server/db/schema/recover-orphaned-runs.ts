import type { DatabaseSync } from "node:sqlite"
import { nowIso, safeJsonParse } from "@/server/db/core/serialization"
import { runInTransaction } from "@/server/db/core/transactions"
import { stmt } from "@/server/db/core/statements"
export function recoverOrphanedRunsOnBoot(db: DatabaseSync): void {
  const now = nowIso()
  try {
    runInTransaction(db, () => {
      stmt(
        db,
        `UPDATE runs SET status = 'interrupted', completed_at = COALESCE(completed_at, ?),
           error_message = COALESCE(error_message, 'Interrupted by app restart')
         WHERE status IN ('starting', 'running', 'waiting_input')`
      ).run(now)

      stmt(db, "UPDATE agent_sessions SET status = 'idle', updated_at = ? WHERE status = 'active'").run(now)
      stmt(db, "UPDATE queued_messages SET status = 'queued' WHERE status = 'dispatching'").run()
      stmt(
        db,
        "UPDATE threads SET queue_held = 1 WHERE id IN (SELECT DISTINCT thread_id FROM queued_messages WHERE status = 'queued')"
      ).run()

      const staleRows = stmt(
        db,
        `SELECT id, parts_json FROM messages WHERE role = 'assistant'
         AND (parts_json LIKE '%"running"%' OR parts_json LIKE '%"awaiting_approval"%' OR parts_json LIKE '%"pending"%')`
      ).all() as Array<{ id: string; parts_json: string }>

      if (staleRows.length > 0) {
        const updateParts = stmt(db, "UPDATE messages SET parts_json = ? WHERE id = ?")
        for (const row of staleRows) {
          const parsed = safeJsonParse<unknown>(row.parts_json, null)
          if (!Array.isArray(parsed)) continue
          let changed = false
          const cleaned = parsed.map((part: Record<string, unknown>) => {
            if (
              part?.type === "tool_call" &&
              (part.status === "running" || part.status === "awaiting_approval")
            ) {
              changed = true
              const next: Record<string, unknown> = { ...part, status: "error" }
              delete next.approvalId
              return next
            }
            if (part?.type === "ask_user" && part.status === "pending") {
              changed = true
              return { ...part, status: "answered", answers: Array.isArray(part.answers) ? part.answers : [] }
            }
            return part
          })
          if (changed) updateParts.run(JSON.stringify(cleaned), row.id)
        }
      }
    })
  } catch (err) {
    console.warn("[In-Flo DB] Startup crash recovery warning:", err)
  }
}
