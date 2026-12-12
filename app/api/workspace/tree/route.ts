import type fs from "node:fs"
import fsp from "node:fs/promises"
import path from "node:path"
import { NextRequest, NextResponse } from "next/server"
import { scoreQueryMatch } from "@/shared/workspace/filesystem-browse"
import { jsonError } from "@/server/http/route-helpers"
import {
  ensureValidWorkspace,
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

const gitignoreCache = new Map<string, { names: Set<string>; expiresAt: number }>()
const indexCache = new Map<string, CachedWorkspaceIndex>()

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

const isIgnored = (name: string, isDir: boolean, gitignore: Set<string>) =>
  (isDir ? IGNORED_DIRS.has(name) : IGNORED_FILES.has(name)) || gitignore.has(name)
const fileExt = (name: string) => path.extname(name).toLowerCase().replace(/^\./, "")

async function listDirectory(
  root: string,
  dirAbs: string,
  includeIgnored: boolean,
  gitignore: Set<string>
): Promise<WorkspaceTreeEntry[]> {
  const raw = await fsp.readdir(dirAbs, { withFileTypes: true })
  const dirs: WorkspaceTreeEntry[] = []
  const fileTasks: Array<{ name: string; abs: string; rel: string; ignored: boolean }> = []

  for (const d of raw) {
    if (d.name === ".git") continue
    const isDir = d.isDirectory()
    if (!isDir && !d.isFile()) continue
    const ignored = isIgnored(d.name, isDir, gitignore)
    if (ignored && !includeIgnored) continue
    const abs = path.join(dirAbs, d.name)
    const rel = toRelativePath(root, abs)
    if (isDir)
      dirs.push({ name: d.name, relativePath: rel, type: "dir", ...(ignored ? { ignored: true } : {}) })
    else fileTasks.push({ name: d.name, abs, rel, ignored })
  }

  const files = await Promise.all(
    fileTasks.map(async ({ name, abs, rel, ignored }): Promise<WorkspaceTreeEntry> => {
      let size = 0
      try {
        size = (await fsp.stat(abs)).size
      } catch {}
      return {
        name,
        relativePath: rel,
        type: "file",
        size,
        ext: fileExt(name),
        ...(ignored ? { ignored: true } : {}),
      }
    })
  )
  return [...dirs, ...files].sort((a, b) =>
    a.type !== b.type ? (a.type === "dir" ? -1 : 1) : collator.compare(a.name, b.name)
  )
}

function scoreWorkspaceMatch(lowerName: string, lowerPath: string, lowerQuery: string): number | null {
  const nameScore = scoreQueryMatch({
    value: lowerName,
    query: lowerQuery,
    exactBase: 0,
    prefixBase: 1000,
    boundaryBase: 2000,
    includesBase: 3000,
    fuzzyBase: 4000,
    boundaryMarkers: [" ", "-", "_", "."],
  })
  const pathScore = scoreQueryMatch({
    value: lowerPath,
    query: lowerQuery,
    exactBase: 500,
    prefixBase: 1500,
    boundaryBase: 2500,
    includesBase: 3500,
    fuzzyBase: 4500,
    boundaryMarkers: ["/", " ", "-", "_", "."],
  })
  if (nameScore === null) return pathScore
  return pathScore === null ? nameScore : Math.min(nameScore, pathScore)
}

async function getWorkspaceIndex(root: string): Promise<CachedWorkspaceIndex> {
  const cached = indexCache.get(root)
  if (cached && Date.now() < cached.expiresAt) return cached

  const gitignore = await readSimpleGitignoreNames(root)
  const entries: IndexedEntry[] = []
  const queue = [root]
  let head = 0
  let visited = 0
  let truncated = false

  bfsLoop: while (head < queue.length) {
    if (visited >= MAX_VISITED) {
      truncated = true
      break
    }
    const dir = queue[head++]!
    let dirents: fs.Dirent[]
    try {
      dirents = await fsp.readdir(dir, { withFileTypes: true })
    } catch {
      continue
    }

    for (const d of dirents) {
      if (d.name === ".git") continue
      if (++visited >= MAX_VISITED) {
        truncated = true
        break bfsLoop
      }
      const isDir = d.isDirectory()
      if ((!isDir && !d.isFile()) || isIgnored(d.name, isDir, gitignore)) continue
      const abs = path.join(dir, d.name)
      const rel = toRelativePath(root, abs)
      entries.push({
        name: d.name,
        lowerName: d.name.toLowerCase(),
        relativePath: rel,
        lowerPath: rel.toLowerCase(),
        type: isDir ? "dir" : "file",
        ...(isDir ? {} : { ext: fileExt(d.name) }),
      })
      if (isDir) queue.push(abs)
    }
  }
  return cacheSet(indexCache, root, { entries, truncated, expiresAt: Date.now() + CACHE_TTL_MS })
}

async function searchWorkspaceFiles(root: string, query: string, maxResults = 200, filesOnly = false) {
  const q = query.trim().toLowerCase()
  const index = await getWorkspaceIndex(root)
  const scored: Array<{ item: IndexedEntry; score: number }> = []
  let truncated = index.truncated

  if (!q) {
    for (const item of index.entries) {
      if (item.type !== "file") continue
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
      const score = scoreWorkspaceMatch(item.lowerName, item.lowerPath, q)
      if (score !== null) scored.push({ item, score: item.type === "dir" ? score + 100 : score })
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
  const entries = await Promise.all(
    scored.slice(0, maxResults).map(async ({ item }): Promise<WorkspaceTreeEntry> => {
      if (item.type === "dir") return { name: item.name, relativePath: item.relativePath, type: "dir" }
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
      }
    })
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
    const root = ensureValidWorkspace(rawRoot)
    if (mode === "index" || query.trim()) {
      const { entries, truncated } = await searchWorkspaceFiles(root, query, limit, mode === "index")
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
