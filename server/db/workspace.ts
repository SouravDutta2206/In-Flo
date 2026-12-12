import path from "node:path"
import { v4 as uuidv4 } from "uuid"
import { threadTitleFromPrompt } from "@/lib/composer-citation"
import type {
  AgentMessage,
  ApprovalPolicy,
  AppSettingsClient,
  CacheRetention,
  DocumentBank,
  MessagePart,
  Project,
  SourceItem,
  ThinkingLevel,
  Thread,
  ThreadSearchResult,
  ToolGroup,
  WorkspaceSpace,
} from "@/types/agent"
import {
  dynamicUpdate,
  getDb,
  getDefaultWorkspaceFallback,
  normalizeProviderId,
  nowIso,
  runInTransaction,
  safeJsonParse,
  stmt,
  toInt,
  toJson,
  toOptJson,
  type SqlParam,
} from "./connection"
import {
  computeThreadUsageTelemetry,
  listCheckpointsForThread,
  listQueuedMessages,
  listRunsForThread,
} from "./runtime"

// ── Settings & Providers ─────────────────────────────────────────────────────

export const KNOWN_PROVIDERS = [
  "openrouter", "gemini", "groq", "nvidia", "anthropic", "openai", "ollama", "huggingface", "tavily",
] as const

const maskKey = (key: string): string =>
  !key ? "" : key.length <= 8 ? "••••••••" : `${key.slice(0, 4)}••••${key.slice(-4)}`

export function getSettingValue(key: string, fallback: string): string {
  const row = stmt(getDb(), "SELECT value FROM app_settings WHERE key = ?").get(key) as { value: string } | undefined
  return row ? row.value : fallback
}

export function setSettingValue(key: string, value: string): void {
  stmt(getDb(), "INSERT OR REPLACE INTO app_settings (key, value) VALUES (?, ?)").run(key, value)
}

export function getProviderApiKey(provider: string): string {
  const row = stmt(getDb(), "SELECT api_key FROM providers WHERE provider = ?").get(normalizeProviderId(provider)) as { api_key: string } | undefined
  return row?.api_key || ""
}

export function getAllProvidersRaw(): Array<{ provider: string; apiKey: string; models: string[] }> {
  const rows = stmt(getDb(), "SELECT provider, api_key, models_json FROM providers").all() as Array<{
    provider: string; api_key: string; models_json: string
  }>
  const map = new Map(
    rows.map((r) => {
      const models = safeJsonParse<string[]>(r.models_json, [])
      return [r.provider, { apiKey: r.api_key || "", models: Array.isArray(models) ? models : [] }]
    })
  )
  return KNOWN_PROVIDERS.map((p) => ({
    provider: p,
    apiKey: map.get(p)?.apiKey || "",
    models: map.get(p)?.models || [],
  }))
}

export function getClientSettings(): AppSettingsClient {
  const providers = getAllProvidersRaw().map((p) => ({
    provider: p.provider,
    hasKey: Boolean(p.apiKey),
    keyPreview: maskKey(p.apiKey),
    models: p.models,
  }))
  const rows = stmt(getDb(), "SELECT key, value FROM app_settings").all() as Array<{ key: string; value: string }>
  const settings = new Map(rows.map((r) => [r.key, r.value]))
  const get = (k: string, fb: string) => settings.get(k) ?? fb
  const parsedTools = safeJsonParse<unknown>(get("enabled_tool_groups", '["web","documents","coding"]'), null)
  const rawRetention = get("cache_retention", "short")

  return {
    providers,
    activeModel: get("active_model", ""),
    activeProvider: get("active_provider", ""),
    thinkingLevel: get("thinking_level", "medium") as ThinkingLevel,
    geminiFreeTier: get("gemini_free_tier", "false") === "true",
    nvidiaRateLimit: get("nvidia_rate_limit", "false") === "true",
    defaultWorkspace: get("default_workspace", getDefaultWorkspaceFallback()),
    approvalPolicy: get("approval_policy", "ask") as ApprovalPolicy,
    enabledToolGroups: Array.isArray(parsedTools) ? (parsedTools as ToolGroup[]) : ["web", "documents", "coding"],
    cacheRetention: rawRetention === "long" || rawRetention === "none" ? rawRetention : "short",
    idleCompactionEnabled: get("idle_compaction_enabled", "false") === "true",
  }
}

