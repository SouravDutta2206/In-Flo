import { v4 as uuidv4 } from "uuid"
import type {
  AcpConfigOption,
  AgentAuthDriverKind,
  AgentAuthStatus,
  AgentCapabilities,
  AgentKind,
  CheckpointSummary,
  ExternalAgentConfig,
  QueuedTurn,
  RunStatus,
  RunSummary,
  ThreadUsageTelemetry,
  UploadedFileContext,
} from "@/types/agent"
import {
  dynamicUpdate,
  getDb,
  nowIso,
  runInTransaction,
  safeJsonParse,
  stmt,
  toInt,
  toJson,
  toOptJson,
} from "./connection"

// ── External Agents ──────────────────────────────────────────────────────────

type CapabilitiesCacheBlob = {
  capabilities?: AgentCapabilities | null
  advertisedConfigOptions?: AcpConfigOption[]
  binaryDetected?: boolean
  binaryVersion?: string | null
}

type ExternalAgentRow = {
  id: string; name: string; kind: string; command: string; args_json: string; env_json: string
  secret_env_keys_json: string; auth_driver: string; auth_method_id: string | null
  auth_config_json: string; auth_status_json: string | null; enabled: number; is_preset: number
  icon: string | null; default_model: string | null; capabilities_cache_json: string | null
  last_probed_at: string | null; created_at: string; updated_at: string
}

function mapExternalAgent(r: ExternalAgentRow): ExternalAgentConfig {
  const cache = safeJsonParse<CapabilitiesCacheBlob>(r.capabilities_cache_json, {})
  return {
    id: r.id,
    name: r.name,
    kind: (r.kind === "native_claude" || r.kind === "native_codex" ? r.kind : "acp") as Exclude<AgentKind, "builtin">,
    command: r.command,
    args: safeJsonParse<string[]>(r.args_json, []),
    env: safeJsonParse<Record<string, string>>(r.env_json, {}),
    secretEnvKeys: safeJsonParse<string[]>(r.secret_env_keys_json, []),
    authDriver: (r.auth_driver || "opencode") as AgentAuthDriverKind,
    authMethodId: r.auth_method_id ?? null,
    authConfig: safeJsonParse<Record<string, string>>(r.auth_config_json, {}),
    authStatus: safeJsonParse<AgentAuthStatus | null>(r.auth_status_json, null),
    enabled: Boolean(r.enabled),
    isPreset: Boolean(r.is_preset),
    icon: r.icon ?? null,
    defaultModel: r.default_model ?? null,
    capabilities: cache.capabilities ?? null,
    advertisedConfigOptions: Array.isArray(cache.advertisedConfigOptions) ? cache.advertisedConfigOptions : [],
    lastProbedAt: r.last_probed_at ?? null,
    binaryDetected: cache.binaryDetected,
    binaryVersion: cache.binaryVersion ?? null,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  }
}

export function listExternalAgents(): ExternalAgentConfig[] {
  return (stmt(getDb(), "SELECT * FROM external_agents ORDER BY is_preset DESC, created_at ASC").all() as unknown as ExternalAgentRow[]).map(mapExternalAgent)
}

export function getExternalAgent(agentId: string): ExternalAgentConfig | null {
  const row = stmt(getDb(), "SELECT * FROM external_agents WHERE id = ?").get(agentId) as ExternalAgentRow | undefined
  return row ? mapExternalAgent(row) : null
}

