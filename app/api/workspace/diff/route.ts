import { execFile } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import { promisify } from "node:util"
import { NextRequest, NextResponse } from "next/server"
import { ensureValidWorkspace, resolveWorkspacePath } from "@/server/tools/workspace-guard"

const execFileAsync = promisify(execFile)

export const runtime = "nodejs"

export interface DiffFileSummary {
  path: string
  status: "modified" | "added" | "deleted" | "renamed" | "untracked"
  added: number
  removed: number
  binary?: boolean
}

const MAX_PATCH_BYTES = 512 * 1024 // 512KB cap per file unless ?full=1
const MAX_FULL_PATCH_BYTES = 4 * 1024 * 1024 // 4MB hard safety cap
const MAX_UNTRACKED_STAT_BYTES = 256 * 1024

async function runGit(
  cwd: string,
  args: string[],
  maxBuffer = 8 * 1024 * 1024
): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync("git", args, {
      cwd,
      timeout: 6000,
      windowsHide: true,
      maxBuffer,
    })
    return stdout
  } catch {
    return null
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

function quickCountLines(absPath: string): { lines: number; binary: boolean } {
  try {
    const stat = fs.statSync(absPath)
    if (!stat.isFile()) return { lines: 0, binary: false }
    if (stat.size === 0) return { lines: 0, binary: false }
    if (stat.size > MAX_UNTRACKED_STAT_BYTES) {
      // Fast approximate estimate without reading huge files into memory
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
    let lines = 1
    for (let i = 0; i < buf.length; i++) {
      if (buf[i] === 10) lines++
    }
    return { lines, binary: false }
  } catch {
    return { lines: 0, binary: false }
  }
}

function synthesizeUntrackedPatch(
  root: string,
  relPath: string,
  maxBytes: number
): { patch: string; truncated: boolean; binary: boolean } {
  let abs: string
  try {
    abs = resolveWorkspacePath(root, relPath)
  } catch {
    return { patch: "", truncated: false, binary: false }
  }

  try {
    const stat = fs.statSync(abs)
    if (!stat.isFile()) return { patch: "", truncated: false, binary: false }
    const truncated = stat.size > maxBytes
    const readSize = Math.min(stat.size, maxBytes)
    const fd = fs.openSync(abs, "r")
    const buf = Buffer.alloc(readSize)
    try {
      fs.readSync(fd, buf, 0, readSize, 0)
    } finally {
      fs.closeSync(fd)
    }

    if (buf.subarray(0, Math.min(buf.length, 4096)).includes(0)) {
      return {
        patch: "",
        truncated: false,
        binary: true,
      }
    }

    const lines = buf.toString("utf-8").split(/\r?\n/)
    const body = lines.map((l) => `+${l}`).join("\n")
    return {
      patch: `diff --git a/${relPath} b/${relPath}\nnew file\n--- /dev/null\n+++ b/${relPath}\n@@ -0,0 +1,${lines.length} @@\n${body}`,
      truncated,
      binary: false,
    }
  } catch {
    return { patch: "", truncated: false, binary: false }
  }
}

/**
 * Single-file lazy diff endpoint:
 *   GET /api/workspace/diff?root=...&file=<relPath>&status=<status>&full=0|1
 */
async function handleSingleFilePatch(
  root: string,
  filePath: string,
  status: string,
  full: boolean,
  ignoreWhitespace: boolean
) {
  const byteCap = full ? MAX_FULL_PATCH_BYTES : MAX_PATCH_BYTES

  if (status === "untracked") {
    const res = synthesizeUntrackedPatch(root, filePath, byteCap)
    return NextResponse.json({
      path: filePath,
      patch: res.patch,
      truncated: res.truncated,
      binary: res.binary,
    })
  }

  const diffArgs = ["diff", "HEAD", "--no-color", "--unified=3"]
  if (ignoreWhitespace) diffArgs.push("-w")
  diffArgs.push("--", filePath)

  const rawPatch = await runGit(
    root,
    diffArgs,
    MAX_FULL_PATCH_BYTES + 1024 * 1024
  )

  if (rawPatch === null) {
    // Fallback if repo has no HEAD commit yet
    const cachedArgs = ["diff", "--cached", "--no-color", "--unified=3"]
    if (ignoreWhitespace) cachedArgs.push("-w")
    cachedArgs.push("--", filePath)
    const cached = await runGit(
      root,
      cachedArgs,
      MAX_FULL_PATCH_BYTES + 1024 * 1024
    )
    const text = cached || ""
    const truncated = text.length > byteCap
    return NextResponse.json({
      path: filePath,
      patch: truncated ? text.slice(0, byteCap) : text,
      truncated,
      binary: /^Binary files /m.test(text),
    })
  }

  const binary = /^Binary files /m.test(rawPatch)
  const truncated = rawPatch.length > byteCap
  const patch = truncated ? rawPatch.slice(0, byteCap) : rawPatch

  return NextResponse.json({
    path: filePath,
    patch,
    truncated,
    binary,
  })
}

export async function GET(req: NextRequest) {
  const rawRoot = req.nextUrl.searchParams.get("root") || process.env.INFLO_DEFAULT_WORKSPACE || process.cwd()
  const singleFile = req.nextUrl.searchParams.get("file")
  const singleStatus = req.nextUrl.searchParams.get("status") || "modified"
  const full = req.nextUrl.searchParams.get("full") === "1"
  const ignoreWhitespace = req.nextUrl.searchParams.get("ignoreWhitespace") === "1"

  try {
    const root = ensureValidWorkspace(rawRoot)

    // Fast path: fetch patch for a single requested file on demand
    if (singleFile) {
      return await handleSingleFilePatch(root, singleFile, singleStatus, full, ignoreWhitespace)
    }

    const branchOut = await runGit(root, ["rev-parse", "--abbrev-ref", "HEAD"])
    if (branchOut === null) {
      return NextResponse.json({
        isGitRepo: false,
        branch: null,
        files: [],
        totalAdded: 0,
        totalRemoved: 0,
      })
    }

    const branch = branchOut.trim()

    // Metadata ONLY: git status + git diff --numstat (milliseconds even on 50k+ line diffs)
    const [statusOut, numstatOut] = await Promise.all([
      runGit(root, ["status", "--porcelain=v1", "-uall"]),
      runGit(root, ["diff", "--numstat", "HEAD"]),
    ])

    const statsByPath = new Map<string, { added: number; removed: number; binary: boolean }>()
    if (numstatOut) {
      for (const line of numstatOut.split(/\r?\n/)) {
        if (!line) continue
        const parts = line.split("\t")
        if (parts.length < 3) continue
        const [a, r] = parts
        const filePath = unquoteGitPath(parts.slice(2).join("\t"))
        if (a === "-" && r === "-") {
          statsByPath.set(filePath, { added: 0, removed: 0, binary: true })
        } else {
          statsByPath.set(filePath, {
            added: Number.parseInt(a, 10) || 0,
            removed: Number.parseInt(r, 10) || 0,
            binary: false,
          })
        }
      }
    }

    const files: DiffFileSummary[] = []
    const seen = new Set<string>()

    if (statusOut) {
      for (const rawLine of statusOut.split(/\r?\n/)) {
        if (!rawLine || rawLine.length < 4) continue
        const xy = rawLine.slice(0, 2)
        const filePath = unquoteGitPath(rawLine.slice(3))
        if (!filePath || seen.has(filePath)) continue
        seen.add(filePath)

        let status: DiffFileSummary["status"] = "modified"
        if (xy === "??") status = "untracked"
        else if (xy.includes("A")) status = "added"
        else if (xy.includes("D")) status = "deleted"
        else if (xy.includes("R")) status = "renamed"

        if (status === "untracked") {
          let added = 0
          let binary = false
          try {
            const abs = resolveWorkspacePath(root, filePath)
            const counted = quickCountLines(abs)
            added = counted.lines
            binary = counted.binary
          } catch {
            // ignore
          }
          files.push({ path: filePath, status, added, removed: 0, binary })
        } else {
          const st = statsByPath.get(filePath)
          files.push({
            path: filePath,
            status,
            added: st?.added ?? 0,
            removed: st?.removed ?? 0,
            binary: st?.binary ?? false,
          })
        }
      }
    }

    let totalAdded = 0
    let totalRemoved = 0
    for (const f of files) {
      totalAdded += f.added
      totalRemoved += f.removed
    }

    return NextResponse.json({
      isGitRepo: true,
      branch,
      files,
      totalAdded,
      totalRemoved,
    })
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Failed to compute git diff" },
      { status: 400 }
    )
  }
}