export function updateProviderSettings(input: {
  provider: string
  apiKey?: string
  clearKey?: boolean
  models?: string[]
}): void {
  const db = getDb()
  const norm = normalizeProviderId(input.provider)
  const existing = stmt(db, "SELECT api_key, models_json FROM providers WHERE provider = ?").get(norm) as
    | { api_key: string; models_json: string }
    | undefined
  const nextKey = input.clearKey ? "" : input.apiKey !== undefined ? input.apiKey.trim() : existing?.api_key || ""
  const nextModels =
    input.models !== undefined
      ? JSON.stringify(input.models.map((m) => m.trim()).filter(Boolean))
      : existing?.models_json || "[]"
  stmt(
    db,
    `INSERT INTO providers (provider, api_key, models_json, updated_at) VALUES (?, ?, ?, ?)
     ON CONFLICT(provider) DO UPDATE SET
       api_key = excluded.api_key, models_json = excluded.models_json, updated_at = excluded.updated_at`
  ).run(norm, nextKey, nextModels, nowIso())
}

export function updateAppPreferences(prefs: {
  activeModel?: string
  activeProvider?: string
  thinkingLevel?: ThinkingLevel
  geminiFreeTier?: boolean
  nvidiaRateLimit?: boolean
  defaultWorkspace?: string
  approvalPolicy?: ApprovalPolicy
  enabledToolGroups?: ToolGroup[]
  cacheRetention?: CacheRetention
  idleCompactionEnabled?: boolean
}): void {
  const db = getDb()
  const upsert = stmt(db, "INSERT OR REPLACE INTO app_settings (key, value) VALUES (?, ?)")
  const entries: Array<[string, string | undefined]> = [
    ["active_model", prefs.activeModel],
    ["active_provider", prefs.activeProvider !== undefined ? normalizeProviderId(prefs.activeProvider) : undefined],
    ["thinking_level", prefs.thinkingLevel],
    ["gemini_free_tier", prefs.geminiFreeTier !== undefined ? String(prefs.geminiFreeTier) : undefined],
    ["nvidia_rate_limit", prefs.nvidiaRateLimit !== undefined ? String(prefs.nvidiaRateLimit) : undefined],
    ["default_workspace", prefs.defaultWorkspace],
    ["approval_policy", prefs.approvalPolicy],
    ["enabled_tool_groups", prefs.enabledToolGroups !== undefined ? JSON.stringify(prefs.enabledToolGroups) : undefined],
    ["cache_retention", prefs.cacheRetention],
    ["idle_compaction_enabled", prefs.idleCompactionEnabled !== undefined ? String(prefs.idleCompactionEnabled) : undefined],
  ]
  runInTransaction(db, () => {
    for (const [k, v] of entries) {
      if (v !== undefined) upsert.run(k, v)
    }
  })
}

// ── Projects ─────────────────────────────────────────────────────────────────

type ProjectRow = { id: string; name: string; root_path: string; pinned: number; created_at: string; updated_at: string }

const mapProject = (r: ProjectRow): Project => ({
  id: r.id, name: r.name, rootPath: r.root_path, pinned: Boolean(r.pinned),
  createdAt: r.created_at, updatedAt: r.updated_at,
})

export function listProjects(): Project[] {
  return (stmt(getDb(), "SELECT * FROM projects ORDER BY pinned DESC, updated_at DESC").all() as unknown as ProjectRow[]).map(mapProject)
}

export function getProject(projectId: string): Project | null {
  const row = stmt(getDb(), "SELECT * FROM projects WHERE id = ?").get(projectId) as ProjectRow | undefined
  return row ? mapProject(row) : null
}

export function getProjectByPath(rootPath: string): Project | null {
  const row = stmt(getDb(), "SELECT * FROM projects WHERE root_path = ?").get(path.resolve(rootPath)) as ProjectRow | undefined
  return row ? mapProject(row) : null
}

export function createProject(opts: { rootPath: string; name?: string }): Project {
  const resolved = path.resolve(opts.rootPath)
  const existing = getProjectByPath(resolved)
  if (existing) return existing
  const id = uuidv4()
  const now = nowIso()
  const name = opts.name?.trim() || path.basename(resolved) || resolved
  stmt(getDb(), "INSERT INTO projects (id, name, root_path, pinned, created_at, updated_at) VALUES (?, ?, ?, 0, ?, ?)").run(
    id, name, resolved, now, now
  )
  return { id, name, rootPath: resolved, pinned: false, createdAt: now, updatedAt: now }
}