export function updateExternalAgent(
  agentId: string,
  updates: {
    name?: string; command?: string; args?: string[]; env?: Record<string, string>
    secretEnvKeys?: string[]; authDriver?: AgentAuthDriverKind; authMethodId?: string | null
    authConfig?: Record<string, string>; authStatus?: AgentAuthStatus | null; enabled?: boolean
    defaultModel?: string | null; capabilities?: AgentCapabilities | null
    advertisedConfigOptions?: AcpConfigOption[]; binaryDetected?: boolean
    binaryVersion?: string | null; lastProbedAt?: string | null
  }
): ExternalAgentConfig | null {
  const db = getDb()
  let capabilitiesCacheJson: string | undefined
  if (
    updates.capabilities !== undefined ||
    updates.advertisedConfigOptions !== undefined ||
    updates.binaryDetected !== undefined ||
    updates.binaryVersion !== undefined
  ) {
    const existing = stmt(db, "SELECT capabilities_cache_json FROM external_agents WHERE id = ?").get(agentId) as
      | { capabilities_cache_json: string | null }
      | undefined
    if (!existing) return null
    const prev = safeJsonParse<CapabilitiesCacheBlob>(existing.capabilities_cache_json, {})
    capabilitiesCacheJson = JSON.stringify({
      capabilities: updates.capabilities !== undefined ? updates.capabilities : prev.capabilities ?? null,
      advertisedConfigOptions: updates.advertisedConfigOptions !== undefined ? updates.advertisedConfigOptions : prev.advertisedConfigOptions ?? [],
      binaryDetected: updates.binaryDetected !== undefined ? updates.binaryDetected : prev.binaryDetected,
      binaryVersion: updates.binaryVersion !== undefined ? updates.binaryVersion : prev.binaryVersion ?? null,
    })
  }

  const row = dynamicUpdate<typeof updates & { capabilitiesCacheJson?: string }, ExternalAgentRow>(
    db, "external_agents", "id", agentId, { ...updates, capabilitiesCacheJson },
    {
      name: "name", command: "command", args: ["args_json", toJson], env: ["env_json", toJson],
      secretEnvKeys: ["secret_env_keys_json", (v) => JSON.stringify(Array.from(new Set(v)))],
      authDriver: "auth_driver", authMethodId: "auth_method_id", authConfig: ["auth_config_json", toJson],
      authStatus: ["auth_status_json", toOptJson], enabled: ["enabled", toInt],
      defaultModel: "default_model", lastProbedAt: "last_probed_at",
      capabilitiesCacheJson: "capabilities_cache_json",
    },
    { touchUpdatedAt: true, returning: "*" }
  )
  return row ? mapExternalAgent(row) : null
}

// ── Agent Sessions ───────────────────────────────────────────────────────────

export interface AgentSessionRecord {
  id: string; threadId: string; agentId: string; driverKind: AgentKind
  nativeSessionId: string | null; workspacePath: string | null
  status: "idle" | "active" | "broken" | "closed"; lastSyncedMessageId: string | null
  lastSyncedRunOrdinal: number; negotiatedCapabilities: AgentCapabilities | null
  configOptions: AcpConfigOption[]
  contextUsage: { usedTokens?: number; maxTokens?: number; cacheHitRatio?: number } | null
  builtinTranscriptJson: string | null; builtinSystemDate: string | null
  createdAt: string; updatedAt: string
}

type AgentSessionRow = {
  id: string; thread_id: string; agent_id: string; driver_kind: string
  native_session_id: string | null; workspace_path: string | null; status: string
  last_synced_message_id: string | null; last_synced_run_ordinal: number
  negotiated_capabilities_json: string | null; config_options_json: string | null
  context_usage_json: string | null; builtin_transcript_json: string | null
  builtin_system_date: string | null; created_at: string; updated_at: string
}

const mapSession = (r: AgentSessionRow): AgentSessionRecord => ({
  id: r.id, threadId: r.thread_id, agentId: r.agent_id,
  driverKind: (r.driver_kind || "builtin") as AgentKind,
  nativeSessionId: r.native_session_id ?? null, workspacePath: r.workspace_path ?? null,
  status: (r.status || "idle") as AgentSessionRecord["status"],
  lastSyncedMessageId: r.last_synced_message_id ?? null,
  lastSyncedRunOrdinal: Number(r.last_synced_run_ordinal || 0),
  negotiatedCapabilities: safeJsonParse<AgentCapabilities | null>(r.negotiated_capabilities_json, null),
  configOptions: safeJsonParse<AcpConfigOption[]>(r.config_options_json, []),
  contextUsage: safeJsonParse<AgentSessionRecord["contextUsage"]>(r.context_usage_json, null),
  builtinTranscriptJson: r.builtin_transcript_json ?? null,
  builtinSystemDate: r.builtin_system_date ?? null,
  createdAt: r.created_at, updatedAt: r.updated_at,
})

export function getAgentSession(threadId: string, agentId: string): AgentSessionRecord | null {
  const row = stmt(getDb(), "SELECT * FROM agent_sessions WHERE thread_id = ? AND agent_id = ?").get(threadId, agentId) as AgentSessionRow | undefined
  return row ? mapSession(row) : null
}

export function listAgentSessionsForThread(threadId: string): AgentSessionRecord[] {
  return (stmt(getDb(), "SELECT * FROM agent_sessions WHERE thread_id = ?").all(threadId) as unknown as AgentSessionRow[]).map(mapSession)
}

