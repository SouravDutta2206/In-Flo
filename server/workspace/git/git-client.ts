import { execFile } from "node:child_process"
import fsp from "node:fs/promises"
import path from "node:path"
import { promisify } from "node:util"
import { mapConcurrent } from "@/server/infrastructure/async-lock"
import { hasNullByte, readFilePrefix, resolveWorkspacePath } from "@/server/workspace/access/workspace-guard"
import type { ProjectGitInfo } from "@/shared/contracts/projects"

export type { ProjectGitInfo }

const execFileAsync = promisify(execFile)
const MAX_UNTRACKED_STAT_BYTES = 256 * 1024
const UNTRACKED_LINE_CONCURRENCY = 8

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

export interface WorkspaceBranchInfo {
  current: string | null
  local: string[]
  remote: string[]
}

interface FileChange {
  path: string
  status: "modified" | "added" | "deleted" | "renamed" | "untracked"
  added: number
  removed: number
  binary: boolean
}

export async function runGitCommand(
  cwd: string,
  args: string[],
  timeoutOrOpts: number | { timeout?: number; env?: NodeJS.ProcessEnv; maxBuffer?: number } = 10_000
): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  const opts = typeof timeoutOrOpts === "number" ? { timeout: timeoutOrOpts } : timeoutOrOpts
  try {
    const { stdout, stderr } = await execFileAsync("git", args, {
      cwd,
      timeout: opts.timeout ?? 10_000,
      env: opts.env,
      windowsHide: true,
      maxBuffer: opts.maxBuffer ?? 4 * 1024 * 1024,
    })
    return { ok: true, stdout, stderr }
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string; message?: string }
    return { ok: false, stdout: e.stdout || "", stderr: e.stderr || e.message || "Git command failed" }
  }
}

async function quickCountFileLines(absPath: string): Promise<{ lines: number; binary: boolean }> {
  try {
    const stat = await fsp.stat(absPath)
    if (!stat.isFile() || stat.size === 0) return { lines: 0, binary: false }
    if (stat.size > MAX_UNTRACKED_STAT_BYTES) {
      const sample = await readFilePrefix(absPath, 4096)
      return hasNullByte(sample, 4096)
        ? { lines: 0, binary: true }
        : { lines: Math.max(1, Math.round(stat.size / 42)), binary: false }
    }
    const buf = await fsp.readFile(absPath)
    if (hasNullByte(buf, 4096)) return { lines: 0, binary: true }
    let lines = 0
    for (let pos = 0; (pos = buf.indexOf(10, pos)) !== -1; pos++) lines++
    return { lines: lines + (buf.length > 0 && buf[buf.length - 1] !== 10 ? 1 : 0), binary: false }
  } catch {
    return { lines: 0, binary: false }
  }
}

type LineStats = Pick<FileChange, "added" | "removed" | "binary">
const emptyLineStats: LineStats = { added: 0, removed: 0, binary: false }

function parseGitNumstat(stdout: string): Map<string, LineStats> {
  const stats = new Map<string, LineStats>()
  const records = stdout.split("\0")
  for (let i = 0; i < records.length; i++) {
    const record = records[i]
    const firstTab = record.indexOf("\t")
    const secondTab = record.indexOf("\t", firstTab + 1)
    if (firstTab < 0 || secondTab < 0) continue
    // In -z mode a rename has an empty path field, followed by old and new paths.
    const filePath = record.slice(secondTab + 1) || records[(i += 2)]
    const added = record.slice(0, firstTab)
    const removed = record.slice(firstTab + 1, secondTab)
    if (filePath) {
      stats.set(filePath, {
        added: Number.parseInt(added, 10) || 0,
        removed: Number.parseInt(removed, 10) || 0,
        binary: added === "-" && removed === "-",
      })
    }
  }
  return stats
}

function nthFieldTail(line: string, spaces: number): string {
  let pos = 0
  for (let i = 0; i < spaces; i++) {
    const next = line.indexOf(" ", pos)
    if (next === -1) return ""
    pos = next + 1
  }
  return line.slice(pos)
}