export function updateProject(projectId: string, updates: { name?: string; pinned?: boolean }): Project | null {
  const row = dynamicUpdate<{ name?: string; pinned?: boolean }, ProjectRow>(
    getDb(), "projects", "id", projectId,
    { name: updates.name?.trim() || undefined, pinned: updates.pinned },
    { name: "name", pinned: ["pinned", toInt] },
    { touchUpdatedAt: true, returning: "*" }
  )
  return row ? mapProject(row) : null
}

export function deleteProject(projectId: string): boolean {
  return Number(stmt(getDb(), "DELETE FROM projects WHERE id = ?").run(projectId).changes) > 0
}

// ── Threads & Messages ───────────────────────────────────────────────────────

interface ThreadRow {
  id: string; title: string; space: string | null; project_id: string | null
  workspace_path: string | null; selected_bank_ids_json: string | null
  pinned: number | null; archived: number | null; model: string | null; provider: string | null
  active_agent_id: string | null; parent_thread_id: string | null
  context_cleared_after_ordinal: number | null; queue_held: number | null
  last_edited_branch: string | null; last_message_at?: string | null
  created_at: string; updated_at: string
}

export interface ThreadMetadataUpdates {
  title?: string; space?: WorkspaceSpace; projectId?: string | null; workspacePath?: string | null
  selectedBankIds?: string[]; pinned?: boolean; archived?: boolean; model?: string; provider?: string
  activeAgentId?: string; contextClearedAfterOrdinal?: number; queueHeld?: boolean
  lastEditedBranch?: string | null
}

function mapThread(r: ThreadRow): Thread {
  const parsedBanks = safeJsonParse<unknown>(r.selected_bank_ids_json, [])
  return {
    id: r.id,
    title: r.title,
    space: r.space === "code" ? "code" : "chat",
    projectId: r.project_id ?? null,
    workspacePath: r.workspace_path,
    selectedBankIds: Array.isArray(parsedBanks) ? parsedBanks.map(String) : [],
    pinned: Boolean(r.pinned),
    archived: Boolean(r.archived),
    model: r.model,
    provider: r.provider,
    activeAgentId: r.active_agent_id || "builtin",
    parentThreadId: r.parent_thread_id ?? null,
    contextClearedAfterOrdinal: Number(r.context_cleared_after_ordinal || 0),
    queueHeld: Boolean(r.queue_held),
    lastEditedBranch: r.last_edited_branch ?? null,
    lastMessageAt: r.last_message_at ?? null,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  }
}

export function listThreads(opts?: { space?: WorkspaceSpace; includeArchived?: boolean; limit?: number }): Thread[]
export function listThreads(space?: WorkspaceSpace, limit?: number): Thread[]
export function listThreads(
  optsOrSpace?: { space?: WorkspaceSpace; includeArchived?: boolean; limit?: number } | WorkspaceSpace,
  limitArg?: number
): Thread[] {
  const opts =
    typeof optsOrSpace === "string"
      ? { space: optsOrSpace, limit: limitArg }
      : optsOrSpace
        ? { ...optsOrSpace, limit: optsOrSpace.limit ?? limitArg }
        : { limit: limitArg }

  const conditions: string[] = []
  const params: SqlParam[] = []
  if (opts.space) { conditions.push("t.space = ?"); params.push(opts.space) }
  if (!opts.includeArchived) conditions.push("COALESCE(t.archived, 0) = 0")

  const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : ""
  let limitClause = ""
  if (typeof opts.limit === "number" && Number.isFinite(opts.limit)) {
    limitClause = "LIMIT ?"
    params.push(Math.max(1, Math.floor(opts.limit)))
  }

  const sql = `
    SELECT t.*, (SELECT MAX(m.created_at) FROM messages m WHERE m.thread_id = t.id) AS last_message_at
    FROM threads t ${where}
    ORDER BY COALESCE(t.pinned, 0) DESC, COALESCE(last_message_at, t.updated_at) DESC ${limitClause}
  `
  return (stmt(getDb(), sql).all(...params) as unknown as ThreadRow[]).map(mapThread)
}

