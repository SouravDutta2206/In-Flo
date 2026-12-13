import type { RunManagerCheckpointHooks } from "@/server/agent/runs/run-contracts"
import fs from "node:fs"
import path from "node:path"
import { v4 as uuidv4 } from "uuid"
import {
  commitRollbackTransaction,
  createCheckpoint,
  getAgentSession,
  getCheckpointForOrdinal,
  getEarliestActiveCheckpoint,
  getThreadById,
  listAgentSessionsForThread,
  listFullCheckpointsForThread,
  updateAgentSession,
  updateCheckpoint,
} from "@/server/db"
import { runtimePathJoin, runtimeTmpdir } from "@/server/agent/auth/credentials/env-hygiene"
import { resolveBackendForAgent } from "@/server/agent/backend"
import { getRunManager, withWorkspaceGitLock } from "@/server/agent/runs/run-manager"
import { runGitCommand } from "@/server/workspace/git/git-client"
import type { CheckpointSummary } from "@/shared/contracts/runs/status"

const CHECKPOINT_MAX_BUFFER = 16 * 1024 * 1024

const runGit = (cwd: string, args: string[], extraEnv?: Record<string, string>, timeout = 15_000) =>
  runGitCommand(cwd, args, {
    timeout,
    maxBuffer: CHECKPOINT_MAX_BUFFER,
    env: extraEnv ? { ...process.env, ...extraEnv } : undefined,
  })

async function resolveGitRepoRoot(workspacePath: string): Promise<string | null> {
  if (!workspacePath || !fs.existsSync(workspacePath)) return null
  const res = await runGit(workspacePath, ["rev-parse", "--show-toplevel"], undefined, 4_000)
  return res.ok && res.stdout.trim() ? path.resolve(res.stdout.trim()) : null
}

const makeHiddenRefName = (threadId: string, runOrdinal: number, phase: "before" | "after") =>
  `refs/inflo/checkpoints/${threadId.replace(/[^a-zA-Z0-9_-]/g, "_")}/${runOrdinal}-${phase}`

async function withTempGitIndex<T>(
  prefix: string,
  fn: (env: Record<string, string>) => Promise<T>
): Promise<T> {
  const tmpIndex = runtimePathJoin(runtimeTmpdir(), `${prefix}-${uuidv4()}`)
  try {
    return await fn({ GIT_INDEX_FILE: tmpIndex })
  } finally {
    try {
      if (fs.existsSync(tmpIndex)) fs.unlinkSync(tmpIndex)
    } catch {
      /* ignore */
    }
  }
}

function normalizePathForCompare(p: string): string {
  const resolved = path.resolve(p)
  return process.platform === "win32" ? resolved.toLowerCase() : resolved
}

function getWorkspacePathspec(repoRoot: string, workspacePath: string): string | null {
  const resolvedRoot = path.resolve(repoRoot)
  const resolvedWorkspace = path.resolve(workspacePath)
  const rel = path.relative(resolvedRoot, resolvedWorkspace)
  if (!rel || rel === ".") return null
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error(`Workspace path "${workspacePath}" is outside Git repository "${repoRoot}".`)
  }
  return `:(literal)${rel.split(path.sep).join("/")}`
}

async function captureWorkingTreeHash(repoRoot: string, pathspec?: string | null): Promise<string> {
  return withTempGitIndex("inflo-idx", async (env) => {
    if ((await runGit(repoRoot, ["rev-parse", "--verify", "HEAD"], env, 4_000)).ok) {
      const readRes = await runGit(repoRoot, ["read-tree", "HEAD"], env, 10_000)
      if (!readRes.ok) throw new Error(`git read-tree HEAD failed: ${readRes.stderr}`)
    }
    const addArgs = pathspec ? ["add", "-A", "--", pathspec] : ["add", "-A"]
    const addRes = await runGit(repoRoot, addArgs, env, 20_000)
    if (!addRes.ok) throw new Error(`git add -A failed: ${addRes.stderr}`)
    const treeRes = await runGit(repoRoot, ["write-tree"], env, 10_000)
    if (!treeRes.ok || !treeRes.stdout.trim()) throw new Error(`git write-tree failed: ${treeRes.stderr}`)
    return treeRes.stdout.trim()
  })
}