export function getOrCreateAgentSession(opts: {
  threadId: string; agentId: string; driverKind: AgentKind; workspacePath: string | null
}): AgentSessionRecord {
  const existing = getAgentSession(opts.threadId, opts.agentId)
  if (existing) return existing
  const id = uuidv4()
  const now = nowIso()
  stmt(
    getDb(),
    `INSERT INTO agent_sessions (
      id, thread_id, agent_id, driver_kind, native_session_id, workspace_path,
      status, last_synced_message_id, last_synced_run_ordinal, created_at, updated_at
    ) VALUES (?, ?, ?, ?, NULL, ?, 'idle', NULL, 0, ?, ?)`
  ).run(id, opts.threadId, opts.agentId, opts.driverKind, opts.workspacePath, now, now)
  return {
    id, threadId: opts.threadId, agentId: opts.agentId, driverKind: opts.driverKind,
    nativeSessionId: null, workspacePath: opts.workspacePath, status: "idle",
    lastSyncedMessageId: null, lastSyncedRunOrdinal: 0, negotiatedCapabilities: null,
    configOptions: [], contextUsage: null, builtinTranscriptJson: null, builtinSystemDate: null,
    createdAt: now, updatedAt: now,
  }
}

export function updateAgentSession(
  sessionId: string,
  updates: Partial<Pick<
    AgentSessionRecord,
    | "nativeSessionId" | "workspacePath" | "status" | "lastSyncedMessageId" | "lastSyncedRunOrdinal"
    | "negotiatedCapabilities" | "configOptions" | "contextUsage" | "builtinTranscriptJson" | "builtinSystemDate"
  >>
): AgentSessionRecord | null {
  const row = dynamicUpdate<typeof updates, AgentSessionRow>(
    getDb(), "agent_sessions", "id", sessionId, updates,
    {
      nativeSessionId: "native_session_id", workspacePath: "workspace_path", status: "status",
      lastSyncedMessageId: "last_synced_message_id", lastSyncedRunOrdinal: "last_synced_run_ordinal",
      negotiatedCapabilities: ["negotiated_capabilities_json", toOptJson],
      configOptions: ["config_options_json", toJson], contextUsage: ["context_usage_json", toOptJson],
      builtinTranscriptJson: "builtin_transcript_json", builtinSystemDate: "builtin_system_date",
    },
    { touchUpdatedAt: true, returning: "*" }
  )
  return row ? mapSession(row) : null
}

export function resetAgentSessionsForThread(threadId: string): void {
  const db = getDb()
  stmt(db, "DELETE FROM thread_compactions WHERE thread_id = ?").run(threadId)
  stmt(
    db,
    `UPDATE agent_sessions SET native_session_id = NULL, status = 'idle', last_synced_message_id = NULL,
       last_synced_run_ordinal = 0, builtin_transcript_json = NULL, builtin_system_date = NULL, context_usage_json = NULL, updated_at = ?
     WHERE thread_id = ?`
  ).run(nowIso(), threadId)
}

// ── Runs & Usage Telemetry ───────────────────────────────────────────────────

type RunRow = {
  id: string; thread_id: string; ordinal: number; parent_run_id: string | null; agent_id: string
  provider: string; model: string; status: string; user_message_id: string | null
  assistant_message_id: string | null; agent_session_id: string | null
  input_tokens: number; output_tokens: number; cache_read_tokens: number; cache_write_tokens: number
  error_message: string | null; started_at: string | null; completed_at: string | null; created_at: string
}

const mapRun = (r: RunRow): RunSummary => ({
  id: r.id, threadId: r.thread_id, ordinal: Number(r.ordinal), agentId: r.agent_id,
  provider: r.provider, model: r.model, status: r.status as RunStatus,
  userMessageId: r.user_message_id ?? null, assistantMessageId: r.assistant_message_id ?? null,
  inputTokens: Number(r.input_tokens || 0), outputTokens: Number(r.output_tokens || 0),
  cacheReadTokens: Number(r.cache_read_tokens || 0), cacheWriteTokens: Number(r.cache_write_tokens || 0),
  errorMessage: r.error_message ?? null, startedAt: r.started_at ?? null,
  completedAt: r.completed_at ?? null, createdAt: r.created_at,
})

export function getNextRunOrdinal(threadId: string): number {
  const row = stmt(getDb(), "SELECT COALESCE(MAX(ordinal), 0) AS max_ord FROM runs WHERE thread_id = ?").get(threadId) as { max_ord: number } | undefined
  return Number(row?.max_ord || 0) + 1
}

