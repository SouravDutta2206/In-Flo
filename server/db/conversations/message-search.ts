import type { ThreadSearchResult } from "@/shared/contracts/threads"
import { stmt } from "@/server/db/core/primitives"
import { getDb } from "@/server/db/core/connection"

export function searchThreadsFts(query: string, limit = 20): ThreadSearchResult[] {
  const db = getDb()
  const trimmed = query.trim()
  if (!trimmed) return []
  const safeLimit = Math.min(Math.max(limit, 1), 50)
  const tokens = trimmed
    .replace(/["'*():^~-]/g, " ")
    .split(/\s+/)
    .filter(Boolean)
  const seen = new Set<string>()
  const deduped: ThreadSearchResult[] = []

  if (tokens.length > 0) {
    const ftsQuery = tokens.map((t) => `"${t.replace(/"/g, "")}"*`).join(" ")
    try {
      const rows = stmt(
        db,
        `SELECT f.thread_id, f.message_id, t.title AS thread_title, COALESCE(t.space, 'chat') AS space,
           t.updated_at, snippet(messages_fts, 3, '', '', '…', 20) AS snippet
         FROM messages_fts f JOIN threads t ON t.id = f.thread_id
         WHERE messages_fts MATCH ? AND COALESCE(t.archived, 0) = 0
         ORDER BY bm25(messages_fts), t.updated_at DESC LIMIT ?`
      ).all(ftsQuery, safeLimit * 2) as unknown as Array<{
        thread_id: string
        message_id: string
        thread_title: string
        space: string
        updated_at: string
        snippet: string
      }>
      for (const r of rows) {
        if (seen.has(r.thread_id)) continue
        seen.add(r.thread_id)
        deduped.push({
          threadId: r.thread_id,
          threadTitle: r.thread_title,
          space: r.space === "code" ? "code" : "chat",
          snippet: r.snippet || "",
          updatedAt: r.updated_at,
          messageId: r.message_id,
        })
        if (deduped.length >= safeLimit) return deduped
      }
    } catch {}
  }

  if (deduped.length < safeLimit) {
    const titleRows = stmt(
      db,
      `SELECT id, title, COALESCE(space, 'chat') AS space, updated_at FROM threads
       WHERE title LIKE ? AND COALESCE(archived, 0) = 0 ORDER BY updated_at DESC LIMIT ?`
    ).all(`%${trimmed}%`, safeLimit) as unknown as Array<{
      id: string
      title: string
      space: string
      updated_at: string
    }>
    for (const t of titleRows) {
      if (seen.has(t.id)) continue
      seen.add(t.id)
      deduped.push({
        threadId: t.id,
        threadTitle: t.title,
        space: t.space === "code" ? "code" : "chat",
        snippet: "",
        updatedAt: t.updated_at,
      })
      if (deduped.length >= safeLimit) break
    }
  }
  return deduped
}
