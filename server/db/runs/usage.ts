import type { RunSummary, ThreadUsageTelemetry } from "@/shared/contracts/runs/status"
import { stmt } from "@/server/db/core/statements"
import { getDb } from "@/server/db/core/connection"
import { getAgentSession } from "@/server/db/agents/sessions"

function buildUsageTelemetry(
  threadId: string,
  activeAgentId: string,
  inputTokens: number,
  outputTokens: number,
  cacheReadTokens: number,
  cacheWriteTokens: number
): ThreadUsageTelemetry {
  const denom = inputTokens + cacheReadTokens + cacheWriteTokens
  const session = getAgentSession(threadId, activeAgentId || "builtin")
  return {
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    cacheHitRatio: denom > 0 ? cacheReadTokens / denom : null,
    usedTokens: session?.contextUsage?.usedTokens,
    maxTokens: session?.contextUsage?.maxTokens,
  }
}

export function computeThreadUsageTelemetry(
  threadId: string,
  activeAgentId: string,
  runs: ReadonlyArray<RunSummary>
): ThreadUsageTelemetry {
  let inp = 0,
    out = 0,
    cr = 0,
    cw = 0
  for (const r of runs) {
    inp += r.inputTokens
    out += r.outputTokens
    cr += r.cacheReadTokens
    cw += r.cacheWriteTokens
  }
  return buildUsageTelemetry(threadId, activeAgentId, inp, out, cr, cw)
}

export function getThreadUsageTelemetry(threadId: string): ThreadUsageTelemetry {
  const db = getDb()
  const agg = stmt(
    db,
    `SELECT COALESCE(SUM(input_tokens), 0) AS inp, COALESCE(SUM(output_tokens), 0) AS out,
       COALESCE(SUM(cache_read_tokens), 0) AS cr, COALESCE(SUM(cache_write_tokens), 0) AS cw
     FROM runs WHERE thread_id = ? AND status != 'rolled_back'`
  ).get(threadId) as { inp: number; out: number; cr: number; cw: number }
  const threadRow = stmt(db, "SELECT active_agent_id FROM threads WHERE id = ?").get(threadId) as
    { active_agent_id: string | null } | undefined
  return buildUsageTelemetry(
    threadId,
    threadRow?.active_agent_id || "builtin",
    Number(agg?.inp || 0),
    Number(agg?.out || 0),
    Number(agg?.cr || 0),
    Number(agg?.cw || 0)
  )
}
