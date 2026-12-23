import fs from "node:fs"
import path from "node:path"
import { v4 as uuidv4 } from "uuid"
import type { AgentMessage, MessagePart, SourceItem } from "@/shared/contracts/chat/messages"
import type { WorkspaceSpace } from "@/shared/contracts/projects"
import type { Thread } from "@/shared/contracts/threads"
import {
  dynamicUpdate,
  getDataDir,
  getDefaultWorkspaceFallback,
  nowIso,
  runInTransaction,
  safeJsonParse,
  stmt,
  toInt,
  toJson,
  type SqlParam,
} from "@/server/db/core/primitives"
import { getDb } from "@/server/db/core/connection"
import { listCheckpointsForThread } from "@/server/db/recovery/checkpoints"
import {
  chatDocumentMetaToAttachment,
  listActiveThreadAttachments,
  listThreadAttachmentIds,
} from "@/server/db/documents/chat-attachments"
import { listQueuedMessages } from "@/server/db/runs/queue"
import { computeThreadUsageTelemetry, listRunsForThread } from "@/server/db/runs/runs"
import { getSettingValue } from "@/server/db/settings/preferences"
import { listProjects, getProject, getProjectByPath } from "@/server/db/projects/projects"

// ── Threads & Messages ───────────────────────────────────────────────────────

interface ThreadRow {
  id: string
  title: string
  space: string | null
  project_id: string | null
  workspace_path: string | null
  selected_bank_ids_json: string | null
  pinned: number | null
  archived: number | null
  model: string | null
  provider: string | null
  active_agent_id: string | null
  parent_thread_id: string | null
  context_cleared_after_ordinal: number | null
  queue_held: number | null
  last_edited_branch: string | null
  last_message_at?: string | null
  created_at: string
  updated_at: string
}

export interface ThreadMetadataUpdates {
  title?: string
  space?: WorkspaceSpace
  projectId?: string | null
  workspacePath?: string | null
  selectedBankIds?: string[]
  pinned?: boolean
  archived?: boolean
  model?: string
  provider?: string
  activeAgentId?: string
  contextClearedAfterOrdinal?: number
  queueHeld?: boolean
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

export function listThreads(opts?: {
  space?: WorkspaceSpace
  includeArchived?: boolean
  limit?: number
}): Thread[]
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
  if (opts.space) {
    conditions.push("t.space = ?")
    params.push(opts.space)
  }
  if (!opts.includeArchived) conditions.push("COALESCE(t.archived, 0) = 0")

  const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : ""
  let limitClause = ""
  if (typeof opts.limit === "number" && Number.isFinite(opts.limit)) {
    limitClause = "LIMIT ?"
    params.push(Math.max(1, Math.floor(opts.limit)))
  }

