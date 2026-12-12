import type fs from "node:fs"
import fsp from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { NextRequest, NextResponse } from "next/server"
import { isExplicitRelativePath } from "@/shared/workspace/filesystem-browse"
import { jsonError } from "@/server/http/route-helpers"
import { mapConcurrent } from "@/server/infrastructure/async-lock"
import {
  ensureOrCreateHostDirectory,
  expandHomePath,
  resolveHostDirectoryPath,
} from "@/server/workspace/access/workspace-guard"

export const runtime = "nodejs"

type DirEntry = { readonly name: string; readonly fullPath: string }
const SYMLINK_TARGET_STAT_TIMEOUT_MS = 1_000
const MAX_PENDING_SYMLINK_TARGET_STATS = 2

function statSymlinkWithTimeout(candidate: DirEntry): Promise<DirEntry | null> {
  return new Promise((resolve) => {
    let settled = false
    const finish = (value: DirEntry | null) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(value)
    }
    const timer = setTimeout(() => finish(null), SYMLINK_TARGET_STAT_TIMEOUT_MS)
    fsp.stat(candidate.fullPath).then(
      (s) => finish(s.isDirectory() ? candidate : null),
      () => finish(null)
    )
  })
}

export async function GET(req: NextRequest) {
  const sp = req.nextUrl.searchParams
  const partialPathParam = sp.get("partialPath")
  const legacyPathParam = sp.get("path")
  const cwdParam = sp.get("cwd")
  const trimmedRaw = (
    partialPathParam ??
    legacyPathParam ??
    process.env.INFLO_DEFAULT_WORKSPACE ??
    os.homedir()
  ).trim()
  if (!trimmedRaw) return NextResponse.json({ error: "Directory path is required" }, { status: 400 })

  const resolvedInputPath = isExplicitRelativePath(trimmedRaw)
    ? path.resolve(
        expandHomePath(cwdParam?.trim() || process.env.INFLO_DEFAULT_WORKSPACE || process.cwd()),
        trimmedRaw
      )
    : resolveHostDirectoryPath(trimmedRaw)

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
      if (code === "EACCES" || code === "EPERM") dirents = []
      else if (code === "ENOENT" || code === "ENOTDIR") {
        return NextResponse.json(
          { error: "Directory not found", pathMissing: true, parentPath },
          { status: 404 }
        )
      } else throw err
    }

    const showHidden = endsWithSeparator || prefix.startsWith(".")
    const lowerPrefix = prefix.toLowerCase()
    const entries: DirEntry[] = []
    const symlinkCandidates: DirEntry[] = []

    for (const d of dirents) {
      if (
        !d.name.toLowerCase().startsWith(lowerPrefix) ||
        (!showHidden && d.name.startsWith(".")) ||
        d.name.trimEnd() !== d.name
      ) {
        continue
      }
      const fullPath = path.join(parentPath, d.name)
      if (d.isDirectory()) entries.push({ name: d.name, fullPath })
      else if (d.isSymbolicLink()) symlinkCandidates.push({ name: d.name, fullPath })
    }

    if (symlinkCandidates.length > 0) {
      const resolved = await mapConcurrent(
        symlinkCandidates,
        MAX_PENDING_SYMLINK_TARGET_STATS,
        statSymlinkWithTimeout
      )
      for (const item of resolved) if (item) entries.push(item)
    }

    entries.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }))
    const parent = path.dirname(parentPath)
    return NextResponse.json({
      parentPath,
      entries,
      platform: process.platform,
      current: parentPath,
      parent: parent !== parentPath ? parent : null,
      directories: entries.map((e) => ({ name: e.name, path: e.fullPath })),
    })
  } catch (err) {
    return jsonError(err, "Failed to inspect directory", 500)
  }
}

export async function POST(req: NextRequest) {
  const body = await req.json().catch(() => ({}))
  const rawPath = typeof body.path === "string" ? body.path.trim() : ""
  if (!rawPath) return NextResponse.json({ error: "Workspace path is required" }, { status: 400 })
  try {
    return NextResponse.json({
      path: await ensureOrCreateHostDirectory(rawPath, body.createIfMissing === true),
      valid: true,
    })
  } catch (err) {
    return jsonError(err, `Failed to access directory: ${rawPath}`, 400)
  }
}
