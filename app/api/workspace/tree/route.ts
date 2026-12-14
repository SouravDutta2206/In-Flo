import type fs from "node:fs"
import fsp from "node:fs/promises"
import path from "node:path"
import { NextRequest, NextResponse } from "next/server"
import { scoreWorkspaceEntryMatch } from "@/shared/workspace/workspace-file-search"
import { mapConcurrent } from "@/server/infrastructure/async-lock"
import { jsonError } from "@/server/http/route-helpers"
import {
  ensureValidWorkspaceAsync,
  IGNORED_DIRS,
  resolveDefaultWorkspaceRoot,
  resolveWorkspacePath,
  toRelativePath,
} from "@/server/workspace/access/workspace-guard"

export const runtime = "nodejs"

export interface WorkspaceTreeEntry {
  name: string
  relativePath: string
  type: "dir" | "file"
  size?: number
  ext?: string
  ignored?: boolean
}
interface IndexedEntry {
  name: string
  lowerName: string
  relativePath: string
  lowerPath: string
  type: "dir" | "file"
  ext?: string
  ignored?: boolean
}
interface CachedWorkspaceIndex {
  entries: IndexedEntry[]
  truncated: boolean
  expiresAt: number
}

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" })
const IGNORED_FILES = new Set([".DS_Store", "Thumbs.db", "desktop.ini", "tsconfig.tsbuildinfo"])
const CACHE_TTL_MS = 5_000
const MAX_CACHED_ROOTS = 16
const MAX_VISITED = 12_000
const MAX_IGNORED_VISITED = 2_000
const IGNORED_SCORE_PENALTY = 10_000

const gitignoreCache = new Map<string, { names: Set<string>; expiresAt: number }>()
const indexCache = new Map<string, CachedWorkspaceIndex>()
const indexInFlight = new Map<string, Promise<CachedWorkspaceIndex>>()
const BFS_BATCH_CONCURRENCY = 12
const STAT_CONCURRENCY = 16

function cacheSet<V>(cache: Map<string, V>, key: string, value: V): V {
  cache.set(key, value)
  while (cache.size > MAX_CACHED_ROOTS) {
    const oldest = cache.keys().next().value
    if (oldest === undefined) break
    cache.delete(oldest)
  }
  return value
}

async function readSimpleGitignoreNames(root: string): Promise<Set<string>> {
  const now = Date.now()
  const cached = gitignoreCache.get(root)
  if (cached && now < cached.expiresAt) return cached.names

  const names = new Set<string>()
  try {
    for (const line of (await fsp.readFile(path.join(root, ".gitignore"), "utf-8")).split(/\r?\n/)) {
      const t = line.trim()
      if (!t || t.startsWith("#") || t.startsWith("!")) continue
      const cleaned = t.replace(/^\/+/, "").replace(/\/+$/, "")
      if (cleaned && !cleaned.includes("*") && !cleaned.includes("/")) names.add(cleaned)
    }
  } catch {}
  return cacheSet(gitignoreCache, root, { names, expiresAt: now + CACHE_TTL_MS }).names
}

const isHardIgnored = (name: string, isDir: boolean) =>
  isDir ? IGNORED_DIRS.has(name) : IGNORED_FILES.has(name)
const isIgnored = (name: string, isDir: boolean, gitignore: Set<string>) =>
  isHardIgnored(name, isDir) || gitignore.has(name)
const fileExt = (name: string) => path.extname(name).toLowerCase().replace(/^\./, "")

async function listDirectory(
  root: string,
  dirAbs: string,
  includeIgnored: boolean,
  gitignore: Set<string>
): Promise<WorkspaceTreeEntry[]> {
  const raw = await fsp.readdir(dirAbs, { withFileTypes: true })
  const dirRel = toRelativePath(root, dirAbs)
  const relPrefix = dirRel === "." ? "" : `${dirRel}/`
  const dirs: WorkspaceTreeEntry[] = []
  const fileTasks: Array<{ name: string; abs: string; rel: string; ignored: boolean }> = []

  for (const d of raw) {
    if (d.name === ".git") continue
    const isDir = d.isDirectory()
    if (!isDir && !d.isFile()) continue
    const ignored = isIgnored(d.name, isDir, gitignore)
    if (ignored && !includeIgnored) continue
    const abs = path.join(dirAbs, d.name)
    const rel = relPrefix + d.name
    if (isDir)
      dirs.push({ name: d.name, relativePath: rel, type: "dir", ...(ignored ? { ignored: true } : {}) })
    else fileTasks.push({ name: d.name, abs, rel, ignored })
  }

  const files = await mapConcurrent(fileTasks, STAT_CONCURRENCY, async ({ name, abs, rel, ignored }) => {
    let size = 0
    try {
      size = (await fsp.stat(abs)).size
    } catch {}
    return {
      name,
      relativePath: rel,
      type: "file" as const,
      size,
      ext: fileExt(name),
      ...(ignored ? { ignored: true } : {}),
    }
  })
  return [...dirs, ...files].sort((a, b) =>
    a.type !== b.type ? (a.type === "dir" ? -1 : 1) : collator.compare(a.name, b.name)
  )
}

