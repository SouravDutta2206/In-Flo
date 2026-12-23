import { v4 as uuidv4 } from "uuid"
import type { AcpConfigOption, AgentCapabilities, AgentKind } from "@/shared/contracts/agents/configuration"
import {
  dynamicUpdate,
  nowIso,
  runInTransaction,
  safeJsonParse,
  stmt,
  toJson,
  toOptJson,
} from "@/server/db/core/primitives"
import { deleteTranscriptEntriesForThread } from "@/server/db/agents/transcript-entries"
import { getDb } from "@/server/db/core/connection"

// ── Agent Sessions ───────────────────────────────────────────────────────────

export interface PersistedSessionAttachments {
  nativeSessionId: string
  attachments: Array<{ id: string; name: string }>
}

export interface AgentSessionRecord {
  id: string
  threadId: string
  agentId: string
  driverKind: AgentKind
  nativeSessionId: string | null
  deliveredAttachments: PersistedSessionAttachments | null
  workspacePath: string | null
  status: "idle" | "active" | "broken" | "closed"
  lastSyncedMessageId: string | null
  lastSyncedRunOrdinal: number
  negotiatedCapabilities: AgentCapabilities | null
  configOptions: AcpConfigOption[]
  contextUsage: { usedTokens?: number; maxTokens?: number; cacheHitRatio?: number } | null
  createdAt: string
  updatedAt: string
}

type AgentSessionRow = {
  id: string
  thread_id: string
  agent_id: string
  driver_kind: string
  native_session_id: string | null
  delivered_attachments_json: string | null
  workspace_path: string | null
  status: string
  last_synced_message_id: string | null
  last_synced_run_ordinal: number
  negotiated_capabilities_json: string | null
  config_options_json: string | null
  context_usage_json: string | null
  created_at: string
  updated_at: string
}

function parseDeliveredAttachments(json: string | null): PersistedSessionAttachments | null {
  const value = safeJsonParse<PersistedSessionAttachments | null>(json, null)
  if (
    typeof value?.nativeSessionId !== "string" ||
    !value.nativeSessionId.trim() ||
    !Array.isArray(value.attachments) ||
    !value.attachments.every((item) => typeof item?.id === "string" && typeof item.name === "string")
  )
    return null
  return value
}

const mapSession = (r: AgentSessionRow): AgentSessionRecord => ({
  id: r.id,
  threadId: r.thread_id,
  agentId: r.agent_id,
  driverKind: (r.driver_kind || "builtin") as AgentKind,
  nativeSessionId: r.native_session_id ?? null,
  deliveredAttachments: parseDeliveredAttachments(r.delivered_attachments_json),
  workspacePath: r.workspace_path ?? null,
  status: (r.status || "idle") as AgentSessionRecord["status"],
  lastSyncedMessageId: r.last_synced_message_id ?? null,
  lastSyncedRunOrdinal: Number(r.last_synced_run_ordinal || 0),
  negotiatedCapabilities: safeJsonParse<AgentCapabilities | null>(r.negotiated_capabilities_json, null),
  configOptions: safeJsonParse<AcpConfigOption[]>(r.config_options_json, []),
  contextUsage: safeJsonParse<AgentSessionRecord["contextUsage"]>(r.context_usage_json, null),
  createdAt: r.created_at,
  updatedAt: r.updated_at,
})

export function getAgentSession(threadId: string, agentId: string): AgentSessionRecord | null {
  const row = stmt(getDb(), "SELECT * FROM agent_sessions WHERE thread_id = ? AND agent_id = ?").get(
    threadId,
    agentId
  ) as AgentSessionRow | undefined
  return row ? mapSession(row) : null
}

export function listAgentSessionsForThread(threadId: string): AgentSessionRecord[] {
  return (
    stmt(getDb(), "SELECT * FROM agent_sessions WHERE thread_id = ?").all(
      threadId
    ) as unknown as AgentSessionRow[]
  ).map(mapSession)
}

export function getOrCreateAgentSession(opts: {
  threadId: string
  agentId: string
  driverKind: AgentKind
  workspacePath: string | null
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
    id,
    threadId: opts.threadId,
    agentId: opts.agentId,
    driverKind: opts.driverKind,
    nativeSessionId: null,
    deliveredAttachments: null,
    workspacePath: opts.workspacePath,
    status: "idle",
    lastSyncedMessageId: null,
    lastSyncedRunOrdinal: 0,
    negotiatedCapabilities: null,
    configOptions: [],
    contextUsage: null,
    createdAt: now,
    updatedAt: now,
  }
}

export function updateAgentSession(
  sessionId: string,
  updates: Partial<
    Pick<
      AgentSessionRecord,
      | "nativeSessionId"
      | "deliveredAttachments"
      | "workspacePath"
      | "status"
      | "lastSyncedMessageId"
      | "lastSyncedRunOrdinal"
      | "negotiatedCapabilities"
      | "configOptions"
      | "contextUsage"
    >
  >
): AgentSessionRecord | null {
  const row = dynamicUpdate<typeof updates, AgentSessionRow>(
    getDb(),
    "agent_sessions",
    "id",
    sessionId,
    updates,
    {
      nativeSessionId: "native_session_id",
      deliveredAttachments: ["delivered_attachments_json", toOptJson],
      workspacePath: "workspace_path",
      status: "status",
      lastSyncedMessageId: "last_synced_message_id",
      lastSyncedRunOrdinal: "last_synced_run_ordinal",
      negotiatedCapabilities: ["negotiated_capabilities_json", toOptJson],
      configOptions: ["config_options_json", toJson],
      contextUsage: ["context_usage_json", toOptJson],
    },
    { touchUpdatedAt: true, returning: "*" }
  )
  return row ? mapSession(row) : null
}

export function resetAgentSessionsForThread(
  threadId: string,
  { preserveTranscript = false }: { preserveTranscript?: boolean } = {}
): void {
  const db = getDb()
  runInTransaction(db, () => {
    if (!preserveTranscript) {
      deleteTranscriptEntriesForThread(threadId)
      stmt(db, "DELETE FROM thread_compactions WHERE thread_id = ?").run(threadId)
    }
    stmt(
      db,
      `UPDATE agent_sessions SET native_session_id = NULL, delivered_attachments_json = NULL,
         status = 'idle', last_synced_message_id = NULL, last_synced_run_ordinal = 0,
         context_usage_json = NULL, updated_at = ? WHERE thread_id = ?`
    ).run(nowIso(), threadId)
  })
}
