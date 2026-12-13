import { v4 as uuidv4 } from "uuid"
import type { CheckpointSummary } from "@/shared/contracts/runs/status"
import { dynamicUpdate, stmt } from "@/server/db/core/statements"
import { getDb } from "@/server/db/core/connection"
import { nowIso, safeJsonParse, toJson } from "@/server/db/core/serialization"

// ── Checkpoints ──────────────────────────────────────────────────────────────

export interface CheckpointRecord extends CheckpointSummary {
  workspacePath: string
  gitRefBefore: string | null
  gitRefAfter: string | null
}

type CheckpointRow = {
  id: string
  thread_id: string
  run_id: string
  run_ordinal: number
  workspace_path: string
  git_ref_before: string | null
  git_ref_after: string | null
  files_changed_json: string
  status: string
  created_at: string
}

const mapCheckpoint = (r: CheckpointRow): CheckpointRecord => ({
  id: r.id,
  threadId: r.thread_id,
  runId: r.run_id,
  runOrdinal: Number(r.run_ordinal),
  workspacePath: r.workspace_path,
  gitRefBefore: r.git_ref_before ?? null,
  gitRefAfter: r.git_ref_after ?? null,
  filesChanged: safeJsonParse<string[]>(r.files_changed_json, []),
  status: r.status as CheckpointSummary["status"],
  createdAt: r.created_at,
})

export function createCheckpoint(opts: {
  threadId: string
  runId: string
  runOrdinal: number
  workspacePath: string
  gitRefBefore?: string | null
  status?: CheckpointSummary["status"]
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
    id,
    threadId: opts.threadId,
    runId: opts.runId,
    runOrdinal: opts.runOrdinal,
    workspacePath: opts.workspacePath,
    gitRefBefore,
    gitRefAfter: null,
    filesChanged: [],
    status,
    createdAt: now,
  }
}

export function updateCheckpoint(
  checkpointId: string,
  updates: {
    gitRefBefore?: string | null
    gitRefAfter?: string | null
    filesChanged?: string[]
    status?: CheckpointSummary["status"]
  }
): CheckpointRecord | null {
  const row = dynamicUpdate<typeof updates, CheckpointRow>(
    getDb(),
    "checkpoints",
    "id",
    checkpointId,
    updates,
    {
      gitRefBefore: "git_ref_before",
      gitRefAfter: "git_ref_after",
      filesChanged: ["files_changed_json", toJson],
      status: "status",
    },
    { returning: "*" }
  )
  return row ? mapCheckpoint(row) : null
}

export function listCheckpointsForThread(threadId: string): CheckpointSummary[] {
  return (
    stmt(
      getDb(),
      "SELECT * FROM checkpoints WHERE thread_id = ? AND status != 'rolled_back' ORDER BY run_ordinal ASC"
    ).all(threadId) as unknown as CheckpointRow[]
  ).map((r) => {
    const { id, threadId: tId, runId, runOrdinal, filesChanged, status, createdAt } = mapCheckpoint(r)
    return { id, threadId: tId, runId, runOrdinal, filesChanged, status, createdAt }
  })
}

export function listFullCheckpointsForThread(threadId: string): CheckpointRecord[] {
  return (
    stmt(getDb(), "SELECT * FROM checkpoints WHERE thread_id = ? ORDER BY run_ordinal ASC").all(
      threadId
    ) as unknown as CheckpointRow[]
  ).map(mapCheckpoint)
}

export function getCheckpointForOrdinal(threadId: string, runOrdinal: number): CheckpointRecord | null {
  const row = stmt(
    getDb(),
    "SELECT * FROM checkpoints WHERE thread_id = ? AND run_ordinal = ? AND status != 'rolled_back' ORDER BY created_at DESC LIMIT 1"
  ).get(threadId, runOrdinal) as CheckpointRow | undefined
  return row ? mapCheckpoint(row) : null
}

export function getEarliestActiveCheckpoint(threadId: string): CheckpointRecord | null {
  const row = stmt(
    getDb(),
    "SELECT * FROM checkpoints WHERE thread_id = ? AND status != 'rolled_back' ORDER BY run_ordinal ASC, created_at DESC LIMIT 1"
  ).get(threadId) as CheckpointRow | undefined
  return row ? mapCheckpoint(row) : null
}