export function getCurrentActiveMaxOrdinal(threadId: string): number {
  const row = stmt(getDb(), "SELECT COALESCE(MAX(ordinal), 0) AS max_ord FROM runs WHERE thread_id = ? AND status != 'rolled_back'").get(threadId) as { max_ord: number } | undefined
  return Number(row?.max_ord || 0)
}

export function createRun(opts: {
  id?: string; threadId: string; ordinal?: number; parentRunId?: string | null; agentId: string
  provider: string; model: string; status?: RunStatus; userMessageId?: string | null
  assistantMessageId?: string | null; agentSessionId?: string | null
}): RunSummary {
  const id = opts.id || uuidv4()
  const ordinal = opts.ordinal ?? getNextRunOrdinal(opts.threadId)
  const now = nowIso()
  const status: RunStatus = opts.status ?? "starting"
  stmt(
    getDb(),
    `INSERT INTO runs (
      id, thread_id, ordinal, parent_run_id, agent_id, provider, model, status,
      user_message_id, assistant_message_id, agent_session_id,
      input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
      error_message, started_at, completed_at, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, 0, 0, NULL, ?, NULL, ?)`
  ).run(
    id, opts.threadId, ordinal, opts.parentRunId ?? null, opts.agentId, opts.provider, opts.model,
    status, opts.userMessageId ?? null, opts.assistantMessageId ?? null, opts.agentSessionId ?? null, now, now
  )
  return {
    id, threadId: opts.threadId, ordinal, agentId: opts.agentId, provider: opts.provider, model: opts.model,
    status, userMessageId: opts.userMessageId ?? null, assistantMessageId: opts.assistantMessageId ?? null,
    inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0,
    errorMessage: null, startedAt: now, completedAt: null, createdAt: now,
  }
}

export function getRun(runId: string): RunSummary | null {
  const row = stmt(getDb(), "SELECT * FROM runs WHERE id = ?").get(runId) as RunRow | undefined
  return row ? mapRun(row) : null
}

export function listRunsForThread(threadId: string): RunSummary[] {
  return (stmt(getDb(), "SELECT * FROM runs WHERE thread_id = ? AND status != 'rolled_back' ORDER BY ordinal ASC").all(threadId) as unknown as RunRow[]).map(mapRun)
}

export function updateRun(
  runId: string,
  updates: {
    status?: RunStatus; userMessageId?: string | null; assistantMessageId?: string | null
    agentSessionId?: string | null; inputTokens?: number; outputTokens?: number
    cacheReadTokens?: number; cacheWriteTokens?: number; errorMessage?: string | null; completedAt?: string | null
  }
): RunSummary | null {
  const row = dynamicUpdate<typeof updates, RunRow>(
    getDb(), "runs", "id", runId, updates,
    {
      status: "status", userMessageId: "user_message_id", assistantMessageId: "assistant_message_id",
      agentSessionId: "agent_session_id", inputTokens: "input_tokens", outputTokens: "output_tokens",
      cacheReadTokens: "cache_read_tokens", cacheWriteTokens: "cache_write_tokens",
      errorMessage: "error_message", completedAt: "completed_at",
    },
    { returning: "*" }
  )
  return row ? mapRun(row) : null
}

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
    inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens,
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
  let inp = 0, out = 0, cr = 0, cw = 0
  for (const r of runs) { inp += r.inputTokens; out += r.outputTokens; cr += r.cacheReadTokens; cw += r.cacheWriteTokens }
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
  const threadRow = stmt(db, "SELECT active_agent_id FROM threads WHERE id = ?").get(threadId) as { active_agent_id: string | null } | undefined
  return buildUsageTelemetry(threadId, threadRow?.active_agent_id || "builtin", Number(agg?.inp || 0), Number(agg?.out || 0), Number(agg?.cr || 0), Number(agg?.cw || 0))
}

// ── Context Handoffs ─────────────────────────────────────────────────────────

export interface ContextHandoffRecord {
  id: string; threadId: string; targetRunId: string; fromAgentIds: string[]; toAgentSessionId: string
  strategy: "full_thread_summary" | "delta_since_target_last_seen" | "resume_fallback"
  coveredFromOrdinal: number; coveredToOrdinal: number; selectedMessageIds: string[]
  omittedMessageIds: string[]; renderedText: string
  deliveryStatus: "pending" | "inline" | "injected" | "superseded"
  deliveryNativeSessionId: string | null; createdAt: string; updatedAt: string
}

type HandoffRow = {
  id: string; thread_id: string; target_run_id: string; from_agent_ids_json: string
  to_agent_session_id: string; strategy: string; covered_from_ordinal: number; covered_to_ordinal: number
  selected_message_ids_json: string; omitted_message_ids_json: string; rendered_text: string
  delivery_status: string; delivery_native_session_id: string | null; created_at: string; updated_at: string
}