export function getThreadRecentMessages(
  threadId: string,
  limit: number
): Array<{ id: string; role: string; content: string; createdAt: string }> {
  const safeLimit = Math.max(0, Math.floor(limit))
  if (safeLimit === 0) return []
  const rows = stmt(
    getDb(),
    `SELECT id, role, content, created_at FROM (
       SELECT id, role, content, created_at, rowid FROM messages
       WHERE thread_id = ? AND COALESCE(rolled_back, 0) = 0
       ORDER BY created_at DESC, rowid DESC LIMIT ?
     ) ORDER BY created_at ASC, rowid ASC`
  ).all(threadId, safeLimit) as Array<{ id: string; role: string; content: string; created_at: string }>
  return rows.map((r) => ({ id: r.id, role: r.role, content: r.content, createdAt: r.created_at }))
}

export function getThreadWithMessages(threadId: string): Thread | null {
  const db = getDb()
  const row = stmt(db, "SELECT * FROM threads WHERE id = ?").get(threadId) as ThreadRow | undefined
  if (!row) return null

  const msgRows = stmt(
    db,
    `SELECT m.*, r.ordinal AS run_ordinal FROM messages m
     LEFT JOIN runs r ON r.id = m.run_id
     WHERE m.thread_id = ? AND COALESCE(m.rolled_back, 0) = 0
     ORDER BY m.created_at ASC, m.rowid ASC`
  ).all(threadId) as Array<{
    id: string; thread_id: string; role: string; content: string; parts_json: string
    sources_json: string | null; model: string | null; provider: string | null
    run_id: string | null; agent_id: string | null; run_ordinal: number | null
    duration_ms: number | null; created_at: string
  }>

  const messages: AgentMessage[] = msgRows.map((m) => {
    const parsedParts = safeJsonParse<MessagePart[] | null>(m.parts_json, null)
    return {
      id: m.id,
      threadId: m.thread_id,
      role: m.role as AgentMessage["role"],
      content: m.content,
      parts: Array.isArray(parsedParts) ? parsedParts : m.content ? [{ type: "text", text: m.content }] : [],
      sources: m.sources_json ? safeJsonParse<Record<string, SourceItem> | undefined>(m.sources_json, undefined) : undefined,
      model: m.model || undefined,
      provider: m.provider || undefined,
      runId: m.run_id || undefined,
      agentId: m.agent_id || undefined,
      runOrdinal: m.run_ordinal ?? undefined,
      durationMs: m.duration_ms ?? undefined,
      createdAt: m.created_at,
    }
  })

  const runs = listRunsForThread(threadId)
  return {
    ...mapThread(row),
    messages,
    queuedMessages: listQueuedMessages(threadId),
    checkpoints: listCheckpointsForThread(threadId),
    runs,
    usageTelemetry: computeThreadUsageTelemetry(threadId, row.active_agent_id || "builtin", runs),
  }
}

export function createThread(opts?: {
  title?: string; space?: WorkspaceSpace; projectId?: string | null; workspacePath?: string | null
  selectedBankIds?: string[]; model?: string | null; provider?: string | null
}): Thread {
  const id = uuidv4()
  const now = nowIso()
  const space: WorkspaceSpace = opts?.space === "code" ? "code" : "chat"
  let projectId: string | null = opts?.projectId ?? null
  let workspacePath: string | null = null

  if (space === "code") {
    if (projectId) workspacePath = getProject(projectId)?.rootPath ?? null
    if (!workspacePath && opts?.workspacePath) {
      workspacePath = path.resolve(opts.workspacePath)
      projectId = getProjectByPath(workspacePath)?.id ?? projectId
    }
    if (!workspacePath) {
      const first = listProjects()[0]
      if (first) { projectId = first.id; workspacePath = first.rootPath }
      else workspacePath = getSettingValue("default_workspace", getDefaultWorkspaceFallback())
    }
  } else {
    projectId = null
  }

  const title = opts?.title || (space === "code" ? "New Thread" : "New Chat")
  const selectedBankIds = Array.isArray(opts?.selectedBankIds) ? opts.selectedBankIds : []

  stmt(
    getDb(),
    `INSERT INTO threads (id, title, space, project_id, workspace_path, selected_bank_ids_json, pinned, archived, model, provider, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, 0, 0, ?, ?, ?, ?)`
  ).run(id, title, space, projectId, workspacePath, JSON.stringify(selectedBankIds), opts?.model ?? null, opts?.provider ?? null, now, now)

  return {
    id, title, space, projectId, workspacePath, selectedBankIds,
    pinned: false, archived: false, model: opts?.model ?? null, provider: opts?.provider ?? null,
    lastEditedBranch: null, lastMessageAt: null, messages: [], createdAt: now, updatedAt: now,
  }
}

