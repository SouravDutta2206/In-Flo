import { v4 as uuidv4 } from "uuid"
import { threadTitleFromPrompt } from "@/shared/chat/composer-citation"
import type { AgentMessage } from "@/shared/contracts/chat/messages"
import type { Thread } from "@/shared/contracts/threads"
import { dynamicUpdate, nowIso, runInTransaction, stmt, toJson, toOptJson } from "@/server/db/core/primitives"
import { getDb } from "@/server/db/core/connection"
import { getThreadWithMessages } from "@/server/db/conversations/threads"

function invalidateThreadSessions(db: ReturnType<typeof getDb>, threadId: string): void {
  const now = nowIso()
  stmt(
    db,
    "UPDATE agent_sessions SET native_session_id = NULL, delivered_attachments_json = NULL, status = 'idle', context_usage_json = NULL, last_synced_message_id = NULL, last_synced_run_ordinal = 0, updated_at = ? WHERE thread_id = ?"
  ).run(now, threadId)
  stmt(
    db,
    "UPDATE context_handoffs SET delivery_status = 'superseded', updated_at = ? WHERE thread_id = ? AND delivery_status = 'pending'"
  ).run(now, threadId)
  stmt(db, "DELETE FROM thread_compactions WHERE thread_id = ? AND transcript_entry_id IS NULL").run(threadId)
  stmt(db, "UPDATE threads SET updated_at = ? WHERE id = ?").run(now, threadId)
}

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

type MessageDeletion = { thread: Thread; sessionsInvalidated: boolean }

function deleteMatchingMessages(
  db: ReturnType<typeof getDb>,
  threadId: string,
  condition: string,
  params: (string | number)[],
  truncate = false
): boolean {
  const rows = stmt(
    db,
    `SELECT m.id, m.run_id, r.failed_before_output FROM (SELECT id, run_id FROM messages WHERE ${condition}) m LEFT JOIN runs r ON r.id=m.run_id`
  ).all(...params) as { id: string; run_id: string | null; failed_before_output: number | null }[]
  const sessionsInvalidated =
    !rows.length || rows.some((row) => row.run_id === null || row.failed_before_output !== 1)
  try {
    stmt(db, `DELETE FROM messages_fts WHERE message_id IN (SELECT id FROM messages WHERE ${condition})`).run(
      ...params
    )
  } catch {}
  stmt(db, `DELETE FROM messages WHERE ${condition}`).run(...params)
  const deletedMessageIds = JSON.stringify(rows.map((row) => row.id))
  const completelyDeletedRuns = stmt(
    db,
    `SELECT DISTINCT value AS id FROM json_each(?)
      WHERE value IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM messages WHERE thread_id = ? AND run_id = value AND COALESCE(rolled_back, 0) = 0
      )`
  ).all(JSON.stringify(rows.map((row) => row.run_id)), threadId) as { id: string }[]
  stmt(
    db,
    `WITH matched AS MATERIALIZED (
      SELECT id, session_id, sequence FROM agent_transcript_entries
      WHERE thread_id = ? AND entry_type NOT IN ('system_baseline', 'system_patch') AND (
        message_id IN (SELECT value FROM json_each(?)) OR run_id IN (SELECT value FROM json_each(?))
      )
    )
    DELETE FROM agent_transcript_entries AS entry WHERE thread_id = ?
      AND entry_type NOT IN ('system_baseline', 'system_patch')
      AND (
        id IN (SELECT id FROM matched) OR EXISTS (
          SELECT 1 FROM matched WHERE matched.session_id = entry.session_id AND (
            (? AND entry.sequence >= matched.sequence) OR
            (entry.entry_type = 'compaction' AND matched.sequence < json_extract(entry.content_json, '$.keepFromSequence')) OR
            (entry.entry_type = 'context_edit' AND matched.id = json_extract(entry.content_json, '$.targetEntryId'))
          )
        )
      )`
  ).run(
    threadId,
    deletedMessageIds,
    JSON.stringify(completelyDeletedRuns.map((row) => row.id)),
    threadId,
    Number(truncate)
  )
  if (sessionsInvalidated) invalidateThreadSessions(db, threadId)
  else stmt(db, "UPDATE threads SET updated_at = ? WHERE id = ?").run(nowIso(), threadId)
  return sessionsInvalidated
}

export function truncateThreadFromMessage(threadId: string, messageId: string): Thread | null {
  return truncateThreadFromMessageWithMeta(threadId, messageId)?.thread ?? null
}

export function truncateThreadFromMessageWithMeta(
  threadId: string,
  messageId: string
): MessageDeletion | null {
  const db = getDb()
  const sessionsInvalidated = runInTransaction(db, () => {
    const target = stmt(
      db,
      "SELECT created_at, rowid FROM messages WHERE id = ? AND thread_id = ? AND COALESCE(rolled_back, 0) = 0"
    ).get(messageId, threadId) as { created_at: string; rowid: number } | undefined
    if (!target) return null
    const cond =
      "thread_id = ? AND COALESCE(rolled_back, 0) = 0 AND (created_at > ? OR (created_at = ? AND rowid >= ?))"
    return deleteMatchingMessages(
      db,
      threadId,
      cond,
      [threadId, target.created_at, target.created_at, target.rowid],
      true
    )
  })
  if (sessionsInvalidated === null) return null
  const thread = getThreadWithMessages(threadId)
  return thread ? { thread, sessionsInvalidated } : null
}

export function deleteMessagePair(threadId: string, messageId: string): Thread | null {
  return deleteMessagePairWithMeta(threadId, messageId)?.thread ?? null
}

export function deleteMessagePairWithMeta(threadId: string, messageId: string): MessageDeletion | null {
  const db = getDb()
  const sessionsInvalidated = runInTransaction(db, () => {
    const target = stmt(
      db,
      "SELECT id, role, created_at, rowid FROM messages WHERE id = ? AND thread_id = ? AND COALESCE(rolled_back, 0) = 0"
    ).get(messageId, threadId) as { id: string; role: string; created_at: string; rowid: number } | undefined
    if (!target) return null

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

    return deleteMatchingMessages(
      db,
      threadId,
      `id IN (${idsToDelete.map(() => "?").join(",")})`,
      idsToDelete
    )
  })
  if (sessionsInvalidated === null) return null
  const thread = getThreadWithMessages(threadId)
  return thread ? { thread, sessionsInvalidated } : null
}