async function commitTreeToHiddenRef(repoRoot: string, treeHash: string, refName: string): Promise<string> {
  const commitRes = await runGit(
    repoRoot,
    ["commit-tree", treeHash, "-m", `inflo checkpoint ${refName}`],
    undefined,
    10_000
  )
  if (!commitRes.ok || !commitRes.stdout.trim())
    throw new Error(`git commit-tree failed: ${commitRes.stderr}`)
  const updateRes = await runGit(repoRoot, ["update-ref", refName, commitRes.stdout.trim()], undefined, 5_000)
  if (!updateRes.ok) throw new Error(`git update-ref failed: ${updateRes.stderr}`)
  return refName
}

export function createCheckpointHooks(): RunManagerCheckpointHooks {
  return {
    captureBeforeTurn: async ({ threadId, runId, runOrdinal, workspacePath }) => {
      const repoRoot = await resolveGitRepoRoot(workspacePath)
      if (!repoRoot) {
        createCheckpoint({ threadId, runId, runOrdinal, workspacePath, status: "skipped" })
        return null
      }
      const normalizedWorkspace = path.resolve(workspacePath)
      const pathspec = getWorkspacePathspec(repoRoot, normalizedWorkspace)
      return withWorkspaceGitLock(repoRoot, async () => {
        const refBefore = makeHiddenRefName(threadId, runOrdinal, "before")
        try {
          const beforeTreeHash = await captureWorkingTreeHash(repoRoot, pathspec)
          await commitTreeToHiddenRef(repoRoot, beforeTreeHash, refBefore)
          const rec = createCheckpoint({
            threadId,
            runId,
            runOrdinal,
            workspacePath: normalizedWorkspace,
            gitRefBefore: refBefore,
            status: "pending",
          })
          return { checkpointId: rec.id, repoRoot, beforeTreeHash }
        } catch (err) {
          console.warn("[In-Flo Checkpoints] Failed before-turn snapshot:", err)
          createCheckpoint({
            threadId,
            runId,
            runOrdinal,
            workspacePath: normalizedWorkspace,
            status: "failed",
          })
          return null
        }
      })
    },

    captureAfterTurn: async ({
      checkpointId,
      repoRoot,
      beforeTreeHash,
      threadId,
      runOrdinal,
      workspacePath,
    }): Promise<CheckpointSummary | null> => {
      const pathspec = getWorkspacePathspec(repoRoot, workspacePath)
      return withWorkspaceGitLock(repoRoot, async () => {
        const refBefore = makeHiddenRefName(threadId, runOrdinal, "before")
        try {
          const afterTreeHash = await captureWorkingTreeHash(repoRoot, pathspec)
          let gitRefAfter = refBefore
          let filesChanged: string[] = []
          if (afterTreeHash !== beforeTreeHash) {
            gitRefAfter = makeHiddenRefName(threadId, runOrdinal, "after")
            await commitTreeToHiddenRef(repoRoot, afterTreeHash, gitRefAfter)
            const diffArgs = ["diff", "--name-only", refBefore, gitRefAfter]
            if (pathspec) diffArgs.push("--", pathspec)
            const diffRes = await runGit(repoRoot, diffArgs, undefined, 10_000)
            if (!diffRes.ok) {
              throw new Error(`git diff --name-only failed: ${diffRes.stderr}`)
            }
            filesChanged = diffRes.stdout
              .split(/\r?\n/)
              .map((l) => l.trim())
              .filter(Boolean)
          }
          const updated = updateCheckpoint(checkpointId, { gitRefAfter, filesChanged, status: "ready" })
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

export async function rollbackThreadToOrdinal(
  threadId: string,
  targetRunOrdinal: number
): Promise<RollbackResult> {
  const runManager = getRunManager()
  return runManager.withThreadLock(threadId, async () => {
    if (runManager.hasActiveRun(threadId)) {
      throw new Error("Cannot roll back while a run is active. Stop the active run first.")
    }
    const thread = getThreadById(threadId)
    if (!thread) throw new Error("Thread not found.")

    const cp =
      targetRunOrdinal === 0
        ? getEarliestActiveCheckpoint(threadId)
        : getCheckpointForOrdinal(threadId, targetRunOrdinal)
    const targetRef = targetRunOrdinal === 0 ? (cp?.gitRefBefore ?? null) : (cp?.gitRefAfter ?? null)
    const cpWorkspace = cp?.workspacePath ? path.resolve(cp.workspacePath) : null
    const threadWorkspace = thread.workspacePath ? path.resolve(thread.workspacePath) : null
    if (
      cpWorkspace &&
      threadWorkspace &&
      normalizePathForCompare(cpWorkspace) !== normalizePathForCompare(threadWorkspace)
    ) {
      throw new Error(
        `Cannot roll back because the thread workspace changed from "${cpWorkspace}" to "${threadWorkspace}". Switch back to the original workspace first.`
      )
    }
    const workspacePath = cpWorkspace || threadWorkspace || ""
    const repoRoot = workspacePath ? await resolveGitRepoRoot(workspacePath) : null
    if (!repoRoot || !targetRef) throw new Error("No valid Git checkpoint found for the selected turn.")
    const pathspec = getWorkspacePathspec(repoRoot, workspacePath)

    return withWorkspaceGitLock(repoRoot, async () => {
      if (!(await runGit(repoRoot, ["rev-parse", "--verify", targetRef])).ok) {
        throw new Error("Checkpoint Git snapshot is no longer available in this repository.")
      }

      for (const s of listAgentSessionsForThread(threadId)) {
        const backend = resolveBackendForAgent(s.agentId)
        const rolledBackNatively = backend?.rollbackSession
          ? await backend.rollbackSession(threadId, targetRunOrdinal)
          : false
        if (!rolledBackNatively) {
          const cur = getAgentSession(threadId, s.agentId)
          const alreadyReset =
            cur !== null &&
            cur.nativeSessionId === null &&
            cur.status === "idle" &&
            cur.lastSyncedMessageId === null &&
            cur.lastSyncedRunOrdinal === 0
          if (!alreadyReset) {
            await backend?.closeSession?.(threadId).catch(() => {})
            updateAgentSession(s.id, {
              nativeSessionId: null,
              status: "idle",
              lastSyncedMessageId: null,
              lastSyncedRunOrdinal: 0,
            })
          }
        }
      }

      const currentTmpRef = `refs/inflo/checkpoints/_rollback_tmp_${uuidv4().slice(0, 8)}`
      const restoredFiles: string[] = []
      const removedFiles: string[] = []
      const createdByRestore: string[] = []
      let touchedFilesystem = false
      let keepRecoveryRef = false
      try {
        await commitTreeToHiddenRef(repoRoot, await captureWorkingTreeHash(repoRoot, pathspec), currentTmpRef)
        const diffArgs = ["diff", "--name-status", "-z", targetRef, currentTmpRef]
        if (pathspec) diffArgs.push("--", pathspec)
        const diffRes = await runGit(repoRoot, diffArgs)
        if (!diffRes.ok) {
          throw new Error(`Failed to diff checkpoint snapshot: ${diffRes.stderr || "git diff failed"}`)
        }
        if (diffRes.stdout) {
          const tokens = diffRes.stdout.split("\0")
          for (let i = 0; i < tokens.length; i++) {
            const code = tokens[i]?.[0]
            if (!code) continue
            if (code === "R" || code === "C") {
              const oldPath = tokens[++i],
                newPath = tokens[++i]
              if (newPath) removedFiles.push(newPath)
              if (oldPath) {
                restoredFiles.push(oldPath)
                createdByRestore.push(oldPath)
              }
            } else {
              const filePath = tokens[++i]
              if (!filePath) continue
              if (code === "A") {
                removedFiles.push(filePath)
              } else {
                restoredFiles.push(filePath)
                if (code === "D") createdByRestore.push(filePath)
              }
            }
          }
        }

        const removeAddedFiles = () => {
          const errors: string[] = []
          for (const rel of removedFiles) {
            const abs = path.resolve(repoRoot, rel)
            try {
              const st = fs.lstatSync(abs)
              if (st.isFile() || st.isSymbolicLink()) {
                touchedFilesystem = true
                fs.unlinkSync(abs)
              }
            } catch (err) {
              if ((err as NodeJS.ErrnoException)?.code === "ENOENT") continue
              errors.push(`${rel}: ${err instanceof Error ? err.message : String(err)}`)
            }
          }
          if (errors.length > 0) {
            throw new Error(`Failed to remove files added after checkpoint: ${errors.join("; ")}`)
          }
        }

        if (restoredFiles.length > 0) {
          await withTempGitIndex("inflo-restore-idx", async (restoreEnv) => {
            const readRes = await runGit(repoRoot, ["read-tree", targetRef], restoreEnv, 10_000)
            if (!readRes.ok) {
              throw new Error(`Failed to load checkpoint tree: ${readRes.stderr || "git read-tree failed"}`)
            }
            removeAddedFiles()
            touchedFilesystem = true
            for (let i = 0; i < restoredFiles.length; i += 50) {
              const checkoutRes = await runGit(
                repoRoot,
                ["checkout-index", "-f", "--", ...restoredFiles.slice(i, i + 50)],
                restoreEnv,
                15_000
              )
              if (!checkoutRes.ok) {
                throw new Error(
                  `Failed to restore checkpoint files: ${checkoutRes.stderr || "git checkout-index failed"}`
                )
              }
            }
          })
        } else {
          removeAddedFiles()
        }

        commitRollbackTransaction(threadId, targetRunOrdinal)
      } catch (err) {
        // Restore pre-rollback snapshot if partial mutations occurred; keep temp ref if recovery fails
        if (touchedFilesystem && (removedFiles.length > 0 || restoredFiles.length > 0)) {
          let recoveryFailed = false
          try {
            const createdSet = new Set(createdByRestore)
            for (const rel of createdSet) {
              const abs = path.resolve(repoRoot, rel)
              try {
                const st = fs.lstatSync(abs)
                if (st.isFile() || st.isSymbolicLink()) fs.unlinkSync(abs)
              } catch (unlinkErr) {
                if ((unlinkErr as NodeJS.ErrnoException)?.code !== "ENOENT") recoveryFailed = true
              }
            }
            const toRestoreBack = [
              ...new Set([...removedFiles, ...restoredFiles.filter((f) => !createdSet.has(f))]),
            ]
            if (toRestoreBack.length > 0) {
              await withTempGitIndex("inflo-revert-idx", async (revertEnv) => {
                const readRes = await runGit(repoRoot, ["read-tree", currentTmpRef], revertEnv, 10_000)
                if (!readRes.ok) {
                  recoveryFailed = true
                  return
                }
                for (let i = 0; i < toRestoreBack.length; i += 50) {
                  const coRes = await runGit(
                    repoRoot,
                    ["checkout-index", "-f", "--", ...toRestoreBack.slice(i, i + 50)],
                    revertEnv,
                    15_000
                  )
                  if (!coRes.ok) recoveryFailed = true
                }
              })
            }
          } catch {
            recoveryFailed = true
          }
          if (recoveryFailed) {
            keepRecoveryRef = true
            const baseMsg = err instanceof Error ? err.message : String(err)
            throw new Error(
              `${baseMsg} (Automatic pre-rollback recovery was incomplete; snapshot retained at ${currentTmpRef})`
            )
          }
        }
        throw err
      } finally {
        if (!keepRecoveryRef) {
          await runGit(repoRoot, ["update-ref", "-d", currentTmpRef]).catch(() => {})
        }
      }

      return { targetRunOrdinal, restoredFiles, removedFiles }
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
      for (const ref of refs)
        await runGit(repoRoot, ["update-ref", "-d", ref], undefined, 4_000).catch(() => {})
    }).catch(() => {})
  }
}
