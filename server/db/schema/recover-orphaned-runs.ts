import fs from "node:fs"
import path from "node:path"
import type { DatabaseSync } from "node:sqlite"
import { nowIso, runInTransaction, safeJsonParse, stmt } from "@/server/db/core/primitives"

const ATTACHMENT_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function resolveAttachmentsRootForDb(db: DatabaseSync): string | null {
  try {
    const list = db.prepare("PRAGMA database_list").all() as Array<{ name: string; file: string }>
    const mainFile = list.find((entry) => entry.name === "main")?.file
    // Never sweep disk directories when initializing an in-memory SQLite database.
    if (!mainFile) return null
    if (process.env.INFLO_ATTACHMENTS_DIR) return path.resolve(process.env.INFLO_ATTACHMENTS_DIR)
    return path.join(path.dirname(path.resolve(mainFile)), "attachments")
  } catch {
    return null
  }
}

function sweepAttachmentRootOnBoot(root: string, knownFileIds: ReadonlySet<string>): void {
  if (!fs.existsSync(root)) return
  let entries: fs.Dirent[]
  try {
    entries = fs.readdirSync(root, { withFileTypes: true })
  } catch {
    return
  }
  for (const entry of entries) {
    const entryPath = path.join(root, entry.name)
    if (entry.isFile() && entry.name.endsWith(".part")) {
      try {
        fs.rmSync(entryPath, { force: true })
      } catch {}
      continue
    }
    if (!entry.isDirectory() || !ATTACHMENT_UUID_RE.test(entry.name)) continue
    if (!knownFileIds.has(entry.name)) {
      try {
        fs.rmSync(entryPath, { recursive: true, force: true })
      } catch {}
      continue
    }
    try {
      for (const inner of fs.readdirSync(entryPath, { withFileTypes: true })) {
        if (inner.isFile() && inner.name.endsWith(".part")) {
          fs.rmSync(path.join(entryPath, inner.name), { force: true })
        }
      }
    } catch {}
  }
}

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

  try {
    runInTransaction(db, () => {
      const protectedIds = new Set<string>()
      const queuedRows = stmt(
        db,
        "SELECT files_json FROM queued_messages WHERE status IN ('queued', 'dispatching')"
      ).all() as Array<{ files_json: string | null }>
      for (const row of queuedRows) {
        const parsed = safeJsonParse<unknown>(row.files_json, [])
        if (!Array.isArray(parsed)) continue
        for (const item of parsed) {
          if (item && typeof item === "object" && typeof (item as { id?: unknown }).id === "string") {
            protectedIds.add((item as { id: string }).id)
          }
        }
      }
      const staged = stmt(
        db,
        "SELECT id FROM document_files WHERE bank_id IS NULL AND attachment_state = 'staged'"
      ).all() as Array<{ id: string }>
      const toDelete = staged.map((r) => r.id).filter((id) => !protectedIds.has(id))
      if (toDelete.length > 0) {
        stmt(
          db,
          "DELETE FROM document_files WHERE bank_id IS NULL AND attachment_state = 'staged' AND id IN (SELECT value FROM json_each(?))"
        ).run(JSON.stringify(toDelete))
      }
    })

    const sweepRoot = resolveAttachmentsRootForDb(db)
    if (sweepRoot) {
      const knownRows = stmt(
        db,
        "SELECT id FROM document_files WHERE bank_id IS NULL AND storage_ext IS NOT NULL"
      ).all() as Array<{ id: string }>
      sweepAttachmentRootOnBoot(sweepRoot, new Set(knownRows.map((r) => r.id)))
    }
  } catch (err) {
    console.warn("[In-Flo DB] Attachment recovery sweep warning:", err)
  }
}
