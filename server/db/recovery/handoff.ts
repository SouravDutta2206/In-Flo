import { v4 as uuidv4 } from "uuid"
import { dynamicUpdate, stmt } from "@/server/db/core/statements"
import { getDb } from "@/server/db/core/connection"
import { nowIso, safeJsonParse } from "@/server/db/core/serialization"

// ── Context Handoffs ─────────────────────────────────────────────────────────

export interface ContextHandoffRecord {
  id: string
  threadId: string
  targetRunId: string
  fromAgentIds: string[]
  toAgentSessionId: string
  strategy: "full_thread_summary" | "delta_since_target_last_seen" | "resume_fallback"
  coveredFromOrdinal: number
  coveredToOrdinal: number
  selectedMessageIds: string[]
  omittedMessageIds: string[]
  renderedText: string
  deliveryStatus: "pending" | "inline" | "injected" | "superseded"
  deliveryNativeSessionId: string | null
  createdAt: string
  updatedAt: string
}

type HandoffRow = {
  id: string
  thread_id: string
  target_run_id: string
  from_agent_ids_json: string
  to_agent_session_id: string
  strategy: string
  covered_from_ordinal: number
  covered_to_ordinal: number
  selected_message_ids_json: string
  omitted_message_ids_json: string
  rendered_text: string
  delivery_status: string
  delivery_native_session_id: string | null
  created_at: string
  updated_at: string
}

const mapHandoff = (r: HandoffRow): ContextHandoffRecord => ({
  id: r.id,
  threadId: r.thread_id,
  targetRunId: r.target_run_id,
  fromAgentIds: safeJsonParse<string[]>(r.from_agent_ids_json, []),
  toAgentSessionId: r.to_agent_session_id,
  strategy: r.strategy as ContextHandoffRecord["strategy"],
  coveredFromOrdinal: Number(r.covered_from_ordinal),
  coveredToOrdinal: Number(r.covered_to_ordinal),
  selectedMessageIds: safeJsonParse<string[]>(r.selected_message_ids_json, []),
  omittedMessageIds: safeJsonParse<string[]>(r.omitted_message_ids_json, []),
  renderedText: r.rendered_text,
  deliveryStatus: r.delivery_status as ContextHandoffRecord["deliveryStatus"],
  deliveryNativeSessionId: r.delivery_native_session_id ?? null,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
})

export function createContextHandoff(opts: {
  threadId: string
  targetRunId: string
  fromAgentIds: string[]
  toAgentSessionId: string
  strategy: ContextHandoffRecord["strategy"]
  coveredFromOrdinal: number
  coveredToOrdinal: number
  selectedMessageIds: string[]
  omittedMessageIds: string[]
  renderedText: string
  deliveryStatus?: ContextHandoffRecord["deliveryStatus"]
  deliveryNativeSessionId?: string | null
}): ContextHandoffRecord {
  const id = uuidv4()
  const now = nowIso()
  const deliveryStatus = opts.deliveryStatus ?? "pending"
  const deliveryNativeSessionId = opts.deliveryNativeSessionId ?? null
  stmt(
    getDb(),
    `INSERT INTO context_handoffs (
      id, thread_id, target_run_id, from_agent_ids_json, to_agent_session_id,
      strategy, covered_from_ordinal, covered_to_ordinal, selected_message_ids_json,
      omitted_message_ids_json, rendered_text, delivery_status, delivery_native_session_id, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    id,
    opts.threadId,
    opts.targetRunId,
    JSON.stringify(opts.fromAgentIds),
    opts.toAgentSessionId,
    opts.strategy,
    opts.coveredFromOrdinal,
    opts.coveredToOrdinal,
    JSON.stringify(opts.selectedMessageIds),
    JSON.stringify(opts.omittedMessageIds),
    opts.renderedText,
    deliveryStatus,
    deliveryNativeSessionId,
    now,
    now
  )
  return {
    id,
    ...opts,
    deliveryStatus,
    deliveryNativeSessionId,
    createdAt: now,
    updatedAt: now,
  }
}

export function updateContextHandoff(
  handoffId: string,
  updates: {
    deliveryStatus?: ContextHandoffRecord["deliveryStatus"]
    deliveryNativeSessionId?: string | null
  }
): void {
  dynamicUpdate(
    getDb(),
    "context_handoffs",
    "id",
    handoffId,
    updates,
    { deliveryStatus: "delivery_status", deliveryNativeSessionId: "delivery_native_session_id" },
    { touchUpdatedAt: true }
  )
}

export function getPendingHandoffForSession(
  threadId: string,
  agentSessionId: string
): ContextHandoffRecord | null {
  const row = stmt(
    getDb(),
    "SELECT * FROM context_handoffs WHERE thread_id = ? AND to_agent_session_id = ? AND delivery_status = 'pending' ORDER BY created_at DESC LIMIT 1"
  ).get(threadId, agentSessionId) as HandoffRow | undefined
  return row ? mapHandoff(row) : null
}

export function supersedePendingHandoffs(threadId: string, agentSessionId?: string): void {
  const db = getDb()
  if (agentSessionId) {
    stmt(
      db,
      "UPDATE context_handoffs SET delivery_status = 'superseded', updated_at = ? WHERE thread_id = ? AND to_agent_session_id = ? AND delivery_status = 'pending'"
    ).run(nowIso(), threadId, agentSessionId)
  } else {
    stmt(
      db,
      "UPDATE context_handoffs SET delivery_status = 'superseded', updated_at = ? WHERE thread_id = ? AND delivery_status = 'pending'"
    ).run(nowIso(), threadId)
  }
}
