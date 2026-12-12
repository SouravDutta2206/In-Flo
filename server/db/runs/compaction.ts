import { v4 as uuidv4 } from "uuid"
import { stmt } from "@/server/db/core/statements"
import { getDb } from "@/server/db/core/connection"
import { nowIso } from "@/server/db/core/serialization"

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
    "SELECT * FROM thread_compactions WHERE thread_id = ? AND agent_id = ? ORDER BY created_at DESC LIMIT 1"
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
    `INSERT INTO thread_compactions (id, thread_id, agent_id, compacted_through_message_id, compacted_through_ordinal, summary_text, estimated_tokens, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    id,
    opts.threadId,
    agentId,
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
