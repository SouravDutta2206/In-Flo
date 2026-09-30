import { execFile } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { promisify } from "node:util"
import { v4 as uuidv4 } from "uuid"
import {
  commitRollbackTransaction,
  createCheckpoint,
  getCheckpointForOrdinal,
  getThreadWithMessages,
  listAgentSessionsForThread,
  listFullCheckpointsForThread,
  updateAgentSession,
  updateCheckpoint,
} from "@/server/db"
import { runtimePathJoin, runtimeTmpdir } from "@/server/agent/auth/env-hygiene"
import { BUILTIN_AGENT_ID, resolveBackendForAgent } from "@/server/agent/backend"
import {
  getRunManager,
  withWorkspaceGitLock,
  type RunManagerCheckpointHooks,
} from "@/server/agent/run-manager"
import type { CheckpointSummary } from "@/types/agent"

const execFileAsync = promisify(execFile)

async function runGitWithEnv(
  cwd: string,
  args: string[],
  extraEnv?: Record<string, string>,
  timeoutMs = 15_000
): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  try {
    const { stdout, stderr } = await execFileAsync("git", args, {
      cwd,
      timeout: timeoutMs,
      windowsHide: true,
      maxBuffer: 16 * 1024 * 1024,
      env: extraEnv ? { ...process.env, ...extraEnv } : process.env,
    })
    return { ok: true, stdout, stderr }
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string; message?: string }
    return {
      ok: false,
      stdout: e.stdout || "",
      stderr: e.stderr || e.message || "Git command failed",
    }
  }
}

async function resolveGitRepoRoot(workspacePath: string): Promise<string | null> {
  if (!workspacePath || !fs.existsSync(workspacePath)) return null
  const res = await runGitWithEnv(workspacePath, ["rev-parse", "--show-toplevel"], undefined, 4000)
  if (!res.ok || !res.stdout.trim()) return null
  return path.resolve(res.stdout.trim())
}

function makeHiddenRefName(threadId: string, runOrdinal: number, phase: "before" | "after"): string {
  const safeThread = threadId.replace(/[^a-zA-Z0-9_-]/g, "_")
  return `refs/inflo/checkpoints/${safeThread}/${runOrdinal}-${phase}`
}

/**
 * Snapshot the entire working tree (tracked + untracked non-ignored files) to a hidden Git ref
 * using a temporary `GIT_INDEX_FILE` so the user's real `.git/index` and commit history are NEVER touched.
 */
async function captureHiddenRef(repoRoot: string, refName: string): Promise<string> {
  const tmpIndex = runtimePathJoin(runtimeTmpdir(), `inflo-idx-${uuidv4()}`)
  const env = { GIT_INDEX_FILE: tmpIndex }
  try {
    // Seed temp index from HEAD if repo already has commits
    const headCheck = await runGitWithEnv(repoRoot, ["rev-parse", "--verify", "HEAD"], env, 4000)
    if (headCheck.ok) {
      await runGitWithEnv(repoRoot, ["read-tree", "HEAD"], env, 10_000)
    }

    const addRes = await runGitWithEnv(repoRoot, ["add", "-A"], env, 20_000)
    if (!addRes.ok) {
      throw new Error(`git add -A failed: ${addRes.stderr}`)
    }

    const treeRes = await runGitWithEnv(repoRoot, ["write-tree"], env, 10_000)
    if (!treeRes.ok || !treeRes.stdout.trim()) {
      throw new Error(`git write-tree failed: ${treeRes.stderr}`)
    }
    const treeHash = treeRes.stdout.trim()

    const commitRes = await runGitWithEnv(
      repoRoot,
      ["commit-tree", treeHash, "-m", `inflo checkpoint ${refName}`],
      env,
      10_000
    )
    if (!commitRes.ok || !commitRes.stdout.trim()) {
      throw new Error(`git commit-tree failed: ${commitRes.stderr}`)
    }
    const commitHash = commitRes.stdout.trim()

    const updateRes = await runGitWithEnv(
      repoRoot,
      ["update-ref", refName, commitHash],
      undefined,
      5000
    )
    if (!updateRes.ok) {
      throw new Error(`git update-ref failed: ${updateRes.stderr}`)
    }

    return refName
  } finally {
    try {
      if (fs.existsSync(tmpIndex)) fs.unlinkSync(tmpIndex)
    } catch {
      // ignore
    }
  }
}

