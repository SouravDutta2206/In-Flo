import type { DatabaseSync } from "node:sqlite"
import { stmt } from "@/server/db/core/statements"
export function ensureFtsBackfilled(db: DatabaseSync): void {
  try {
    if ((stmt(db, "SELECT COUNT(*) AS count FROM messages_fts").get() as { count: number }).count > 0) return
    if ((stmt(db, "SELECT COUNT(*) AS count FROM messages").get() as { count: number }).count === 0) return
    db.exec(`
      INSERT INTO messages_fts (thread_id, message_id, thread_title, content)
      SELECT m.thread_id, m.id, t.title, m.content
      FROM messages m JOIN threads t ON t.id = m.thread_id
      WHERE m.content != '';
    `)
  } catch (err) {
    console.warn("[In-Flo DB] FTS5 backfill skipped:", err)
  }
}
