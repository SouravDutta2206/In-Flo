import { v4 as uuidv4 } from "uuid"
import type { QueuedSubmissionOptions, QueuedTurn } from "@/shared/contracts/runs/queue"
import type { UploadedFileContext } from "@/shared/contracts/documents"
import { nowIso, runInTransaction, safeJsonParse, stmt, toInt } from "@/server/db/core/primitives"
import { getDb } from "@/server/db/core/connection"

// ── Follow-up Queue ──────────────────────────────────────────────────────────

type QueuedRow = {
  deep_research: number
  web_search: number
  id: string
  thread_id: string
  content: string
  files_json: string
  target_agent_id: string | null
  target_provider: string | null
  target_model: string | null
  config_overrides_json?: string | null
  submission_options_json?: string | null
  position: number
  status: string
  created_at: string
}

const mapQueued = (r: QueuedRow): QueuedTurn => ({
  id: r.id,
  threadId: r.thread_id,
  content: r.content,
  files: safeJsonParse<UploadedFileContext[]>(r.files_json, []),
  targetAgentId: r.target_agent_id ?? null,
  targetProvider: r.target_provider ?? null,
  targetModel: r.target_model ?? null,
  deepResearch: Boolean(r.deep_research),
  webSearch: Boolean(r.web_search),
  configOverrides: r.config_overrides_json
    ? safeJsonParse<Record<string, string> | undefined>(r.config_overrides_json, undefined)
    : undefined,
  submissionOptions: r.submission_options_json
    ? safeJsonParse<QueuedSubmissionOptions | undefined>(r.submission_options_json, undefined)
    : undefined,
  position: Number(r.position),
  createdAt: r.created_at,
})

export function listQueuedMessages(threadId: string): QueuedTurn[] {
  return (
    stmt(
      getDb(),
      "SELECT * FROM queued_messages WHERE thread_id = ? AND status = 'queued' ORDER BY position ASC, created_at ASC"
    ).all(threadId) as unknown as QueuedRow[]
  ).map(mapQueued)
}

export function enqueueMessage(opts: {
  deepResearch?: boolean
  webSearch?: boolean
  threadId: string
  content: string
  files?: UploadedFileContext[]
  targetAgentId?: string | null
  targetProvider?: string | null
  targetModel?: string | null
  configOverrides?: Record<string, string>
  submissionOptions?: QueuedSubmissionOptions
}): QueuedTurn {
  const db = getDb()
  const id = uuidv4()
  const now = nowIso()
  const overridesJson =
    opts.configOverrides && Object.keys(opts.configOverrides).length > 0
      ? JSON.stringify(opts.configOverrides)
      : null
  const submissionOptionsJson =
    opts.submissionOptions && Object.keys(opts.submissionOptions).length > 0
      ? JSON.stringify(opts.submissionOptions)
      : null
  const position = runInTransaction(db, () => {
    const posRow = stmt(
      db,
      "SELECT COALESCE(MAX(position), 0) AS max_pos FROM queued_messages WHERE thread_id = ?"
    ).get(opts.threadId) as { max_pos: number } | undefined
    const nextPos = Number(posRow?.max_pos || 0) + 1
    stmt(
      db,
      `INSERT INTO queued_messages (
        id, thread_id, content, files_json, target_agent_id, target_provider, target_model, config_overrides_json,
        submission_options_json, deep_research, web_search, position, status, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?)`
    ).run(
      id,
      opts.threadId,
      opts.content,
      JSON.stringify(opts.files || []),
      opts.targetAgentId ?? null,
      opts.targetProvider ?? null,
      opts.targetModel ?? null,
      overridesJson,
      submissionOptionsJson,
      toInt(opts.deepResearch),
      toInt(opts.webSearch),
      nextPos,
      now
    )
    return nextPos
  })
  return {
    id,
    threadId: opts.threadId,
    content: opts.content,
    files: opts.files || [],
    deepResearch: Boolean(opts.deepResearch),
    webSearch: Boolean(opts.webSearch),
    targetAgentId: opts.targetAgentId ?? null,
    targetProvider: opts.targetProvider ?? null,
    targetModel: opts.targetModel ?? null,
    configOverrides: opts.configOverrides,
    submissionOptions: opts.submissionOptions,
    position,
    createdAt: now,
  }
}

export function updateQueuedMessage(threadId: string, queuedId: string, content: string): QueuedTurn | null {
  const row = stmt(
    getDb(),
    "UPDATE queued_messages SET content = ? WHERE id = ? AND thread_id = ? AND status = 'queued' RETURNING *"
  ).get(content, queuedId, threadId) as QueuedRow | undefined
  return row ? mapQueued(row) : null
}

export function removeQueuedMessage(threadId: string, queuedId: string): QueuedTurn | null {
  const row = stmt(
    getDb(),
    "UPDATE queued_messages SET status = 'cancelled' WHERE id = ? AND thread_id = ? AND status = 'queued' RETURNING *"
  ).get(queuedId, threadId) as QueuedRow | undefined
  return row ? mapQueued(row) : null
}

export function popNextQueuedMessage(threadId: string): QueuedTurn | null {
  const db = getDb()
  return runInTransaction(db, () => {
    const row = stmt(
      db,
      "SELECT * FROM queued_messages WHERE thread_id = ? AND status = 'queued' ORDER BY position ASC, created_at ASC LIMIT 1"
    ).get(threadId) as QueuedRow | undefined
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
  const row = stmt(getDb(), "SELECT queue_held FROM threads WHERE id = ?").get(threadId) as
    { queue_held: number | null } | undefined
  return Boolean(row?.queue_held)
}

export function countQueuedMessages(threadId: string): number {
  const row = stmt(
    getDb(),
    "SELECT COUNT(*) AS cnt FROM queued_messages WHERE thread_id = ? AND status = 'queued'"
  ).get(threadId) as { cnt: number } | undefined
  return Number(row?.cnt || 0)
}

export function listThreadsWithQueuedMessages(): Array<{
  threadId: string
  queuedCount: number
  queueHeld: boolean
  activeAgentId: string
}> {
  const rows = stmt(
    getDb(),
    `SELECT q.thread_id, COUNT(*) AS queued_count, COALESCE(t.queue_held, 0) AS queue_held,
       COALESCE(t.active_agent_id, 'builtin') AS active_agent_id
     FROM queued_messages q JOIN threads t ON t.id = q.thread_id
     WHERE q.status = 'queued' GROUP BY q.thread_id`
  ).all() as Array<{ thread_id: string; queued_count: number; queue_held: number; active_agent_id: string }>
  return rows.map((r) => ({
    threadId: r.thread_id,
    queuedCount: Number(r.queued_count),
    queueHeld: Boolean(r.queue_held),
    activeAgentId: r.active_agent_id || "builtin",
  }))
}