async function buildWorkspaceIndex(root: string): Promise<CachedWorkspaceIndex> {
  const gitignore = await readSimpleGitignoreNames(root)
  const entries: IndexedEntry[] = []
  const queue: Array<{ abs: string; rel: string }> = [{ abs: root, rel: "" }]
  const ignoredQueue: Array<{ abs: string; rel: string }> = []
  let head = 0
  let visited = 0
  let truncated = false

  const pushEntry = (d: fs.Dirent, rel: string, ignored: boolean) => {
    const isDir = d.isDirectory()
    entries.push({
      name: d.name,
      lowerName: d.name.toLowerCase(),
      relativePath: rel,
      lowerPath: rel.toLowerCase(),
      type: isDir ? "dir" : "file",
      ...(isDir ? {} : { ext: fileExt(d.name) }),
      ...(ignored ? { ignored: true } : {}),
    })
  }

  // Pass 1: index all non-ignored workspace entries first so tracked files are never crowded out
  bfsLoop: while (head < queue.length) {
    if (visited >= MAX_VISITED) {
      truncated = true
      break
    }
    const batchEnd = Math.min(queue.length, head + BFS_BATCH_CONCURRENCY)
    const batch = queue.slice(head, batchEnd)
    head = batchEnd

    const batchResults = await Promise.all(
      batch.map(async (item) => {
        try {
          return { item, dirents: await fsp.readdir(item.abs, { withFileTypes: true }) }
        } catch {
          return { item, dirents: null as fs.Dirent[] | null }
        }
      })
    )

    for (const { item, dirents } of batchResults) {
      if (!dirents) continue
      const prefix = item.rel ? `${item.rel}/` : ""
      for (const d of dirents) {
        if (d.name === ".git") continue
        if (++visited >= MAX_VISITED) {
          truncated = true
          break bfsLoop
        }
        const isDir = d.isDirectory()
        if ((!isDir && !d.isFile()) || isHardIgnored(d.name, isDir)) continue
        const abs = path.join(item.abs, d.name)
        const rel = prefix + d.name
        if (gitignore.has(d.name)) {
          pushEntry(d, rel, true)
          if (isDir) ignoredQueue.push({ abs, rel })
          continue
        }
        pushEntry(d, rel, false)
        if (isDir) queue.push({ abs, rel })
      }
    }
  }

  // Pass 2: bounded walk of gitignored folders (excluding heavy IGNORED_DIRS) so visible files like docs/ remain searchable
  let ignoredHead = 0
  let ignoredVisited = 0
  ignoredLoop: while (ignoredHead < ignoredQueue.length) {
    if (ignoredVisited >= MAX_IGNORED_VISITED) break
    const batchEnd = Math.min(ignoredQueue.length, ignoredHead + BFS_BATCH_CONCURRENCY)
    const batch = ignoredQueue.slice(ignoredHead, batchEnd)
    ignoredHead = batchEnd

    const batchResults = await Promise.all(
      batch.map(async (item) => {
        try {
          return { item, dirents: await fsp.readdir(item.abs, { withFileTypes: true }) }
        } catch {
          return { item, dirents: null as fs.Dirent[] | null }
        }
      })
    )

    for (const { item, dirents } of batchResults) {
      if (!dirents) continue
      const prefix = item.rel ? `${item.rel}/` : ""
      for (const d of dirents) {
        if (d.name === ".git") continue
        if (++ignoredVisited >= MAX_IGNORED_VISITED) break ignoredLoop
        const isDir = d.isDirectory()
        if ((!isDir && !d.isFile()) || isHardIgnored(d.name, isDir)) continue
        const abs = path.join(item.abs, d.name)
        const rel = prefix + d.name
        pushEntry(d, rel, true)
        if (isDir) ignoredQueue.push({ abs, rel })
      }
    }
  }

  return cacheSet(indexCache, root, { entries, truncated, expiresAt: Date.now() + CACHE_TTL_MS })
}