const mapHandoff = (r: HandoffRow): ContextHandoffRecord => ({
  id: r.id, threadId: r.thread_id, targetRunId: r.target_run_id,
  fromAgentIds: safeJsonParse<string[]>(r.from_agent_ids_json, []),
  toAgentSessionId: r.to_agent_session_id, strategy: r.strategy as ContextHandoffRecord["strategy"],
  coveredFromOrdinal: Number(r.covered_from_ordinal), coveredToOrdinal: Number(r.covered_to_ordinal),
  selectedMessageIds: safeJsonParse<string[]>(r.selected_message_ids_json, []),
  omittedMessageIds: safeJsonParse<string[]>(r.omitted_message_ids_json, []),
  renderedText: r.rendered_text, deliveryStatus: r.delivery_status as ContextHandoffRecord["deliveryStatus"],
  deliveryNativeSessionId: r.delivery_native_session_id ?? null, createdAt: r.created_at, updatedAt: r.updated_at,
})

export function createContextHandoff(opts: {
  threadId: string; targetRunId: string; fromAgentIds: string[]; toAgentSessionId: string
  strategy: ContextHandoffRecord["strategy"]; coveredFromOrdinal: number; coveredToOrdinal: number
  selectedMessageIds: string[]; omittedMessageIds: string[]; renderedText: string
  deliveryStatus?: ContextHandoffRecord["deliveryStatus"]; deliveryNativeSessionId?: string | null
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
    id, opts.threadId, opts.targetRunId, JSON.stringify(opts.fromAgentIds), opts.toAgentSessionId,
    opts.strategy, opts.coveredFromOrdinal, opts.coveredToOrdinal, JSON.stringify(opts.selectedMessageIds),
    JSON.stringify(opts.omittedMessageIds), opts.renderedText, deliveryStatus, deliveryNativeSessionId, now, now
  )
  return {
    id, ...opts, deliveryStatus, deliveryNativeSessionId, createdAt: now, updatedAt: now,
  }
}

export function updateContextHandoff(
  handoffId: string,
  updates: { deliveryStatus?: ContextHandoffRecord["deliveryStatus"]; deliveryNativeSessionId?: string | null }
): void {
  dynamicUpdate(
    getDb(), "context_handoffs", "id", handoffId, updates,
    { deliveryStatus: "delivery_status", deliveryNativeSessionId: "delivery_native_session_id" },
    { touchUpdatedAt: true }
  )
}

export function getPendingHandoffForSession(threadId: string, agentSessionId: string): ContextHandoffRecord | null {
  const row = stmt(
    getDb(),
    "SELECT * FROM context_handoffs WHERE thread_id = ? AND to_agent_session_id = ? AND delivery_status = 'pending' ORDER BY created_at DESC LIMIT 1"
  ).get(threadId, agentSessionId) as HandoffRow | undefined
  return row ? mapHandoff(row) : null
}

export function supersedePendingHandoffs(threadId: string, agentSessionId?: string): void {
  const db = getDb()
  if (agentSessionId) {
    stmt(db, "UPDATE context_handoffs SET delivery_status = 'superseded', updated_at = ? WHERE thread_id = ? AND to_agent_session_id = ? AND delivery_status = 'pending'").run(nowIso(), threadId, agentSessionId)
  } else {
    stmt(db, "UPDATE context_handoffs SET delivery_status = 'superseded', updated_at = ? WHERE thread_id = ? AND delivery_status = 'pending'").run(nowIso(), threadId)
  }
}

// ── Follow-up Queue ──────────────────────────────────────────────────────────

type QueuedRow = {
  deep_research: number; web_search: number
  id: string; thread_id: string; content: string; files_json: string; target_agent_id: string | null
  target_provider: string | null; target_model: string | null; config_overrides_json?: string | null
  position: number; status: string; created_at: string
}

const mapQueued = (r: QueuedRow): QueuedTurn => ({
  id: r.id, threadId: r.thread_id, content: r.content,
  files: safeJsonParse<UploadedFileContext[]>(r.files_json, []),
  targetAgentId: r.target_agent_id ?? null, targetProvider: r.target_provider ?? null,
  targetModel: r.target_model ?? null,
  deepResearch: Boolean(r.deep_research), webSearch: Boolean(r.web_search),
  configOverrides: r.config_overrides_json ? safeJsonParse<Record<string, string> | undefined>(r.config_overrides_json, undefined) : undefined,
  position: Number(r.position), createdAt: r.created_at,
})