function parseGitStatusV2(stdout: string) {
  let branch: string | null = null,
    upstream: string | null = null
  let isInitial = false,
    ahead = 0,
    behind = 0,
    stashCount = 0
  let stagedCount = 0,
    unstagedCount = 0,
    untrackedCount = 0
  const changes = new Map<string, FileChange["status"]>()
  const records = stdout.split("\0")
  for (let i = 0; i < records.length; i++) {
    const line = records[i]
    if (!line) continue
    if (line.startsWith("# ")) {
      if (line.startsWith("# branch.oid ")) isInitial = line.slice(13).trim() === "(initial)"
      else if (line.startsWith("# branch.head ")) {
        const h = line.slice(14).trim()
        branch = h === "(detached)" ? "HEAD" : h || null
      } else if (line.startsWith("# branch.upstream ")) upstream = line.slice(18).trim() || null
      else if (line.startsWith("# branch.ab ")) {
        const [a, b] = line.slice(12).trim().split(/\s+/)
        ahead = Math.abs(Number.parseInt(a || "0", 10)) || 0
        behind = Math.abs(Number.parseInt(b || "0", 10)) || 0
      } else if (line.startsWith("# stash ")) stashCount = Number.parseInt(line.slice(8).trim(), 10) || 0
    } else if (line.startsWith("? ")) {
      const filePath = line.slice(2)
      if (changes.has(filePath)) continue
      changes.set(filePath, "untracked")
      untrackedCount++
    } else if (
      (line.startsWith("1 ") || line.startsWith("2 ") || line.startsWith("u ")) &&
      line.length >= 4
    ) {
      const [tag, , x, y] = line
      const filePath = nthFieldTail(line, tag === "1" ? 8 : tag === "2" ? 9 : 10)
      if (tag === "2") i++ // Skip the original path of a rename or copy.
      if (!filePath || changes.has(filePath)) continue
      const xy = x + y
      const status = xy.includes("A")
        ? "added"
        : xy.includes("D")
          ? "deleted"
          : xy.includes("R")
            ? "renamed"
            : "modified"
      changes.set(filePath, status)
      if (x !== ".") stagedCount++
      if (y !== ".") unstagedCount++
    }
  }
  return {
    branch,
    isInitial,
    upstream,
    ahead,
    behind,
    stashCount,
    stagedCount,
    unstagedCount,
    untrackedCount,
    changes,
  }
}

export async function getWorkspaceChanges(
  rootPath: string,
  {
    includeRemotes = false,
    ignoreWhitespace = true,
    timeout = 5000,
  }: {
    includeRemotes?: boolean
    ignoreWhitespace?: boolean
    timeout?: number
  } = {}
) {
  if (
    !rootPath ||
    !(await fsp.stat(rootPath).then(
      (s) => s.isDirectory(),
      () => false
    ))
  )
    return null
  const args = ["status", "--porcelain=v2", "-z", "--branch", "-uall"]
  if (includeRemotes) args.push("--show-stash")
  const gitOptions = { timeout, maxBuffer: 8 * 1024 * 1024 }
  const statusRes = await runGitCommand(rootPath, args, gitOptions)
  if (!statusRes.ok) return null

  const parsed = parseGitStatusV2(statusRes.stdout)
  const files: FileChange[] = Array.from(parsed.changes, ([path, status]) => ({
    path,
    status,
    ...emptyLineStats,
  }))
  const untracked = files.filter((file) => file.status === "untracked")
  const numstatArgs = [
    "diff",
    "--numstat",
    "-z",
    ...(ignoreWhitespace ? ["-w"] : []),
    parsed.isInitial ? "--cached" : "HEAD",
  ]
  const [numstatRes, remotesRes] = await Promise.all([
    files.length > untracked.length ? runGitCommand(rootPath, numstatArgs, gitOptions) : null,
    includeRemotes ? runGitCommand(rootPath, ["remote"], 2500) : null,
    mapConcurrent(untracked, UNTRACKED_LINE_CONCURRENCY, async (file) => {
      try {
        const { lines, binary } = await quickCountFileLines(resolveWorkspacePath(rootPath, file.path))
        file.added = lines
        file.binary = binary
      } catch {
        // Untracked entries can disappear or point outside the workspace.
      }
    }),
  ])
  const stats = parseGitNumstat(numstatRes?.ok ? numstatRes.stdout : "")
  let added = 0
  let removed = 0
  for (const file of files) {
    if (file.status !== "untracked") Object.assign(file, stats.get(file.path))
    added += file.added
    removed += file.removed
  }
  return { parsed, files, added, removed, hasRemote: Boolean(remotesRes?.ok && remotesRes.stdout.trim()) }
}

