import fs from "node:fs"
import fsp from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { NextRequest, NextResponse } from "next/server"
import { isExplicitRelativePath } from "@/lib/filesystem-browse"
import { expandHomePath, resolveHostDirectoryPath } from "@/server/tools/workspace-guard"

export const runtime = "nodejs"

const SYMLINK_TARGET_STAT_TIMEOUT_MS = 1_000
const MAX_PENDING_SYMLINK_TARGET_STATS = 2

function statSymlinkWithTimeout(
  candidate: { readonly name: string; readonly fullPath: string }
): Promise<{ readonly name: string; readonly fullPath: string } | null> {
  return new Promise((resolve) => {
    let settled = false
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true
        resolve(null)
      }
    }, SYMLINK_TARGET_STAT_TIMEOUT_MS)

    fsp
      .stat(candidate.fullPath)
      .then(
        (stats) => {
          if (!settled) {
            settled = true
            clearTimeout(timer)
            resolve(stats.isDirectory() ? candidate : null)
          }
        },
        () => {
          if (!settled) {
            settled = true
            clearTimeout(timer)
            resolve(null)
          }
        }
      )
  })
}

async function resolveSymlinkCandidates(
  candidates: Array<{ readonly name: string; readonly fullPath: string }>
): Promise<Array<{ readonly name: string; readonly fullPath: string }>> {
  const results: Array<{ readonly name: string; readonly fullPath: string }> = []
  for (let i = 0; i < candidates.length; i += MAX_PENDING_SYMLINK_TARGET_STATS) {
    const batch = candidates.slice(i, i + MAX_PENDING_SYMLINK_TARGET_STATS)
    const resolved = await Promise.all(batch.map((c) => statSymlinkWithTimeout(c)))
    for (const item of resolved) {
      if (item !== null) results.push(item)
    }
  }
  return results
}

export async function GET(req: NextRequest) {
  const { searchParams } = new URL(req.url)
  const partialPathParam = searchParams.get("partialPath")
  const legacyPathParam = searchParams.get("path")
  const cwdParam = searchParams.get("cwd")

  const rawPath =
    partialPathParam ?? legacyPathParam ?? process.env.INFLO_DEFAULT_WORKSPACE ?? os.homedir()

  const trimmedRaw = rawPath.trim()
  if (!trimmedRaw) {
    return NextResponse.json({ error: "Directory path is required" }, { status: 400 })
  }

  let resolvedInputPath: string
  if (isExplicitRelativePath(trimmedRaw)) {
    const baseCwd = cwdParam?.trim() || process.env.INFLO_DEFAULT_WORKSPACE || process.cwd()
    resolvedInputPath = path.resolve(expandHomePath(baseCwd), trimmedRaw)
  } else {
    resolvedInputPath = resolveHostDirectoryPath(trimmedRaw)
  }

  const endsWithSeparator =
    /[\\/]$/.test(trimmedRaw) ||
    trimmedRaw === "~" ||
    /^[a-zA-Z]:$/.test(trimmedRaw) ||
    (partialPathParam === null && legacyPathParam !== null)

  const parentPath = endsWithSeparator ? resolvedInputPath : path.dirname(resolvedInputPath)
  const prefix = endsWithSeparator ? "" : path.basename(resolvedInputPath)

  try {
    let dirents: fs.Dirent[]
    try {
      dirents = await fsp.readdir(parentPath, { withFileTypes: true })
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code
      if (code === "EACCES" || code === "EPERM") {
        dirents = []
      } else if (code === "ENOENT" || code === "ENOTDIR") {
        return NextResponse.json(
          { error: "Directory not found", pathMissing: true, parentPath },
          { status: 404 }
        )
      } else {
        throw err
      }
    }

    const showHidden = endsWithSeparator || prefix.startsWith(".")
    const lowerPrefix = prefix.toLowerCase()
    const entries: Array<{ readonly name: string; readonly fullPath: string }> = []
    const symlinkCandidates: Array<{ readonly name: string; readonly fullPath: string }> = []

    for (const dirent of dirents) {
      // Project workspace roots are trimmed on decode, so a trailing-space folder would add a different path.
      if (
        !dirent.name.toLowerCase().startsWith(lowerPrefix) ||
        (!showHidden && dirent.name.startsWith(".")) ||
        dirent.name.trimEnd() !== dirent.name
      ) {
        continue
      }
      const fullPath = path.join(parentPath, dirent.name)
      if (dirent.isDirectory()) {
        entries.push({ name: dirent.name, fullPath })
      } else if (dirent.isSymbolicLink()) {
        symlinkCandidates.push({ name: dirent.name, fullPath })
      }
    }

    if (symlinkCandidates.length > 0) {
      const resolvedSymlinks = await resolveSymlinkCandidates(symlinkCandidates)
      entries.push(...resolvedSymlinks)
    }

    entries.sort((left, right) =>
      left.name.localeCompare(right.name, undefined, { numeric: true })
    )

    const parent = path.dirname(parentPath)
    return NextResponse.json({
      parentPath,
      entries,
      platform: process.platform,
      // Backwards-compatible fields
      current: parentPath,
      parent: parent !== parentPath ? parent : null,
      directories: entries.map((e) => ({ name: e.name, path: e.fullPath })),
    })
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Failed to inspect directory" },
      { status: 500 }
    )
  }
}

export async function POST(req: NextRequest) {
  const body = await req.json().catch(() => ({}))
  const rawPath = typeof body.path === "string" ? body.path.trim() : ""
  const createIfMissing = body.createIfMissing === true
  if (!rawPath) {
    return NextResponse.json({ error: "Workspace path is required" }, { status: 400 })
  }
  const resolved = resolveHostDirectoryPath(rawPath)
  try {
    if (!fs.existsSync(resolved)) {
      if (createIfMissing) {
        fs.mkdirSync(resolved, { recursive: true })
      } else {
        return NextResponse.json(
          { error: `Directory does not exist: ${resolved}` },
          { status: 400 }
        )
      }
    }
    if (!fs.statSync(resolved).isDirectory()) {
      return NextResponse.json(
        { error: `Path is not a directory: ${resolved}` },
        { status: 400 }
      )
    }
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : `Failed to access directory: ${resolved}` },
      { status: 400 }
    )
  }
  return NextResponse.json({ path: resolved, valid: true })
}