export function updateThreadMetadata(id: string, updates: ThreadMetadataUpdates): Thread | null {
  const db = getDb()
  const updated = runInTransaction(db, () => {
    const row = dynamicUpdate<ThreadMetadataUpdates, ThreadRow>(
      db, "threads", "id", id, updates,
      {
        title: "title", space: "space", projectId: "project_id", workspacePath: "workspace_path",
        selectedBankIds: ["selected_bank_ids_json", toJson], pinned: ["pinned", toInt],
        archived: ["archived", toInt], model: "model", provider: "provider",
        activeAgentId: "active_agent_id", contextClearedAfterOrdinal: "context_cleared_after_ordinal",
        queueHeld: ["queue_held", toInt], lastEditedBranch: "last_edited_branch",
      },
      { touchUpdatedAt: true, returning: "*" }
    )
    if (!row) return null
    if (updates.title !== undefined) {
      try { stmt(db, "UPDATE messages_fts SET thread_title = ? WHERE thread_id = ?").run(updates.title, id) } catch {}
    }
    return row
  })
  return updated ? mapThread(updated) : null
}

export function updateThread(threadId: string, updates: ThreadMetadataUpdates): Thread | null {
  return updateThreadMetadata(threadId, updates) ? getThreadWithMessages(threadId) : null
}

export function deleteThread(threadId: string): boolean {
  const db = getDb()
  return runInTransaction(db, () => {
    try { stmt(db, "DELETE FROM messages_fts WHERE thread_id = ?").run(threadId) } catch {}
    return Number(stmt(db, "DELETE FROM threads WHERE id = ?").run(threadId).changes) > 0
  })
}

export function searchThreadsFts(query: string, limit = 20): ThreadSearchResult[] {
  const db = getDb()
  const trimmed = query.trim()
  if (!trimmed) return []
  const safeLimit = Math.min(Math.max(limit, 1), 50)
  const tokens = trimmed.replace(/["'*():^~-]/g, " ").split(/\s+/).filter(Boolean)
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
        thread_id: string; message_id: string; thread_title: string; space: string; updated_at: string; snippet: string
      }>
      for (const r of rows) {
        if (seen.has(r.thread_id)) continue
        seen.add(r.thread_id)
        deduped.push({
          threadId: r.thread_id, threadTitle: r.thread_title, space: r.space === "code" ? "code" : "chat",
          snippet: r.snippet || "", updatedAt: r.updated_at, messageId: r.message_id,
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
    ).all(`%${trimmed}%`, safeLimit) as unknown as Array<{ id: string; title: string; space: string; updated_at: string }>
    for (const t of titleRows) {
      if (seen.has(t.id)) continue
      seen.add(t.id)
      deduped.push({
        threadId: t.id, threadTitle: t.title, space: t.space === "code" ? "code" : "chat",
        snippet: "", updatedAt: t.updated_at,
      })
      if (deduped.length >= safeLimit) break
    }
  }
  return deduped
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
      id, threadId, msg.role, msg.content, JSON.stringify(msg.parts || []),
      msg.sources ? JSON.stringify(msg.sources) : null, msg.model ?? null,
      msg.provider ?? null, msg.runId ?? null, msg.agentId ?? null, msg.durationMs ?? null, now
    )

    const thread = stmt(db, "SELECT title FROM threads WHERE id = ?").get(threadId) as { title: string } | undefined
    const title = thread?.title || "New Chat"
    const resolvedTitle = msg.role === "user" ? threadTitleFromPrompt(title, msg.content) : title
    if (resolvedTitle !== title) {
      stmt(db, "UPDATE threads SET title = ?, updated_at = ? WHERE id = ?").run(resolvedTitle, now, threadId)
    } else if (msg.role === "assistant" && (msg.model || msg.provider)) {
      stmt(db, "UPDATE threads SET model = COALESCE(?, model), provider = COALESCE(?, provider), updated_at = ? WHERE id = ?").run(
        msg.model ?? null, msg.provider ?? null, now, threadId
      )
    } else {
      stmt(db, "UPDATE threads SET updated_at = ? WHERE id = ?").run(now, threadId)
    }

    if (msg.content.trim()) {
      try {
        stmt(db, "INSERT INTO messages_fts (thread_id, message_id, thread_title, content) VALUES (?, ?, ?, ?)").run(
          threadId, id, resolvedTitle, msg.content
        )
      } catch {}
    }
  })

  return {
    id, threadId, role: msg.role, content: msg.content, parts: msg.parts || [],
    sources: msg.sources, model: msg.model, provider: msg.provider,
    runId: msg.runId, agentId: msg.agentId, runOrdinal: msg.runOrdinal,
    durationMs: msg.durationMs, createdAt: now,
  }
}

