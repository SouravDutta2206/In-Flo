import { v4 as uuidv4 } from "uuid"
import { threadTitleFromPrompt } from "@/shared/chat/composer-citation"
import type { AgentMessage } from "@/shared/contracts/chat/messages"
import type { Thread } from "@/shared/contracts/threads"
import { dynamicUpdate, stmt } from "@/server/db/core/statements"
import { getDb } from "@/server/db/core/connection"
import { nowIso, toJson, toOptJson } from "@/server/db/core/serialization"
import { runInTransaction } from "@/server/db/core/transactions"
import { getThreadWithMessages } from "@/server/db/conversations/threads"

export function addMessage(
  threadId: string,
  msg: Omit<AgentMessage, "id" | "threadId" | "createdAt"> & { id?: string; createdAt?: string }
): AgentMessage {
  const db = getDb()
  const id = msg.id || uuidv4()
  const now = msg.createdAt || nowIso()

  runInTransaction(db, () => {
    stmt(
      db,
      `INSERT INTO messages (id, thread_id, role, content, parts_json, sources_json, model, provider, run_id, agent_id, duration_ms, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      id,
      threadId,
      msg.role,
      msg.content,
      JSON.stringify(msg.parts || []),
      msg.sources ? JSON.stringify(msg.sources) : null,
      msg.model ?? null,
      msg.provider ?? null,
      msg.runId ?? null,
      msg.agentId ?? null,
      msg.durationMs ?? null,
      now
    )

    const thread = stmt(db, "SELECT title FROM threads WHERE id = ?").get(threadId) as
      { title: string } | undefined
    const title = thread?.title || "New Chat"
    const resolvedTitle = msg.role === "user" ? threadTitleFromPrompt(title, msg.content) : title
    if (resolvedTitle !== title) {
      stmt(db, "UPDATE threads SET title = ?, updated_at = ? WHERE id = ?").run(resolvedTitle, now, threadId)
    } else if (msg.role === "assistant" && (msg.model || msg.provider)) {
      stmt(
        db,
        "UPDATE threads SET model = COALESCE(?, model), provider = COALESCE(?, provider), updated_at = ? WHERE id = ?"
      ).run(msg.model ?? null, msg.provider ?? null, now, threadId)
    } else {
      stmt(db, "UPDATE threads SET updated_at = ? WHERE id = ?").run(now, threadId)
    }

    if (msg.content.trim()) {
      try {
        stmt(
          db,
          "INSERT INTO messages_fts (thread_id, message_id, thread_title, content) VALUES (?, ?, ?, ?)"
        ).run(threadId, id, resolvedTitle, msg.content)
      } catch {}
    }
  })

  return {
    id,
    threadId,
    role: msg.role,
    content: msg.content,
    parts: msg.parts || [],
    sources: msg.sources,
    model: msg.model,
    provider: msg.provider,
    runId: msg.runId,
    agentId: msg.agentId,
    runOrdinal: msg.runOrdinal,
    durationMs: msg.durationMs,
    createdAt: now,
  }
}

export function updateMessage(
  messageId: string,
  updates: Partial<Pick<AgentMessage, "content" | "parts" | "sources" | "durationMs">>
): void {
  const db = getDb()
  runInTransaction(db, () => {
    const row = dynamicUpdate<typeof updates, { thread_id: string; content: string }>(
      db,
      "messages",
      "id",
      messageId,
      updates,
      {
        content: "content",
        parts: ["parts_json", toJson],
        sources: ["sources_json", toOptJson],
        durationMs: "duration_ms",
      },
      { returning: "thread_id, content" }
    )
    if (!row) return
    stmt(db, "UPDATE threads SET updated_at = ? WHERE id = ?").run(nowIso(), row.thread_id)
    if (updates.content !== undefined && row.content.trim()) {
      try {
        const title =
          (
            stmt(db, "SELECT title FROM threads WHERE id = ?").get(row.thread_id) as
              { title: string } | undefined
          )?.title || ""
        stmt(db, "DELETE FROM messages_fts WHERE message_id = ?").run(messageId)
        stmt(
          db,
          "INSERT INTO messages_fts (thread_id, message_id, thread_title, content) VALUES (?, ?, ?, ?)"
        ).run(row.thread_id, messageId, title, row.content)
      } catch {}
    }
  })
}

export function deleteMessageById(messageId: string): void {
  const db = getDb()
  runInTransaction(db, () => {
    stmt(db, "DELETE FROM messages WHERE id = ?").run(messageId)
    try {
      stmt(db, "DELETE FROM messages_fts WHERE message_id = ?").run(messageId)
    } catch {}
  })
}

export function truncateThreadFromMessage(threadId: string, messageId: string): Thread | null {
  const db = getDb()
  const changed = runInTransaction(db, () => {
    const target = stmt(
      db,
      "SELECT created_at, rowid FROM messages WHERE id = ? AND thread_id = ? AND COALESCE(rolled_back, 0) = 0"
    ).get(messageId, threadId) as { created_at: string; rowid: number } | undefined
    if (!target) return false
    const cond =
      "thread_id = ? AND COALESCE(rolled_back, 0) = 0 AND (created_at > ? OR (created_at = ? AND rowid >= ?))"
    try {
      stmt(db, `DELETE FROM messages_fts WHERE message_id IN (SELECT id FROM messages WHERE ${cond})`).run(
        threadId,
        target.created_at,
        target.created_at,
        target.rowid
      )
    } catch {}
    stmt(db, `DELETE FROM messages WHERE ${cond}`).run(
      threadId,
      target.created_at,
      target.created_at,
      target.rowid
    )
    const now = nowIso()
    stmt(
      db,
      "UPDATE agent_sessions SET builtin_transcript_json = NULL, builtin_system_date = NULL, last_synced_message_id = NULL, last_synced_run_ordinal = 0, updated_at = ? WHERE thread_id = ?"
    ).run(now, threadId)
    stmt(db, "DELETE FROM thread_compactions WHERE thread_id = ?").run(threadId)
    stmt(db, "UPDATE threads SET updated_at = ? WHERE id = ?").run(now, threadId)
    return true
  })
  return changed ? getThreadWithMessages(threadId) : null
}

export function deleteMessagePair(threadId: string, messageId: string): Thread | null {
  const db = getDb()
  const changed = runInTransaction(db, () => {
    const target = stmt(
      db,
      "SELECT id, role, created_at, rowid FROM messages WHERE id = ? AND thread_id = ? AND COALESCE(rolled_back, 0) = 0"
    ).get(messageId, threadId) as { id: string; role: string; created_at: string; rowid: number } | undefined
    if (!target) return false

    const idsToDelete = [target.id]
    if (target.role === "user" || target.role === "assistant") {
      const isUser = target.role === "user"
      const op = isUser ? ">" : "<"
      const dir = isUser ? "ASC" : "DESC"
      const neighbor = stmt(
        db,
        `SELECT id, role FROM messages
         WHERE thread_id = ? AND COALESCE(rolled_back, 0) = 0
           AND (created_at ${op} ? OR (created_at = ? AND rowid ${op} ?))
         ORDER BY created_at ${dir}, rowid ${dir} LIMIT 1`
      ).get(threadId, target.created_at, target.created_at, target.rowid) as
        { id: string; role: string } | undefined
      if (neighbor?.role === (isUser ? "assistant" : "user")) idsToDelete.push(neighbor.id)
    }

    const delMsg = stmt(db, "DELETE FROM messages WHERE id = ?")
    const delFts = stmt(db, "DELETE FROM messages_fts WHERE message_id = ?")
    for (const id of idsToDelete) {
      delMsg.run(id)
      try {
        delFts.run(id)
      } catch {}
    }
    const now = nowIso()
    stmt(
      db,
      "UPDATE agent_sessions SET builtin_transcript_json = NULL, builtin_system_date = NULL, last_synced_message_id = NULL, last_synced_run_ordinal = 0, updated_at = ? WHERE thread_id = ?"
    ).run(now, threadId)
    stmt(db, "DELETE FROM thread_compactions WHERE thread_id = ?").run(threadId)
    stmt(db, "UPDATE threads SET updated_at = ? WHERE id = ?").run(now, threadId)
    return true
  })
  return changed ? getThreadWithMessages(threadId) : null
}