export function listQueuedMessages(threadId: string): QueuedTurn[] {
  return (stmt(getDb(), "SELECT * FROM queued_messages WHERE thread_id = ? AND status = 'queued' ORDER BY position ASC, created_at ASC").all(threadId) as unknown as QueuedRow[]).map(mapQueued)
}

export function enqueueMessage(opts: {
  deepResearch?: boolean; webSearch?: boolean
  threadId: string; content: string; files?: UploadedFileContext[]; targetAgentId?: string | null
  targetProvider?: string | null; targetModel?: string | null; configOverrides?: Record<string, string>
}): QueuedTurn {
  const db = getDb()
  const id = uuidv4()
  const now = nowIso()
  const overridesJson = opts.configOverrides && Object.keys(opts.configOverrides).length > 0 ? JSON.stringify(opts.configOverrides) : null
  const position = runInTransaction(db, () => {
    const posRow = stmt(db, "SELECT COALESCE(MAX(position), 0) AS max_pos FROM queued_messages WHERE thread_id = ?").get(opts.threadId) as { max_pos: number } | undefined
    const nextPos = Number(posRow?.max_pos || 0) + 1
    stmt(
      db,
      `INSERT INTO queued_messages (
        id, thread_id, content, files_json, target_agent_id, target_provider, target_model, config_overrides_json,
        deep_research, web_search, position, status, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?)`
    ).run(id, opts.threadId, opts.content, JSON.stringify(opts.files || []), opts.targetAgentId ?? null,
      opts.targetProvider ?? null, opts.targetModel ?? null, overridesJson, toInt(opts.deepResearch), toInt(opts.webSearch), nextPos, now)
    return nextPos
  })
  return {
    id, threadId: opts.threadId, content: opts.content, files: opts.files || [],
    deepResearch: Boolean(opts.deepResearch), webSearch: Boolean(opts.webSearch),
    targetAgentId: opts.targetAgentId ?? null, targetProvider: opts.targetProvider ?? null,
    targetModel: opts.targetModel ?? null, configOverrides: opts.configOverrides, position, createdAt: now,
  }
}

export function updateQueuedMessage(threadId: string, queuedId: string, content: string): QueuedTurn | null {
  const row = stmt(getDb(), "UPDATE queued_messages SET content = ? WHERE id = ? AND thread_id = ? AND status = 'queued' RETURNING *").get(content, queuedId, threadId) as QueuedRow | undefined
  return row ? mapQueued(row) : null
}

export function removeQueuedMessage(threadId: string, queuedId: string): boolean {
  return Number(stmt(getDb(), "UPDATE queued_messages SET status = 'cancelled' WHERE id = ? AND thread_id = ? AND status = 'queued'").run(queuedId, threadId).changes) > 0
}

export function popNextQueuedMessage(threadId: string): QueuedTurn | null {
  const db = getDb()
  return runInTransaction(db, () => {
    const row = stmt(db, "SELECT * FROM queued_messages WHERE thread_id = ? AND status = 'queued' ORDER BY position ASC, created_at ASC LIMIT 1").get(threadId) as QueuedRow | undefined
    if (!row) return null
    stmt(db, "UPDATE queued_messages SET status = 'dispatching' WHERE id = ?").run(row.id)
    return mapQueued(row)
  })
}

export function markQueuedMessageDispatched(queuedId: string): void {
  stmt(getDb(), "DELETE FROM queued_messages WHERE id = ?").run(queuedId)
}

export function requeueDispatchingMessage(queuedId: string): void {
  stmt(getDb(), "UPDATE queued_messages SET status = 'queued' WHERE id = ?").run(queuedId)
}

export function setThreadQueueHeld(threadId: string, held: boolean): void {
  stmt(getDb(), "UPDATE threads SET queue_held = ? WHERE id = ?").run(held ? 1 : 0, threadId)
}

export function isThreadQueueHeld(threadId: string): boolean {
  const row = stmt(getDb(), "SELECT queue_held FROM threads WHERE id = ?").get(threadId) as { queue_held: number | null } | undefined
  return Boolean(row?.queue_held)
}

export function countQueuedMessages(threadId: string): number {
  const row = stmt(getDb(), "SELECT COUNT(*) AS cnt FROM queued_messages WHERE thread_id = ? AND status = 'queued'").get(threadId) as { cnt: number } | undefined
  return Number(row?.cnt || 0)
}