export function updateMessage(
  messageId: string,
  updates: Partial<Pick<AgentMessage, "content" | "parts" | "sources" | "durationMs">>
): void {
  const db = getDb()
  runInTransaction(db, () => {
    const row = dynamicUpdate<typeof updates, { thread_id: string; content: string }>(
      db, "messages", "id", messageId, updates,
      { content: "content", parts: ["parts_json", toJson], sources: ["sources_json", toOptJson], durationMs: "duration_ms" },
      { returning: "thread_id, content" }
    )
    if (!row) return
    stmt(db, "UPDATE threads SET updated_at = ? WHERE id = ?").run(nowIso(), row.thread_id)
    if (updates.content !== undefined && row.content.trim()) {
      try {
        const title = (stmt(db, "SELECT title FROM threads WHERE id = ?").get(row.thread_id) as { title: string } | undefined)?.title || ""
        stmt(db, "DELETE FROM messages_fts WHERE message_id = ?").run(messageId)
        stmt(db, "INSERT INTO messages_fts (thread_id, message_id, thread_title, content) VALUES (?, ?, ?, ?)").run(
          row.thread_id, messageId, title, row.content
        )
      } catch {}
    }
  })
}

export function deleteMessageById(messageId: string): void {
  const db = getDb()
  runInTransaction(db, () => {
    stmt(db, "DELETE FROM messages WHERE id = ?").run(messageId)
    try { stmt(db, "DELETE FROM messages_fts WHERE message_id = ?").run(messageId) } catch {}
  })
}

export function truncateThreadFromMessage(threadId: string, messageId: string): Thread | null {
  const db = getDb()
  if (!stmt(db, "SELECT 1 FROM threads WHERE id = ?").get(threadId)) return null
  runInTransaction(db, () => {
    const target = stmt(
      db,
      "SELECT created_at, rowid FROM messages WHERE id = ? AND thread_id = ? AND COALESCE(rolled_back, 0) = 0"
    ).get(messageId, threadId) as { created_at: string; rowid: number } | undefined
    if (!target) return
    const cond = "thread_id = ? AND COALESCE(rolled_back, 0) = 0 AND (created_at > ? OR (created_at = ? AND rowid >= ?))"
    try { stmt(db, `DELETE FROM messages_fts WHERE message_id IN (SELECT id FROM messages WHERE ${cond})`).run(threadId, target.created_at, target.created_at, target.rowid) } catch {}
    stmt(db, `DELETE FROM messages WHERE ${cond}`).run(threadId, target.created_at, target.created_at, target.rowid)
    stmt(db, "UPDATE threads SET updated_at = ? WHERE id = ?").run(nowIso(), threadId)
  })
  return getThreadWithMessages(threadId)
}

export function deleteMessagePair(threadId: string, messageId: string): Thread | null {
  const db = getDb()
  if (!stmt(db, "SELECT 1 FROM threads WHERE id = ?").get(threadId)) return null
  runInTransaction(db, () => {
    const target = stmt(
      db,
      "SELECT id, role, created_at, rowid FROM messages WHERE id = ? AND thread_id = ? AND COALESCE(rolled_back, 0) = 0"
    ).get(messageId, threadId) as { id: string; role: string; created_at: string; rowid: number } | undefined
    if (!target) return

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
      ).get(threadId, target.created_at, target.created_at, target.rowid) as { id: string; role: string } | undefined
      if (neighbor?.role === (isUser ? "assistant" : "user")) idsToDelete.push(neighbor.id)
    }

    const delMsg = stmt(db, "DELETE FROM messages WHERE id = ?")
    const delFts = stmt(db, "DELETE FROM messages_fts WHERE message_id = ?")
    for (const id of idsToDelete) {
      delMsg.run(id)
      try { delFts.run(id) } catch {}
    }
    stmt(db, "UPDATE threads SET updated_at = ? WHERE id = ?").run(nowIso(), threadId)
  })
  return getThreadWithMessages(threadId)
}

