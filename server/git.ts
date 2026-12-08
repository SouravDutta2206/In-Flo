import { execFile } from "node:child_process"
import fs from "node:fs"
import { promisify } from "node:util"
import { resolveWorkspacePath } from "@/server/tools/workspace-guard"
import type { ProjectGitInfo } from "@/types/agent"

const execFileAsync = promisify(execFile)

const MAX_UNTRACKED_STAT_BYTES = 256 * 1024

export interface WorkspaceGitSummary {
  isGitRepo: boolean
  branch: string | null
  upstream: string | null
  hasRemote: boolean
  dirty: boolean
  ahead: number
  behind: number
  stagedCount: number
  unstagedCount: number
  untrackedCount: number
  stashCount: number
  changedFiles: number
  added: number
  removed: number
}

export async function runGitCommand(
  cwd: string,
  args: string[],
  timeout = 10_000
): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  try {
    const { stdout, stderr } = await execFileAsync("git", args, {
      cwd,
      timeout,
      windowsHide: true,
      maxBuffer: 4 * 1024 * 1024,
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

function unquoteGitPath(raw: string): string {
  let p = raw.trim()
  if (p.includes(" -> ")) {
    p = p.split(" -> ").pop()!.trim()
  }
  if (p.startsWith('"') && p.endsWith('"')) {
    p = p.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, "\\")
  }
  return p
}

export function quickCountFileLines(absPath: string): { lines: number; binary: boolean } {
  try {
    const stat = fs.statSync(absPath)
    if (!stat.isFile() || stat.size === 0) return { lines: 0, binary: false }
    if (stat.size > MAX_UNTRACKED_STAT_BYTES) {
      const fd = fs.openSync(absPath, "r")
      try {
        const sample = Buffer.alloc(4096)
        const bytesRead = fs.readSync(fd, sample, 0, 4096, 0)
        if (sample.subarray(0, bytesRead).includes(0)) {
          return { lines: 0, binary: true }
        }
        return { lines: Math.max(1, Math.round(stat.size / 42)), binary: false }
      } finally {
        fs.closeSync(fd)
      }
    }
    const buf = fs.readFileSync(absPath)
    if (buf.subarray(0, Math.min(buf.length, 4096)).includes(0)) {
      return { lines: 0, binary: true }
    }
    let lines = 0
    for (let i = 0; i < buf.length; i++) {
      if (buf[i] === 10) lines++
    }
    if (buf[buf.length - 1] !== 10) lines++
    return { lines, binary: false }
  } catch {
    return { lines: 0, binary: false }
  }
}

/**
 * Single source of truth for Git status + accurate tracked & untracked line totals.
 * Shared across /api/workspace/git, /api/projects, Header Diff button, and ThreadDetailsPanel.
 */
export async function getWorkspaceGitSummary(rootPath: string): Promise<WorkspaceGitSummary> {
  const empty: WorkspaceGitSummary = {
    isGitRepo: false,
    branch: null,
    upstream: null,
    hasRemote: false,
    dirty: false,
    ahead: 0,
    behind: 0,
    stagedCount: 0,
    unstagedCount: 0,
    untrackedCount: 0,
    stashCount: 0,
    changedFiles: 0,
    added: 0,
    removed: 0,
  }

  if (!rootPath || !fs.existsSync(rootPath)) {
    return empty
  }

  const branchRes = await runGitCommand(rootPath, ["rev-parse", "--abbrev-ref", "HEAD"], 3000)
  if (!branchRes.ok || !branchRes.stdout.trim()) {
    return empty
  }

  const branch = branchRes.stdout.trim()

  const [statusRes, numstatRes, upstreamRes, revListRes, remotesRes, stashRes] = await Promise.all([
    runGitCommand(rootPath, ["status", "--porcelain=v1", "-uall"], 5000),
    runGitCommand(rootPath, ["diff", "--numstat", "-w", "HEAD"], 5000),
    runGitCommand(rootPath, ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}"], 2500),
    runGitCommand(rootPath, ["rev-list", "--left-right", "--count", "@{upstream}...HEAD"], 2500),
    runGitCommand(rootPath, ["remote"], 2500),
    runGitCommand(rootPath, ["stash", "list"], 2500),
  ])

  let stagedCount = 0
  let unstagedCount = 0
  let untrackedCount = 0
  let untrackedAdded = 0
  const files = new Set<string>()

  if (statusRes.ok && statusRes.stdout) {
    for (const line of statusRes.stdout.split(/\r?\n/)) {
      if (!line || line.length < 4) continue
      const x = line[0]
      const y = line[1]
      const fp = unquoteGitPath(line.slice(3))
      if (!fp) continue
      files.add(fp)
      if (x === "?" && y === "?") {
        untrackedCount++
        try {
          const abs = resolveWorkspacePath(rootPath, fp)
          const counted = quickCountFileLines(abs)
          if (!counted.binary) untrackedAdded += counted.lines
        } catch {
          // ignore
        }
      } else {
        if (x !== " " && x !== "?") stagedCount++
        if (y !== " " && y !== "?") unstagedCount++
      }
    }
  }

  let added = untrackedAdded
  let removed = 0
  if (numstatRes.ok && numstatRes.stdout) {
    for (const line of numstatRes.stdout.split(/\r?\n/)) {
      if (!line) continue
      const [a, r] = line.split("\t")
      const aNum = Number.parseInt(a, 10)
      const rNum = Number.parseInt(r, 10)
      if (Number.isFinite(aNum)) added += aNum
      if (Number.isFinite(rNum)) removed += rNum
    }
  }

  let behind = 0
  let ahead = 0
  if (revListRes.ok && revListRes.stdout.trim()) {
    const parts = revListRes.stdout.trim().split(/\s+/)
    behind = Number.parseInt(parts[0] || "0", 10) || 0
    ahead = Number.parseInt(parts[1] || "0", 10) || 0
  }

  const upstream = upstreamRes.ok && upstreamRes.stdout.trim() ? upstreamRes.stdout.trim() : null
  const hasRemote = Boolean(remotesRes.ok && remotesRes.stdout.trim().length > 0)
  const stashCount =
    stashRes.ok && stashRes.stdout.trim()
      ? stashRes.stdout.trim().split(/\r?\n/).filter(Boolean).length
      : 0

  return {
    isGitRepo: true,
    branch,
    upstream,
    hasRemote,
    dirty: files.size > 0,
    ahead,
    behind,
    stagedCount,
    unstagedCount,
    untrackedCount,
    stashCount,
    changedFiles: files.size,
    added,
    removed,
  }
}

export async function listWorkspaceBranches(rootPath: string): Promise<{
  current: string | null
  local: string[]
  remote: string[]
}> {
  const [localRes, remoteRes] = await Promise.all([
    runGitCommand(
      rootPath,
      ["for-each-ref", "--sort=-committerdate", "--format=%(HEAD)\t%(refname:short)", "refs/heads"],
      4000
    ),
    runGitCommand(
      rootPath,
      ["for-each-ref", "--sort=-committerdate", "--format=%(refname:short)", "refs/remotes"],
      4000
    ),
  ])

  let current: string | null = null
  const local: string[] = []
  if (localRes.ok && localRes.stdout) {
    for (const line of localRes.stdout.split(/\r?\n/)) {
      if (!line) continue
      const [head, name] = line.split("\t")
      if (!name) continue
      if (head === "*") current = name
      local.push(name)
    }
  }

  const remote: string[] = []
  if (remoteRes.ok && remoteRes.stdout) {
    for (const line of remoteRes.stdout.split(/\r?\n/)) {
      const name = line.trim()
      if (!name || name.endsWith("/HEAD")) continue
      remote.push(name)
    }
  }

  return { current, local, remote }
}

export async function getProjectGitInfo(rootPath: string): Promise<ProjectGitInfo> {
  const summary = await getWorkspaceGitSummary(rootPath)
  return {
    branch: summary.branch,
    dirty: summary.dirty,
    added: summary.added,
    removed: summary.removed,
  }
}