export function createCheckpointHooks(): RunManagerCheckpointHooks {
  return {
    captureBeforeTurn: async ({ threadId, runId, runOrdinal, workspacePath }) => {
      const repoRoot = await resolveGitRepoRoot(workspacePath)
      if (!repoRoot) {
        createCheckpoint({
          threadId,
          runId,
          runOrdinal,
          workspacePath,
          status: "skipped",
        })
        return null
      }

      return withWorkspaceGitLock(repoRoot, async () => {
        const refBefore = makeHiddenRefName(threadId, runOrdinal, "before")
        try {
          await captureHiddenRef(repoRoot, refBefore)
          const rec = createCheckpoint({
            threadId,
            runId,
            runOrdinal,
            workspacePath: repoRoot,
            gitRefBefore: refBefore,
            status: "pending",
          })
          return rec.id
        } catch (err) {
          console.warn("[In-Flo Checkpoints] Failed before-turn snapshot:", err)
          createCheckpoint({
            threadId,
            runId,
            runOrdinal,
            workspacePath: repoRoot,
            status: "failed",
          })
          return null
        }
      })
    },

    captureAfterTurn: async ({
      checkpointId,
      threadId,
      runOrdinal,
      workspacePath,
    }): Promise<CheckpointSummary | null> => {
      const repoRoot = await resolveGitRepoRoot(workspacePath)
      if (!repoRoot) return null

      return withWorkspaceGitLock(repoRoot, async () => {
        const refBefore = makeHiddenRefName(threadId, runOrdinal, "before")
        const refAfter = makeHiddenRefName(threadId, runOrdinal, "after")
        try {
          await captureHiddenRef(repoRoot, refAfter)
          const diffRes = await runGitWithEnv(
            repoRoot,
            ["diff", "--name-only", refBefore, refAfter],
            undefined,
            10_000
          )
          const filesChanged = diffRes.ok
            ? diffRes.stdout
                .split(/\r?\n/)
                .map((l) => l.trim())
                .filter(Boolean)
            : []

          const updated = updateCheckpoint(checkpointId, {
            gitRefAfter: refAfter,
            filesChanged,
            status: "ready",
          })
          if (!updated) return null
          return {
            id: updated.id,
            threadId: updated.threadId,
            runId: updated.runId,
            runOrdinal: updated.runOrdinal,
            filesChanged: updated.filesChanged,
            status: updated.status,
            createdAt: updated.createdAt,
          }
        } catch (err) {
          console.warn("[In-Flo Checkpoints] Failed after-turn snapshot:", err)
          updateCheckpoint(checkpointId, { status: "failed" })
          return null
        }
      })
    },
  }
}

export interface RollbackResult {
  targetRunOrdinal: number
  restoredFiles: string[]
  removedFiles: string[]
}

/**
 * Coordinated checkpoint + conversation rollback to the end of `targetRunOrdinal`
 * (or `0` to revert to before turn 1).
 */