async function getWorkspaceIndex(root: string): Promise<CachedWorkspaceIndex> {
  const cached = indexCache.get(root)
  if (cached && Date.now() < cached.expiresAt) return cached
  const inflight = indexInFlight.get(root)
  if (inflight) return inflight
  const promise = buildWorkspaceIndex(root).finally(() => {
    indexInFlight.delete(root)
  })
  indexInFlight.set(root, promise)
  return promise
}

async function searchWorkspaceFiles(
  root: string,
  query: string,
  maxResults = 200,
  filesOnly = false,
  includeIgnored = true
) {
  const q = query.trim()
  const index = await getWorkspaceIndex(root)
  const scored: Array<{ item: IndexedEntry; score: number }> = []
  let truncated = index.truncated

  if (!q) {
    for (const item of index.entries) {
      if (item.type !== "file" || item.ignored) continue
      scored.push({ item, score: 0 })
      if (scored.length >= maxResults * 2) {
        truncated = true
        break
      }
    }
    scored.sort((a, b) => collator.compare(a.item.relativePath, b.item.relativePath))
  } else {
    for (const item of index.entries) {
      if (filesOnly && item.type !== "file") continue
      if (!includeIgnored && item.ignored) continue
      const baseScore = scoreWorkspaceEntryMatch(item, q)
      if (baseScore !== null) {
        const dirPenalty = item.type === "dir" ? 100 : 0
        const ignoredPenalty = item.ignored ? IGNORED_SCORE_PENALTY : 0
        scored.push({ item, score: baseScore + dirPenalty + ignoredPenalty })
      }
    }
    scored.sort(
      (a, b) =>
        a.score - b.score ||
        (a.item.type !== b.item.type
          ? a.item.type === "file"
            ? -1
            : 1
          : collator.compare(a.item.relativePath, b.item.relativePath))
    )
  }

  if (scored.length > maxResults) truncated = true
  const entries = await mapConcurrent(
    scored.slice(0, maxResults),
    STAT_CONCURRENCY,
    async ({ item }): Promise<WorkspaceTreeEntry> => {
      if (item.type === "dir") {
        return {
          name: item.name,
          relativePath: item.relativePath,
          type: "dir",
          ...(item.ignored ? { ignored: true } : {}),
        }
      }
      let size: number | undefined
      try {
        size = (await fsp.stat(path.join(root, item.relativePath))).size
      } catch {}
      return {
        name: item.name,
        relativePath: item.relativePath,
        type: "file",
        ext: item.ext,
        ...(size !== undefined ? { size } : {}),
        ...(item.ignored ? { ignored: true } : {}),
      }
    }
  )
  return { entries, truncated }
}

export async function GET(req: NextRequest) {
  const sp = req.nextUrl.searchParams
  const rawRoot = resolveDefaultWorkspaceRoot(sp.get("root"))
  const relPath = sp.get("path") || "."
  const query = sp.get("q") || ""
  const mode = sp.get("mode") || "list"
  const includeIgnored = sp.get("includeIgnored") !== "0"
  const limitParam = Number.parseInt(sp.get("limit") || "", 10)
  const limit = Number.isFinite(limitParam) && limitParam > 0 ? Math.min(limitParam, 500) : 200

  try {
    const root = await ensureValidWorkspaceAsync(rawRoot)
    if (mode === "index" || query.trim()) {
      const { entries, truncated } = await searchWorkspaceFiles(
        root,
        query,
        limit,
        mode === "index",
        includeIgnored
      )
      return NextResponse.json({ root, relativePath: ".", query, entries, truncated })
    }
    const targetAbs = resolveWorkspacePath(root, relPath)
    try {
      if (!(await fsp.stat(targetAbs)).isDirectory())
        return NextResponse.json({ error: "Directory not found" }, { status: 404 })
    } catch {
      return NextResponse.json({ error: "Directory not found" }, { status: 404 })
    }

    const entries = await listDirectory(root, targetAbs, includeIgnored, await readSimpleGitignoreNames(root))
    return NextResponse.json({
      root,
      relativePath: toRelativePath(root, targetAbs),
      entries,
      truncated: false,
    })
  } catch (err) {
    return jsonError(err, "Failed to read workspace tree", 400)
  }
}
