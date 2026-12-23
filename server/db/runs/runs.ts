import { v4 as uuidv4 } from "uuid"
import type { RunStatus, RunSummary, ThreadUsageTelemetry } from "@/shared/contracts/runs/status"
import { dynamicUpdate, nowIso, stmt } from "@/server/db/core/primitives"
import { getDb } from "@/server/db/core/connection"
import { getAgentSession } from "@/server/db/agents/sessions"

// ── Runs & Usage Telemetry ───────────────────────────────────────────────────

type RunRow = {
  id: string
  thread_id: string
  ordinal: number
  parent_run_id: string | null
  agent_id: string
  provider: string
  model: string
  status: string
  user_message_id: string | null
  assistant_message_id: string | null
  agent_session_id: string | null
  input_tokens: number
  output_tokens: number
  cache_read_tokens: number
  cache_write_tokens: number
  failed_before_output: number
  error_message: string | null
  started_at: string | null
  completed_at: string | null
  created_at: string
}

const mapRun = (r: RunRow): RunSummary => ({
  id: r.id,
  threadId: r.thread_id,
  ordinal: Number(r.ordinal),
  agentId: r.agent_id,
  provider: r.provider,
  model: r.model,
  status: r.status as RunStatus,
  userMessageId: r.user_message_id ?? null,
  assistantMessageId: r.assistant_message_id ?? null,
  inputTokens: Number(r.input_tokens || 0),
  outputTokens: Number(r.output_tokens || 0),
  cacheReadTokens: Number(r.cache_read_tokens || 0),
  cacheWriteTokens: Number(r.cache_write_tokens || 0),
  failedBeforeOutput: Boolean(r.failed_before_output),
  errorMessage: r.error_message ?? null,
  startedAt: r.started_at ?? null,
  completedAt: r.completed_at ?? null,
  createdAt: r.created_at,
})

export function getNextRunOrdinal(threadId: string): number {
  const row = stmt(getDb(), "SELECT COALESCE(MAX(ordinal), 0) AS max_ord FROM runs WHERE thread_id = ?").get(
    threadId
  ) as { max_ord: number } | undefined
  return Number(row?.max_ord || 0) + 1
}

export function getCurrentActiveMaxOrdinal(threadId: string): number {
  const row = stmt(
    getDb(),
    "SELECT COALESCE(MAX(ordinal), 0) AS max_ord FROM runs WHERE thread_id = ? AND status != 'rolled_back'"
  ).get(threadId) as { max_ord: number } | undefined
  return Number(row?.max_ord || 0)
}

export function createRun(opts: {
  id?: string
  threadId: string
  ordinal?: number
  parentRunId?: string | null
  agentId: string
  provider: string
  model: string
  status?: RunStatus
  failedBeforeOutput?: boolean
  userMessageId?: string | null
  assistantMessageId?: string | null
  agentSessionId?: string | null
}): RunSummary {
  const id = opts.id || uuidv4()
  const ordinal = opts.ordinal ?? getNextRunOrdinal(opts.threadId)
  const now = nowIso()
  const status: RunStatus = opts.status ?? "starting"
  stmt(
    getDb(),
    `INSERT INTO runs (
      id, thread_id, ordinal, parent_run_id, agent_id, provider, model, status, failed_before_output,
      user_message_id, assistant_message_id, agent_session_id,
      input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
      error_message, started_at, completed_at, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, 0, 0, NULL, ?, NULL, ?)`
  ).run(
    id,
    opts.threadId,
    ordinal,
    opts.parentRunId ?? null,
    opts.agentId,
    opts.provider,
    opts.model,
    status,
    opts.failedBeforeOutput ? 1 : 0,
    opts.userMessageId ?? null,
    opts.assistantMessageId ?? null,
    opts.agentSessionId ?? null,
    now,
    now
  )
  return {
    id,
    threadId: opts.threadId,
    ordinal,
    agentId: opts.agentId,
    provider: opts.provider,
    model: opts.model,
    status,
    userMessageId: opts.userMessageId ?? null,
    assistantMessageId: opts.assistantMessageId ?? null,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    failedBeforeOutput: opts.failedBeforeOutput ?? false,
    errorMessage: null,
    startedAt: now,
    completedAt: null,
    createdAt: now,
  }
}

export function getRun(runId: string): RunSummary | null {
  const row = stmt(getDb(), "SELECT * FROM runs WHERE id = ?").get(runId) as RunRow | undefined
  return row ? mapRun(row) : null
}

export function listRunsForThread(threadId: string): RunSummary[] {
  return (
    stmt(
      getDb(),
      "SELECT * FROM runs WHERE thread_id = ? AND status != 'rolled_back' ORDER BY ordinal ASC"
    ).all(threadId) as unknown as RunRow[]
  ).map(mapRun)
}

export function updateRun(
  runId: string,
  updates: {
    status?: RunStatus
    failedBeforeOutput?: boolean
    userMessageId?: string | null
    assistantMessageId?: string | null
    agentSessionId?: string | null
    inputTokens?: number
    outputTokens?: number
    cacheReadTokens?: number
    cacheWriteTokens?: number
    errorMessage?: string | null
    completedAt?: string | null
  }
): RunSummary | null {
  const row = dynamicUpdate<typeof updates, RunRow>(
    getDb(),
    "runs",
    "id",
    runId,
    updates,
    {
      status: "status",
      failedBeforeOutput: ["failed_before_output", (v) => (v ? 1 : 0)],
      userMessageId: "user_message_id",
      assistantMessageId: "assistant_message_id",
      agentSessionId: "agent_session_id",
      inputTokens: "input_tokens",
      outputTokens: "output_tokens",
      cacheReadTokens: "cache_read_tokens",
      cacheWriteTokens: "cache_write_tokens",
      errorMessage: "error_message",
      completedAt: "completed_at",
    },
    { returning: "*" }
  )
  return row ? mapRun(row) : null
}

export function computeThreadUsageTelemetry(
  threadId: string,
  activeAgentId: string,
  runs: ReadonlyArray<RunSummary>
): ThreadUsageTelemetry {
  let inputTokens = 0,
    outputTokens = 0,
    cacheReadTokens = 0,
    cacheWriteTokens = 0
  for (const r of runs) {
    inputTokens += r.inputTokens
    outputTokens += r.outputTokens
    cacheReadTokens += r.cacheReadTokens
    cacheWriteTokens += r.cacheWriteTokens
  }
  const auxiliary = stmt(
    getDb(),
    `SELECT COALESCE(SUM(input_tokens),0) AS inputTokens,
 COALESCE(SUM(output_tokens),0) AS outputTokens,
 COALESCE(SUM(cache_read_tokens),0) AS cacheReadTokens,
 COALESCE(SUM(cache_write_tokens),0) AS cacheWriteTokens
 FROM agent_request_usage WHERE thread_id=? AND purpose IN ('compaction','retrieval')`
  ).get(threadId) as Pick<
    ThreadUsageTelemetry,
    "inputTokens" | "outputTokens" | "cacheReadTokens" | "cacheWriteTokens"
  >
  inputTokens += auxiliary.inputTokens
  outputTokens += auxiliary.outputTokens
  cacheReadTokens += auxiliary.cacheReadTokens
  cacheWriteTokens += auxiliary.cacheWriteTokens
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