export async function rollbackThreadToOrdinal(
  threadId: string,
  targetRunOrdinal: number
): Promise<RollbackResult> {
  const runManager = getRunManager()
  return runManager.withThreadLock(threadId, async () => {
    if (runManager.hasActiveRun(threadId)) {
      throw new Error("Cannot roll back while a run is active. Stop the active run first.")
    }

    const thread = getThreadWithMessages(threadId)
    if (!thread) {
      throw new Error("Thread not found.")
    }

    let targetRef: string | null = null
    let workspacePath = thread.workspacePath || ""

    if (targetRunOrdinal === 0) {
      const firstCp = getCheckpointForOrdinal(threadId, 1)
      targetRef = firstCp?.gitRefBefore ?? null
      workspacePath = firstCp?.workspacePath || workspacePath
    } else {
      const targetCp = getCheckpointForOrdinal(threadId, targetRunOrdinal)
      targetRef = targetCp?.gitRefAfter ?? null
      workspacePath = targetCp?.workspacePath || workspacePath
    }

    const repoRoot = workspacePath ? await resolveGitRepoRoot(workspacePath) : null
    if (!repoRoot || !targetRef) {
      throw new Error("No valid Git checkpoint found for the selected turn.")
    }

    return withWorkspaceGitLock(repoRoot, async () => {
      // Verify ref exists
      const verifyRes = await runGitWithEnv(repoRoot, ["rev-parse", "--verify", targetRef!])
      if (!verifyRes.ok) {
        throw new Error("Checkpoint Git snapshot is no longer available in this repository.")
      }

      // 1. Coordinate agent sessions BEFORE modifying files on disk
      const sessions = listAgentSessionsForThread(threadId)
      for (const s of sessions) {
        if (s.agentId === BUILTIN_AGENT_ID) continue
        const backend = resolveBackendForAgent(s.agentId)
        let rolledBackNatively = false
        if (backend?.rollbackSession) {
          rolledBackNatively = await backend.rollbackSession(threadId, targetRunOrdinal)
        }
        if (!rolledBackNatively) {
          await backend?.closeSession?.(threadId).catch(() => {})
          updateAgentSession(s.id, {
            nativeSessionId: null,
            status: "idle",
            lastSyncedMessageId: null,
            lastSyncedRunOrdinal: 0,
          })
        }
      }

      // 2. Capture current working tree snapshot to diff accurately against targetRef
      const currentTmpRef = `refs/inflo/checkpoints/_rollback_tmp_${uuidv4().slice(0, 8)}`
      const restoredFiles: string[] = []
      const removedFiles: string[] = []

      try {
        await captureHiddenRef(repoRoot, currentTmpRef)
        const diffRes = await runGitWithEnv(repoRoot, [
          "diff",
          "--name-status",
          "-z",
          targetRef!,
          currentTmpRef,
        ])

        if (diffRes.ok && diffRes.stdout) {
          const tokens = diffRes.stdout.split("\0")
          for (let i = 0; i < tokens.length; i++) {
            const status = tokens[i]
            if (!status) continue
            const code = status[0]
            if (code === "R" || code === "C") {
              const oldPath = tokens[++i]
              const newPath = tokens[++i]
              if (newPath) removedFiles.push(newPath)
              if (oldPath) restoredFiles.push(oldPath)
            } else {
              const filePath = tokens[++i]
              if (!filePath) continue
              if (code === "A") {
                // Added after targetRef -> remove from working tree (gitignored files are not in snapshot)
                removedFiles.push(filePath)
              } else {
                // Modified or deleted after targetRef -> restore from targetRef
                restoredFiles.push(filePath)
              }
            }
          }
        }

        // Remove newly created files
        for (const rel of removedFiles) {
          const abs = path.resolve(repoRoot, rel)
          try {
            if (fs.existsSync(abs) && fs.statSync(abs).isFile()) {
              fs.unlinkSync(abs)
            }
          } catch {
            // ignore
          }
        }

        // Restore modified/deleted files using temp GIT_INDEX_FILE so real staging area is untouched
        if (restoredFiles.length > 0) {
          const tmpIdx = runtimePathJoin(runtimeTmpdir(), `inflo-restore-idx-${uuidv4()}`)
          const restoreEnv = { GIT_INDEX_FILE: tmpIdx }
          try {
            await runGitWithEnv(repoRoot, ["read-tree", targetRef!], restoreEnv, 10_000)
            // Checkout files in chunks to avoid Windows command-line length limits
            const CHUNK = 50
            for (let i = 0; i < restoredFiles.length; i += CHUNK) {
              const slice = restoredFiles.slice(i, i + CHUNK)
              await runGitWithEnv(
                repoRoot,
                ["checkout-index", "-f", "--", ...slice],
                restoreEnv,
                15_000
              )
            }
          } finally {
            try {
              if (fs.existsSync(tmpIdx)) fs.unlinkSync(tmpIdx)
            } catch {
              // ignore
            }
          }
        }
      } finally {
        await runGitWithEnv(repoRoot, ["update-ref", "-d", currentTmpRef]).catch(() => {})
      }

      // 3. Commit ACID SQLite rollback transaction
      commitRollbackTransaction(threadId, targetRunOrdinal)

      return {
        targetRunOrdinal,
        restoredFiles,
        removedFiles,
      }
    })
  })
}

export async function pruneHiddenCheckpointRefsForThread(threadId: string): Promise<void> {
  const checkpoints = listFullCheckpointsForThread(threadId)
  if (checkpoints.length === 0) return
  const byWorkspace = new Map<string, Set<string>>()
  for (const cp of checkpoints) {
    const refs = byWorkspace.get(cp.workspacePath) ?? new Set<string>()
    if (cp.gitRefBefore) refs.add(cp.gitRefBefore)
    if (cp.gitRefAfter) refs.add(cp.gitRefAfter)
    byWorkspace.set(cp.workspacePath, refs)
  }
  for (const [workspacePath, refs] of byWorkspace.entries()) {
    const repoRoot = await resolveGitRepoRoot(workspacePath)
    if (!repoRoot) continue
    await withWorkspaceGitLock(repoRoot, async () => {
      for (const ref of refs) {
        await runGitWithEnv(repoRoot, ["update-ref", "-d", ref], undefined, 4000).catch(() => {})
      }
    }).catch(() => {})
  }
}