export function listThreadsWithQueuedMessages(): Array<{
  threadId: string; queuedCount: number; queueHeld: boolean; activeAgentId: string
}> {
  const rows = stmt(
    getDb(),
    `SELECT q.thread_id, COUNT(*) AS queued_count, COALESCE(t.queue_held, 0) AS queue_held,
       COALESCE(t.active_agent_id, 'builtin') AS active_agent_id
     FROM queued_messages q JOIN threads t ON t.id = q.thread_id
     WHERE q.status = 'queued' GROUP BY q.thread_id`
  ).all() as Array<{ thread_id: string; queued_count: number; queue_held: number; active_agent_id: string }>
  return rows.map((r) => ({
    threadId: r.thread_id, queuedCount: Number(r.queued_count),
    queueHeld: Boolean(r.queue_held), activeAgentId: r.active_agent_id || "builtin",
  }))
}

// ── Checkpoints ──────────────────────────────────────────────────────────────

export interface CheckpointRecord extends CheckpointSummary {
  workspacePath: string; gitRefBefore: string | null; gitRefAfter: string | null
}

type CheckpointRow = {
  id: string; thread_id: string; run_id: string; run_ordinal: number; workspace_path: string
  git_ref_before: string | null; git_ref_after: string | null; files_changed_json: string
  status: string; created_at: string
}

const mapCheckpoint = (r: CheckpointRow): CheckpointRecord => ({
  id: r.id, threadId: r.thread_id, runId: r.run_id, runOrdinal: Number(r.run_ordinal),
  workspacePath: r.workspace_path, gitRefBefore: r.git_ref_before ?? null,
  gitRefAfter: r.git_ref_after ?? null, filesChanged: safeJsonParse<string[]>(r.files_changed_json, []),
  status: r.status as CheckpointSummary["status"], createdAt: r.created_at,
})

export function createCheckpoint(opts: {
  threadId: string; runId: string; runOrdinal: number; workspacePath: string
  gitRefBefore?: string | null; status?: CheckpointSummary["status"]
}): CheckpointRecord {
  const id = uuidv4()
  const now = nowIso()
  const status = opts.status ?? "pending"
  const gitRefBefore = opts.gitRefBefore ?? null
  stmt(
    getDb(),
    `INSERT INTO checkpoints (id, thread_id, run_id, run_ordinal, workspace_path, git_ref_before, git_ref_after, files_changed_json, status, created_at)
     VALUES (?, ?, ?, ?, ?, ?, NULL, '[]', ?, ?)`
  ).run(id, opts.threadId, opts.runId, opts.runOrdinal, opts.workspacePath, gitRefBefore, status, now)
  return {
    id, threadId: opts.threadId, runId: opts.runId, runOrdinal: opts.runOrdinal,
    workspacePath: opts.workspacePath, gitRefBefore, gitRefAfter: null, filesChanged: [], status, createdAt: now,
  }
}

export function updateCheckpoint(
  checkpointId: string,
  updates: { gitRefBefore?: string | null; gitRefAfter?: string | null; filesChanged?: string[]; status?: CheckpointSummary["status"] }
): CheckpointRecord | null {
  const row = dynamicUpdate<typeof updates, CheckpointRow>(
    getDb(), "checkpoints", "id", checkpointId, updates,
    { gitRefBefore: "git_ref_before", gitRefAfter: "git_ref_after", filesChanged: ["files_changed_json", toJson], status: "status" },
    { returning: "*" }
  )
  return row ? mapCheckpoint(row) : null
}

export function listCheckpointsForThread(threadId: string): CheckpointSummary[] {
  return (stmt(getDb(), "SELECT * FROM checkpoints WHERE thread_id = ? AND status != 'rolled_back' ORDER BY run_ordinal ASC").all(threadId) as unknown as CheckpointRow[]).map((r) => {
    const { id, threadId: tId, runId, runOrdinal, filesChanged, status, createdAt } = mapCheckpoint(r)
    return { id, threadId: tId, runId, runOrdinal, filesChanged, status, createdAt }
  })
}

export function listFullCheckpointsForThread(threadId: string): CheckpointRecord[] {
  return (stmt(getDb(), "SELECT * FROM checkpoints WHERE thread_id = ? ORDER BY run_ordinal ASC").all(threadId) as unknown as CheckpointRow[]).map(mapCheckpoint)
}

