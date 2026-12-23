import { v4 as uuidv4 } from "uuid"
import { getDb } from "@/server/db/core/connection"
import { normalizeProviderId, nowIso, stmt } from "@/server/db/core/primitives"

export interface RequestUsageRecord {
  id: string
  threadId: string
  sessionId: string | null
  runId: string | null
  runOrdinal: number
  requestSequence: number
  purpose: "main" | "compaction" | "research" | "retrieval"
  provider: string
  requestedModel: string
  servedModel: string | null
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  costUsd: number
  cacheMissRateUsd?: number | null
  stopReason: string | null
  prefixHash: string | null
  createdAt: string
}

type RecordInput = Pick<RequestUsageRecord, "threadId" | "purpose" | "provider" | "requestedModel"> &
  Partial<
    Omit<RequestUsageRecord, "id" | "createdAt" | "threadId" | "purpose" | "provider" | "requestedModel">
  >

const columns = `id, thread_id AS threadId, session_id AS sessionId, run_id AS runId,
  run_ordinal AS runOrdinal, request_sequence AS requestSequence, purpose, provider,
  requested_model AS requestedModel, served_model AS servedModel, input_tokens AS inputTokens,
  output_tokens AS outputTokens, cache_read_tokens AS cacheReadTokens, cache_write_tokens AS cacheWriteTokens,
  cost_usd AS costUsd, cache_miss_rate_usd AS cacheMissRateUsd, stop_reason AS stopReason, prefix_hash AS prefixHash, created_at AS createdAt`

export function recordRequestUsage(input: RecordInput): RequestUsageRecord {
  return stmt(
    getDb(),
    `INSERT INTO agent_request_usage (
      id, thread_id, session_id, run_id, run_ordinal, request_sequence, purpose, provider,
      requested_model, served_model, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
      cost_usd, cache_miss_rate_usd, stop_reason, prefix_hash, created_at
    ) VALUES (?, ?, ?, ?, ?, COALESCE(?, (
      SELECT COALESCE(MAX(request_sequence), 0) + 1 FROM agent_request_usage WHERE run_id = ?
    )), ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING ${columns}`
  ).get(
    uuidv4(),
    input.threadId,
    input.sessionId ?? null,
    input.runId ?? null,
    input.runOrdinal ?? 0,
    input.requestSequence ?? null,
    input.runId ?? null,
    input.purpose,
    normalizeProviderId(input.provider),
    input.requestedModel,
    input.servedModel ?? null,
    input.inputTokens ?? 0,
    input.outputTokens ?? 0,
    input.cacheReadTokens ?? 0,
    input.cacheWriteTokens ?? 0,
    input.costUsd ?? 0,
    input.cacheMissRateUsd ?? null,
    input.stopReason ?? null,
    input.prefixHash ?? null,
    nowIso()
  ) as unknown as RequestUsageRecord
}

export function listRequestUsageForThread(threadId: string): RequestUsageRecord[] {
  return stmt(
    getDb(),
    `SELECT ${columns} FROM agent_request_usage WHERE thread_id = ? ORDER BY created_at, rowid`
  ).all(threadId) as unknown as RequestUsageRecord[]
}

export function listRequestUsageForRun(runId: string): RequestUsageRecord[] {
  return stmt(
    getDb(),
    `SELECT ${columns} FROM agent_request_usage WHERE run_id = ? ORDER BY request_sequence, rowid`
  ).all(runId) as unknown as RequestUsageRecord[]
}
