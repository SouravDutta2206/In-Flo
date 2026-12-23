import { v4 as uuidv4 } from "uuid"
import { nowIso, stmt } from "@/server/db/core/primitives"
import { getDb } from "@/server/db/core/connection"

// ── Compactions & Rollback ───────────────────────────────────────────────────

export interface ThreadCompactionRecord {
  id: string
  threadId: string
  agentId: string
  compactedThroughMessageId: string
  compactedThroughOrdinal: number
  summaryText: string
  estimatedTokens: number
  createdAt: string
}

type CompactionRow = {
  id: string
  thread_id: string
  agent_id: string
  compacted_through_message_id: string
  compacted_through_ordinal: number
  summary_text: string
  estimated_tokens: number
  created_at: string
}

export function getLatestCompaction(threadId: string, agentId = "builtin"): ThreadCompactionRecord | null {
  const r = stmt(
    getDb(),
    "SELECT c.* FROM thread_compactions c JOIN threads t ON t.id = c.thread_id WHERE c.thread_id = ? AND c.agent_id = ? AND (COALESCE(t.context_cleared_after_ordinal, 0) = 0 OR c.compacted_through_ordinal > t.context_cleared_after_ordinal) ORDER BY c.created_at DESC, c.rowid DESC LIMIT 1"
  ).get(threadId, agentId) as CompactionRow | undefined
  if (!r) return null
  return {
    id: r.id,
    threadId: r.thread_id,
    agentId: r.agent_id,
    compactedThroughMessageId: r.compacted_through_message_id,
    compactedThroughOrdinal: Number(r.compacted_through_ordinal),
    summaryText: r.summary_text,
    estimatedTokens: Number(r.estimated_tokens || 0),
    createdAt: r.created_at,
  }
}

export function saveThreadCompaction(opts: {
  threadId: string
  agentId?: string
  transcriptEntryId?: string
  compactedThroughMessageId: string
  compactedThroughOrdinal: number
  summaryText: string
  estimatedTokens: number
}): ThreadCompactionRecord {
  const id = uuidv4()
  const now = nowIso()
  const agentId = opts.agentId || "builtin"
  stmt(
    getDb(),
    `INSERT INTO thread_compactions (id, thread_id, agent_id, transcript_entry_id, compacted_through_message_id, compacted_through_ordinal, summary_text, estimated_tokens, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    id,
    opts.threadId,
    agentId,
    opts.transcriptEntryId ?? null,
    opts.compactedThroughMessageId,
    opts.compactedThroughOrdinal,
    opts.summaryText,
    opts.estimatedTokens,
    now
  )
  return {
    id,
    threadId: opts.threadId,
    agentId,
    compactedThroughMessageId: opts.compactedThroughMessageId,
    compactedThroughOrdinal: opts.compactedThroughOrdinal,
    summaryText: opts.summaryText,
    estimatedTokens: opts.estimatedTokens,
    createdAt: now,
  }
}
