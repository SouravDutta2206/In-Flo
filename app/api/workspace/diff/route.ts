import fsp from "node:fs/promises"
import { NextRequest, NextResponse } from "next/server"
import { getWorkspaceChanges, runGitCommand } from "@/server/workspace/git/git-client"
import { jsonError } from "@/server/http/route-helpers"
import {
  ensureValidWorkspace,
  resolveDefaultWorkspaceRoot,
  resolveWorkspacePath,
} from "@/server/workspace/access/workspace-guard"

export const runtime = "nodejs"

const MAX_PATCH_BYTES = 512 * 1024
const MAX_FULL_PATCH_BYTES = 4 * 1024 * 1024
const GIT_DIFF_TIMEOUT_MS = 6_000
const GIT_PATCH_MAX_BUFFER = MAX_FULL_PATCH_BYTES + 1024 * 1024

async function runGitStdout(
  cwd: string,
  args: string[],
  maxBuffer = 8 * 1024 * 1024
): Promise<string | null> {
  const res = await runGitCommand(cwd, args, { timeout: GIT_DIFF_TIMEOUT_MS, maxBuffer })
  return res.ok ? res.stdout : null
}

async function synthesizeUntrackedPatch(root: string, relPath: string, maxBytes: number) {
  try {
    const abs = resolveWorkspacePath(root, relPath)
    const stat = await fsp.stat(abs)
    if (!stat.isFile()) return { patch: "", truncated: false, binary: false }

    const readSize = Math.min(stat.size, maxBytes)
    const fh = await fsp.open(abs, "r")
    const buf = Buffer.allocUnsafe(readSize)
    let bytesRead = 0
    try {
      bytesRead = (await fh.read(buf, 0, readSize, 0)).bytesRead
    } finally {
      await fh.close()
    }

    const slice = buf.subarray(0, bytesRead)
    if (slice.subarray(0, Math.min(slice.length, 4096)).includes(0)) {
      return { patch: "", truncated: false, binary: true }
    }

    const text = slice.toString("utf-8")
    const lines = text.length === 0 ? [] : text.split(/\r?\n/)
    if (lines.length > 0 && text.endsWith("\n")) lines.pop()
    const body = lines.map((l) => `+${l}`).join("\n")
    return {
      patch: `diff --git a/${relPath} b/${relPath}\nnew file\n--- /dev/null\n+++ b/${relPath}\n@@ -0,0 +1,${lines.length} @@\n${body}`,
      truncated: stat.size > maxBytes,
      binary: false,
    }
  } catch {
    return { patch: "", truncated: false, binary: false }
  }
}

async function handleSingleFilePatch(
  root: string,
  filePath: string,
  status: string,
  full: boolean,
  ignoreWs: boolean
) {
  const byteCap = full ? MAX_FULL_PATCH_BYTES : MAX_PATCH_BYTES
  if (status === "untracked") {
    return NextResponse.json({ path: filePath, ...(await synthesizeUntrackedPatch(root, filePath, byteCap)) })
  }

  const diffArgs = (ref: "HEAD" | "--cached") => [
    "diff",
    ref,
    "--no-color",
    "--unified=3",
    ...(ignoreWs ? ["-w"] : []),
    "--",
    filePath,
  ]
  const rawPatch =
    (await runGitStdout(root, diffArgs("HEAD"), GIT_PATCH_MAX_BUFFER)) ??
    (await runGitStdout(root, diffArgs("--cached"), GIT_PATCH_MAX_BUFFER)) ??
    ""

  const truncated = rawPatch.length > byteCap
  return NextResponse.json({
    path: filePath,
    patch: truncated ? rawPatch.slice(0, byteCap) : rawPatch,
    truncated,
    binary: /^Binary files /m.test(rawPatch),
  })
}

export async function GET(req: NextRequest) {
  const sp = req.nextUrl.searchParams
  const rawRoot = resolveDefaultWorkspaceRoot(sp.get("root"))
  const singleFile = sp.get("file")
  const singleStatus = sp.get("status") || "modified"
  const full = sp.get("full") === "1"
  const ignoreWhitespace = sp.get("ignoreWhitespace") !== "0"

  try {
    const root = ensureValidWorkspace(rawRoot)
    if (singleFile) return await handleSingleFilePatch(root, singleFile, singleStatus, full, ignoreWhitespace)

    const changes = await getWorkspaceChanges(root, { ignoreWhitespace, timeout: GIT_DIFF_TIMEOUT_MS })
    if (!changes) {
      return NextResponse.json({ isGitRepo: false, branch: null, files: [], totalAdded: 0, totalRemoved: 0 })
    }

    return NextResponse.json({
      isGitRepo: true,
      branch: changes.parsed.branch,
      files: changes.files,
      totalAdded: changes.added,
      totalRemoved: changes.removed,
    })
  } catch (err) {
    return jsonError(err, "Failed to compute git diff", 400)
  }
}