// ── Document Banks ───────────────────────────────────────────────────────────

type DocBankRow = { id: string; name: string; created_at: string; updated_at: string }
type DocFileRow = { id: string; bank_id?: string; name: string; tokens: number; chunks: number; uploaded_at: string }

const mapDocFile = (f: DocFileRow) => ({ id: f.id, name: f.name, tokens: f.tokens, chunks: f.chunks, uploadedAt: f.uploaded_at })

export function listDocumentBanks(): DocumentBank[] {
  const db = getDb()
  const banks = stmt(db, "SELECT * FROM document_banks ORDER BY created_at DESC").all() as unknown as DocBankRow[]
  const files = stmt(db, "SELECT id, bank_id, name, tokens, chunks, uploaded_at FROM document_files WHERE bank_id IS NOT NULL ORDER BY uploaded_at DESC").all() as unknown as DocFileRow[]
  const byBank = new Map<string, DocumentBank["files"]>()
  for (const f of files) {
    const list = byBank.get(f.bank_id!) ?? []
    list.push(mapDocFile(f))
    byBank.set(f.bank_id!, list)
  }
  return banks.map((b) => ({ id: b.id, name: b.name, files: byBank.get(b.id) || [], createdAt: b.created_at, updatedAt: b.updated_at }))
}

export function getDocumentBank(bankId: string): DocumentBank | null {
  const db = getDb()
  const bank = stmt(db, "SELECT * FROM document_banks WHERE id = ?").get(bankId) as DocBankRow | undefined
  if (!bank) return null
  const files = stmt(db, "SELECT id, name, tokens, chunks, uploaded_at FROM document_files WHERE bank_id = ? ORDER BY uploaded_at DESC").all(bankId) as unknown as DocFileRow[]
  return { id: bank.id, name: bank.name, files: files.map(mapDocFile), createdAt: bank.created_at, updatedAt: bank.updated_at }
}

// Called inside the transaction that persists the first turn using draft uploads.
export function attachDraftFiles(threadId: string, fileIds: string[]): void {
  if (!fileIds.length) return
  const db = getDb()
  const claimed = stmt(db, `UPDATE document_files SET thread_id = ?, draft_id = NULL
    WHERE bank_id IS NULL AND thread_id IS NULL AND id IN (SELECT value FROM json_each(?))
    RETURNING id`).all(threadId, JSON.stringify(fileIds)) as Array<{ id: string }>
  if (claimed.length) {
    stmt(db, "UPDATE document_chunks SET thread_id = ? WHERE file_id IN (SELECT value FROM json_each(?))")
      .run(threadId, JSON.stringify(claimed.map(f => f.id)))
  }
}

export function getBankFileId(
  bankId: string,
  filename: string
): string | undefined {
  const row = stmt(getDb(), "SELECT id FROM document_files WHERE bank_id = ? AND name = ? LIMIT 1")
    .get(bankId, filename) as { id: string } | undefined
  return row?.id
}

export function createDocumentBank(name: string): DocumentBank {
  const id = uuidv4()
  const now = nowIso()
  stmt(getDb(), "INSERT INTO document_banks (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)").run(id, name, now, now)
  return { id, name, files: [], createdAt: now, updatedAt: now }
}

export function renameDocumentBank(bankId: string, name: string): DocumentBank | null {
  const res = stmt(getDb(), "UPDATE document_banks SET name = ?, updated_at = ? WHERE id = ?").run(name, nowIso(), bankId)
  return Number(res.changes) > 0 ? getDocumentBank(bankId) : null
}

export function deleteDocumentBank(bankId: string): boolean {
  return Number(stmt(getDb(), "DELETE FROM document_banks WHERE id = ?").run(bankId).changes) > 0
}