  const sql = `
    SELECT t.*, (SELECT MAX(m.created_at) FROM messages m WHERE m.thread_id = t.id AND COALESCE(m.rolled_back, 0) = 0) AS last_message_at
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

export function getThreadById(threadId: string): Thread | null {
  const row = stmt(getDb(), "SELECT * FROM threads WHERE id = ?").get(threadId) as ThreadRow | undefined
  return row ? mapThread(row) : null
}

export function getThreadWithMessages(threadId: string): Thread | null {
  const db = getDb()
  const row = stmt(db, "SELECT * FROM threads WHERE id = ?").get(threadId) as ThreadRow | undefined
  if (!row) return null

  const msgRows = stmt(
    db,
    `SELECT m.*, r.ordinal AS run_ordinal, r.failed_before_output AS run_failed_before_output FROM messages m
     LEFT JOIN runs r ON r.id = m.run_id
     WHERE m.thread_id = ? AND COALESCE(m.rolled_back, 0) = 0
     ORDER BY m.created_at ASC, m.rowid ASC`
  ).all(threadId) as Array<{
    id: string
    thread_id: string
    role: string
    content: string
    parts_json: string
    sources_json: string | null
    model: string | null
    provider: string | null
    run_id: string | null
    agent_id: string | null
    run_failed_before_output: number | null
    run_ordinal: number | null
    duration_ms: number | null
    created_at: string
  }>

  const messages: AgentMessage[] = msgRows.map((m) => {
    const parsedParts = safeJsonParse<MessagePart[] | null>(m.parts_json, null)
    return {
      id: m.id,
      threadId: m.thread_id,
      role: m.role as AgentMessage["role"],
      content: m.content,
      parts: Array.isArray(parsedParts) ? parsedParts : m.content ? [{ type: "text", text: m.content }] : [],
      sources: m.sources_json
        ? safeJsonParse<Record<string, SourceItem> | undefined>(m.sources_json, undefined)
        : undefined,
      model: m.model || undefined,
      provider: m.provider || undefined,
      runId: m.run_id || undefined,
      agentId: m.agent_id || undefined,
      runFailedBeforeOutput: m.run_failed_before_output ? true : undefined,
      runOrdinal: m.run_ordinal ?? undefined,
      durationMs: m.duration_ms ?? undefined,
      createdAt: m.created_at,
    }
  })

  const runs = listRunsForThread(threadId)
  return {
    ...mapThread(row),
    messages,
    activeAttachments: listActiveThreadAttachments(threadId).map(chatDocumentMetaToAttachment),
    queuedMessages: listQueuedMessages(threadId),
    checkpoints: listCheckpointsForThread(threadId),
    runs,
    usageTelemetry: computeThreadUsageTelemetry(threadId, row.active_agent_id || "builtin", runs),
  }
}

export function createThread(opts?: {
  title?: string
  space?: WorkspaceSpace
  projectId?: string | null
  workspacePath?: string | null
  selectedBankIds?: string[]
  model?: string | null
  provider?: string | null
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
      if (first) {
        projectId = first.id
        workspacePath = first.rootPath
      } else workspacePath = getSettingValue("default_workspace", getDefaultWorkspaceFallback())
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
  ).run(
    id,
    title,
    space,
    projectId,
    workspacePath,
    JSON.stringify(selectedBankIds),
    opts?.model ?? null,
    opts?.provider ?? null,
    now,
    now
  )

  return {
    id,
    title,
    space,
    projectId,
    workspacePath,
    selectedBankIds,
    pinned: false,
    archived: false,
    model: opts?.model ?? null,
    provider: opts?.provider ?? null,
    lastEditedBranch: null,
    lastMessageAt: null,
    messages: [],
    createdAt: now,
    updatedAt: now,
  }
}

export function updateThreadMetadata(id: string, updates: ThreadMetadataUpdates): Thread | null {
  const db = getDb()
  const updated = runInTransaction(db, () => {
    const prevClearRow =
      updates.contextClearedAfterOrdinal !== undefined
        ? (stmt(
            db,
            "SELECT context_cleared_after_ordinal, context_clear_ordinals_json FROM threads WHERE id = ?"
          ).get(id) as
            | { context_cleared_after_ordinal?: number | null; context_clear_ordinals_json?: string | null }
            | undefined)
        : undefined
    const row = dynamicUpdate<ThreadMetadataUpdates, ThreadRow>(
      db,
      "threads",
      "id",
      id,
      updates,
      {
        title: "title",
        space: "space",
        projectId: "project_id",
        workspacePath: "workspace_path",
        selectedBankIds: ["selected_bank_ids_json", toJson],
        pinned: ["pinned", toInt],
        archived: ["archived", toInt],
        model: "model",
        provider: "provider",
        activeAgentId: "active_agent_id",
        contextClearedAfterOrdinal: "context_cleared_after_ordinal",
        queueHeld: ["queue_held", toInt],
        lastEditedBranch: "last_edited_branch",
      },
      { touchUpdatedAt: true, returning: "*" }
    )
    if (!row) return null
    if (updates.contextClearedAfterOrdinal !== undefined) {
      const ord = Number(updates.contextClearedAfterOrdinal || 0)
      const prevOrd = Number(prevClearRow?.context_cleared_after_ordinal || 0)
      const parsed = safeJsonParse<number[]>(prevClearRow?.context_clear_ordinals_json, [])
      const seeded = Array.isArray(parsed) && parsed.length > 0 ? parsed : prevOrd > 0 ? [prevOrd] : []
      const next = [
        ...new Set([
          ...seeded.filter((n) => Number.isFinite(n) && n > 0 && n <= ord),
          ...(ord > 0 ? [ord] : []),
        ]),
      ].sort((a, b) => a - b)
      stmt(db, "UPDATE threads SET context_clear_ordinals_json = ? WHERE id = ?").run(
        JSON.stringify(next),
        id
      )
    }
    if (updates.title !== undefined) {
      try {
        stmt(db, "UPDATE messages_fts SET thread_title = ? WHERE thread_id = ?").run(updates.title, id)
      } catch {}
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
  const attachmentIds = listThreadAttachmentIds(threadId)
  const deleted = runInTransaction(db, () => {
    try {
      stmt(db, "DELETE FROM messages_fts WHERE thread_id = ?").run(threadId)
    } catch {}
    return Number(stmt(db, "DELETE FROM threads WHERE id = ?").run(threadId).changes) > 0
  })
  if (deleted && attachmentIds.length > 0) {
    const root = process.env.INFLO_ATTACHMENTS_DIR
      ? path.resolve(process.env.INFLO_ATTACHMENTS_DIR)
      : path.join(getDataDir(), "attachments")
    for (const fileId of attachmentIds) {
      if (!/^[a-zA-Z0-9_-]{1,128}$/.test(fileId)) continue
      try {
        fs.rmSync(path.join(root, fileId), { recursive: true, force: true })
      } catch {}
    }
  }
  return deleted
}