export function getCheckpointForOrdinal(threadId: string, runOrdinal: number): CheckpointRecord | null {
  const row = stmt(
    getDb(),
    "SELECT * FROM checkpoints WHERE thread_id = ? AND run_ordinal = ? AND status != 'rolled_back' ORDER BY created_at DESC LIMIT 1"
  ).get(threadId, runOrdinal) as CheckpointRow | undefined
  return row ? mapCheckpoint(row) : null
}

// ── Compactions & Rollback ───────────────────────────────────────────────────

export interface ThreadCompactionRecord {
  id: string; threadId: string; agentId: string; compactedThroughMessageId: string
  compactedThroughOrdinal: number; summaryText: string; estimatedTokens: number; createdAt: string
}

type CompactionRow = {
  id: string; thread_id: string; agent_id: string; compacted_through_message_id: string
  compacted_through_ordinal: number; summary_text: string; estimated_tokens: number; created_at: string
}

export function getLatestCompaction(threadId: string, agentId = "builtin"): ThreadCompactionRecord | null {
  const r = stmt(
    getDb(),
    "SELECT * FROM thread_compactions WHERE thread_id = ? AND agent_id = ? ORDER BY created_at DESC LIMIT 1"
  ).get(threadId, agentId) as CompactionRow | undefined
  if (!r) return null
  return {
    id: r.id, threadId: r.thread_id, agentId: r.agent_id,
    compactedThroughMessageId: r.compacted_through_message_id,
    compactedThroughOrdinal: Number(r.compacted_through_ordinal),
    summaryText: r.summary_text, estimatedTokens: Number(r.estimated_tokens || 0), createdAt: r.created_at,
  }
}

export function saveThreadCompaction(opts: {
  threadId: string; agentId?: string; compactedThroughMessageId: string
  compactedThroughOrdinal: number; summaryText: string; estimatedTokens: number
}): ThreadCompactionRecord {
  const id = uuidv4()
  const now = nowIso()
  const agentId = opts.agentId || "builtin"
  stmt(
    getDb(),
    `INSERT INTO thread_compactions (id, thread_id, agent_id, compacted_through_message_id, compacted_through_ordinal, summary_text, estimated_tokens, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(id, opts.threadId, agentId, opts.compactedThroughMessageId, opts.compactedThroughOrdinal, opts.summaryText, opts.estimatedTokens, now)
  return {
    id, threadId: opts.threadId, agentId, compactedThroughMessageId: opts.compactedThroughMessageId,
    compactedThroughOrdinal: opts.compactedThroughOrdinal, summaryText: opts.summaryText,
    estimatedTokens: opts.estimatedTokens, createdAt: now,
  }
}

export function commitRollbackTransaction(threadId: string, targetRunOrdinal: number): void {
  const db = getDb()
  const now = nowIso()
  runInTransaction(db, () => {
    const rolledBackRuns = stmt(db, "SELECT id FROM runs WHERE thread_id = ? AND ordinal > ? AND status != 'rolled_back'").all(threadId, targetRunOrdinal) as Array<{ id: string }>
    stmt(db, "UPDATE runs SET status = 'rolled_back' WHERE thread_id = ? AND ordinal > ?").run(threadId, targetRunOrdinal)

    if (rolledBackRuns.length > 0) {
      const markMsg = stmt(db, "UPDATE messages SET rolled_back = 1 WHERE thread_id = ? AND run_id = ?")
      const delFts = stmt(db, "DELETE FROM messages_fts WHERE message_id IN (SELECT id FROM messages WHERE thread_id = ? AND run_id = ?)")
      for (const r of rolledBackRuns) {
        markMsg.run(threadId, r.id)
        try { delFts.run(threadId, r.id) } catch {}
      }
    } else if (targetRunOrdinal === 0) {
      stmt(db, "UPDATE messages SET rolled_back = 1 WHERE thread_id = ?").run(threadId)
      try { stmt(db, "DELETE FROM messages_fts WHERE thread_id = ?").run(threadId) } catch {}
    }

    stmt(db, "UPDATE checkpoints SET status = 'rolled_back' WHERE thread_id = ? AND run_ordinal > ?").run(threadId, targetRunOrdinal)
    stmt(db, "DELETE FROM thread_compactions WHERE thread_id = ? AND compacted_through_ordinal > ?").run(threadId, targetRunOrdinal)
    stmt(db, "UPDATE agent_sessions SET builtin_transcript_json = NULL, builtin_system_date = NULL, updated_at = ? WHERE thread_id = ? AND agent_id = 'builtin'").run(now, threadId)
    stmt(db, "UPDATE threads SET updated_at = ? WHERE id = ?").run(now, threadId)
  })
}