const inFlightSummaries = new Map<string, Promise<WorkspaceGitSummary>>()
const emptySummary = (): WorkspaceGitSummary => ({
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
})

export async function getWorkspaceGitSummary(rootPath: string): Promise<WorkspaceGitSummary> {
  if (!rootPath) return emptySummary()
  const norm = path.resolve(rootPath),
    key = process.platform === "win32" ? norm.toLowerCase() : norm
  const existing = inFlightSummaries.get(key)
  if (existing) return existing
  const promise = getWorkspaceChanges(rootPath, { includeRemotes: true })
    .then((res): WorkspaceGitSummary =>
      !res
        ? emptySummary()
        : {
            isGitRepo: true,
            branch: res.parsed.branch,
            upstream: res.parsed.upstream,
            hasRemote: res.hasRemote,
            dirty: res.files.length > 0,
            ahead: res.parsed.ahead,
            behind: res.parsed.behind,
            stagedCount: res.parsed.stagedCount,
            unstagedCount: res.parsed.unstagedCount,
            untrackedCount: res.parsed.untrackedCount,
            stashCount: res.parsed.stashCount,
            changedFiles: res.files.length,
            added: res.added,
            removed: res.removed,
          }
    )
    .finally(() => {
      inFlightSummaries.delete(key)
    })
  inFlightSummaries.set(key, promise)
  return promise
}

export async function getProjectGitInfo(rootPath: string): Promise<ProjectGitInfo> {
  const res = await getWorkspaceChanges(rootPath, { timeout: 4000 })
  return res
    ? { branch: res.parsed.branch, dirty: res.files.length > 0, added: res.added, removed: res.removed }
    : { branch: null, dirty: false, added: 0, removed: 0 }
}

export async function getWorkspaceGitStatusLite(rootPath: string): Promise<{
  isGitRepo: boolean
  branch: string | null
  upstream: string | null
  dirty: boolean
  stagedCount: number
}> {
  if (!rootPath) return { isGitRepo: false, branch: null, upstream: null, dirty: false, stagedCount: 0 }
  const res = await runGitCommand(rootPath, ["status", "--porcelain=v2", "-z", "--branch", "-unormal"], 5000)
  if (!res.ok) return { isGitRepo: false, branch: null, upstream: null, dirty: false, stagedCount: 0 }
  const parsed = parseGitStatusV2(res.stdout)
  return {
    isGitRepo: true,
    branch: parsed.branch,
    upstream: parsed.upstream,
    dirty: parsed.changes.size > 0,
    stagedCount: parsed.stagedCount,
  }
}

export async function listWorkspaceBranches(rootPath: string): Promise<WorkspaceBranchInfo> {
  const res = await runGitCommand(
    rootPath,
    [
      "for-each-ref",
      "--sort=-committerdate",
      "--format=%(HEAD)\t%(refname)\t%(refname:short)",
      "refs/heads",
      "refs/remotes",
    ],
    4000
  )
  let current: string | null = null
  const local: string[] = []
  const remote: string[] = []
  if (!res.ok) return { current, local, remote }
  for (const line of res.stdout.split(/\r?\n/)) {
    if (!line) continue
    const [head, fullRef, shortName] = line.split("\t")
    if (!shortName) continue
    if (fullRef.startsWith("refs/heads/")) {
      if (head === "*") current = shortName
      local.push(shortName)
    } else if (fullRef.startsWith("refs/remotes/") && !shortName.endsWith("/HEAD")) {
      remote.push(shortName)
    }
  }
  return { current, local, remote }
}
