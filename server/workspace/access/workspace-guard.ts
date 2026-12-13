import fs from "node:fs"
import fsp from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { KeyedMutex } from "@/server/infrastructure/async-lock"

export const IGNORED_DIRS = new Set([
  "node_modules",
  ".git",
  ".next",
  "dist",
  "build",
  "out",
  ".venv",
  "venv",
  "__pycache__",
  ".cache",
  "coverage",
])
export const IGNORED_DIR_GLOBS: string[] = Array.from(IGNORED_DIRS, (d) => `**/${d}/**`)

const MAX_BFS_VISITED = 15_000

export interface ResolvedWorkspaceTarget {
  absPath: string
  relativePath: string
  isDirectory: boolean
  resolvedBySearch: boolean
  stat?: fs.Stats
}

export function resolveDefaultWorkspaceRoot(raw?: string | null): string {
  return raw?.trim() || process.env.INFLO_DEFAULT_WORKSPACE || process.cwd()
}

function isWithinRoot(root: string, target: string): boolean {
  const [r, t] = process.platform === "win32" ? [root.toLowerCase(), target.toLowerCase()] : [root, target]
  return t === r || t.startsWith(r.endsWith(path.sep) ? r : r + path.sep)
}

function nearestRealPath(targetPath: string): string | null {
  for (let cur = targetPath; ;) {
    try {
      return fs.realpathSync(cur)
    } catch {
      const parent = path.dirname(cur)
      if (parent === cur) return null
      cur = parent
    }
  }
}

export function resolveWorkspacePath(workspaceRoot: string, inputPath = "."): string {
  const normalizedRoot = path.resolve(workspaceRoot)
  const resolved = path.isAbsolute(inputPath)
    ? path.resolve(inputPath)
    : path.resolve(normalizedRoot, inputPath)
  const denied = () =>
    new Error(`Access denied: path "${inputPath}" resolves outside the active workspace "${normalizedRoot}".`)
  if (!isWithinRoot(normalizedRoot, resolved)) throw denied()
  try {
    const realRoot = fs.realpathSync(normalizedRoot)
    const realTarget = nearestRealPath(resolved)
    if (realTarget && !isWithinRoot(realRoot, realTarget)) throw denied()
  } catch (err) {
    if (err instanceof Error && err.message.startsWith("Access denied:")) throw err
  }
  return resolved
}

export function toRelativePath(workspaceRoot: string, absPath: string): string {
  return (path.relative(path.resolve(workspaceRoot), absPath) || ".").replace(/\\/g, "/")
}

export function expandHomePath(value: string, home: string = os.homedir()): string {
  if (value === "~") return home
  return value.startsWith("~/") || value.startsWith("~\\") ? path.join(home, value.slice(2)) : value
}

export function resolveHostDirectoryPath(rawPath: string): string {
  const trimmed = rawPath.trim()
  return path.resolve(expandHomePath(/^[a-zA-Z]:$/.test(trimmed) ? `${trimmed}\\` : trimmed))
}

export function ensureValidWorkspace(workspaceRoot: string): string {
  const abs = resolveHostDirectoryPath(workspaceRoot)
  try {
    if (!fs.statSync(abs).isDirectory()) throw new Error(`Workspace directory does not exist: ${abs}`)
  } catch (err) {
    if (err instanceof Error && err.message.startsWith("Workspace directory does not exist:")) throw err
    throw new Error(`Workspace directory does not exist: ${abs}`)
  }
  return abs
}

export async function ensureValidWorkspaceAsync(workspaceRoot: string): Promise<string> {
  const abs = resolveHostDirectoryPath(workspaceRoot)
  try {
    if (!(await fsp.stat(abs)).isDirectory()) throw new Error(`Workspace directory does not exist: ${abs}`)
  } catch (err) {
    if (err instanceof Error && err.message.startsWith("Workspace directory does not exist:")) throw err
    throw new Error(`Workspace directory does not exist: ${abs}`)
  }
  return abs
}

export function hasNullByte(buf: Uint8Array, maxScan = 8000): boolean {
  return buf.subarray(0, Math.min(buf.length, maxScan)).includes(0)
}

export async function readFilePrefix(absPath: string, maxBytes: number): Promise<Buffer> {
  const fh = await fsp.open(absPath, "r")
  try {
    const buf = Buffer.allocUnsafe(maxBytes)
    const { bytesRead } = await fh.read(buf, 0, maxBytes, 0)
    return buf.subarray(0, bytesRead)
  } finally {
    await fh.close()
  }
}

export async function filterPathsWithinWorkspace(
  workspaceRoot: string,
  relPaths: string[]
): Promise<string[]> {
  if (relPaths.length === 0) return []
  const normalizedRoot = path.resolve(workspaceRoot)
  let realRoot: string | null = null
  try {
    realRoot = await fsp.realpath(normalizedRoot)
  } catch {
    realRoot = null
  }
  const dirRealCache = new Map<string, string | null>()
  const kept: string[] = []
  for (const rel of relPaths) {
    const resolved = path.isAbsolute(rel) ? path.resolve(rel) : path.resolve(normalizedRoot, rel)
    if (!isWithinRoot(normalizedRoot, resolved)) continue
    if (!realRoot) {
      kept.push(rel)
      continue
    }
    const parentDir = path.dirname(resolved)
    let parentReal = dirRealCache.get(parentDir)
    if (parentReal === undefined) {
      parentReal = await fsp.realpath(parentDir).catch(() => null)
      dirRealCache.set(parentDir, parentReal)
    }
    if (parentReal && !isWithinRoot(realRoot, parentReal)) continue
    const targetReal = await fsp.realpath(resolved).catch(() => parentReal)
    if (targetReal && !isWithinRoot(realRoot, targetReal)) continue
    kept.push(rel)
  }
  return kept
}

export async function ensureOrCreateHostDirectory(rawPath: string, createIfMissing = false): Promise<string> {
  const trimmed = rawPath.trim()
  if (!trimmed) throw new Error("Directory path is required")
  const resolved = resolveHostDirectoryPath(trimmed)
  let stat: fs.Stats
  try {
    stat = await fsp.stat(resolved)
  } catch (err) {
    if ((err as NodeJS.ErrnoException | undefined)?.code !== "ENOENT") throw err
    if (!createIfMissing) throw new Error(`Directory does not exist: ${resolved}`)
    await fsp.mkdir(resolved, { recursive: true })
    stat = await fsp.stat(resolved)
  }
  if (!stat.isDirectory()) throw new Error(`Path is not a directory: ${resolved}`)
  return resolved
}

const normalizeCandidate = (raw: string) =>
  raw
    .trim()
    .replace(/^@+/, "")
    .replace(/^file:\/\/\/?/i, "")
    .replace(/\\/g, "/")
    .replace(/^\.\//, "")
    .replace(/\/+$/, "")

async function tryExisting(
  root: string,
  candidate: string
): Promise<Omit<ResolvedWorkspaceTarget, "resolvedBySearch"> | null> {
  if (!candidate) return null
  try {
    const abs = resolveWorkspacePath(root, candidate)
    const stat = await fsp.stat(abs)
    if (!stat.isFile() && !stat.isDirectory()) return null
    return { absPath: abs, relativePath: toRelativePath(root, abs), isDirectory: stat.isDirectory(), stat }
  } catch {
    return null
  }
}

function scoreCandidate(
  rel: string,
  relLower: string,
  isDir: boolean,
  needle: string,
  hintDirs: Set<string>
): number {
  let score = (isDir ? 0 : 50) + (rel === needle || rel.endsWith(`/${needle}`) ? 100 : 0)
  const slash = relLower.lastIndexOf("/")
  const dirPart = slash >= 0 ? relLower.slice(0, slash) : ""
  if (dirPart) {
    if (hintDirs.has(dirPart)) score += 500
    else {
      for (const hd of hintDirs) {
        if (dirPart.startsWith(`${hd}/`) || hd.startsWith(`${dirPart}/`)) {
          score += 200
          break
        }
      }
    }
  }
  let depth = 1
  for (let i = 0; i < rel.length; i++) if (rel.charCodeAt(i) === 47) depth++
  return score - depth * 10 - rel.length * 0.1
}

export async function resolveWorkspaceTargetAsync(
  workspaceRoot: string,
  rawInput: string,
  hints: string[] = []
): Promise<ResolvedWorkspaceTarget | null> {
  const root = await ensureOrCreateHostDirectory(workspaceRoot, false)
  const cleaned = normalizeCandidate(rawInput)
  if (!cleaned) return null

  const direct = await tryExisting(root, cleaned)
  if (direct) return { ...direct, resolvedBySearch: false }

  const needle = path.isAbsolute(cleaned) ? path.basename(cleaned) : cleaned.replace(/^\/+/, "")
  const needleLower = needle.toLowerCase()
  if (!needleLower || needleLower === ".") return null

  const hintDirs = new Set<string>()
  const matchingHints: string[] = []
  for (const rawHint of hints) {
    const norm = normalizeCandidate(rawHint)
    if (!norm) continue
    const lower = norm.toLowerCase()
    const slash = lower.lastIndexOf("/")
    const lastSeg = slash >= 0 ? lower.slice(slash + 1) : lower
    if (lastSeg.includes(".")) {
      if (slash > 0) hintDirs.add(lower.slice(0, slash))
    } else hintDirs.add(lower)
    if (lower === needleLower || lower.endsWith(`/${needleLower}`)) matchingHints.push(norm)
  }

  for (const hint of matchingHints) {
    const hit = await tryExisting(root, hint)
    if (hit) return { ...hit, resolvedBySearch: true }
  }

  let best: (Omit<ResolvedWorkspaceTarget, "resolvedBySearch"> & { score: number }) | null = null
  const queue: Array<{ absDir: string; relDir: string }> = [{ absDir: root, relDir: "" }]
  for (let head = 0, visited = 0; head < queue.length && visited < MAX_BFS_VISITED;) {
    const { absDir, relDir } = queue[head++]
    const entries = await fsp.readdir(absDir, { withFileTypes: true }).catch(() => null)
    if (!entries) continue
    for (const d of entries) {
      if (++visited >= MAX_BFS_VISITED) break
      const isDir = d.isDirectory()
      if ((!isDir && !d.isFile()) || (isDir && IGNORED_DIRS.has(d.name))) continue
      const abs = path.join(absDir, d.name)
      const rel = relDir ? `${relDir}/${d.name}` : d.name
      const relLower = rel.toLowerCase()
      if (relLower === needleLower || relLower.endsWith(`/${needleLower}`)) {
        const score = scoreCandidate(rel, relLower, isDir, needle, hintDirs)
        if (!best || score > best.score) best = { absPath: abs, relativePath: rel, isDirectory: isDir, score }
      }
      if (isDir) queue.push({ absDir: abs, relDir: rel })
    }
  }

  return best
    ? {
        absPath: best.absPath,
        relativePath: best.relativePath,
        isDirectory: best.isDirectory,
        resolvedBySearch: true,
      }
    : null
}

export type WorkspaceFileWriteResult =
  | { status: "saved"; relativePath: string; size: number; mtimeMs: number }
  | { status: "not_found" }
  | { status: "conflict"; currentMtimeMs: number; size: number }

const workspaceFileWriteMutex = new KeyedMutex()

export async function writeWorkspaceFileWithConflictCheck(opts: {
  rawRoot: string
  relPath: string
  content: string
  expectedMtimeMs?: number | null
  force?: boolean
}): Promise<WorkspaceFileWriteResult> {
  const root = await ensureValidWorkspaceAsync(opts.rawRoot)
  const targetAbs = resolveWorkspacePath(root, opts.relPath)
  let canonicalAbs: string
  try {
    canonicalAbs = await fsp.realpath(targetAbs)
  } catch {
    return { status: "not_found" }
  }
  const lockKey = process.platform === "win32" ? canonicalAbs.toLowerCase() : canonicalAbs

  return workspaceFileWriteMutex.run(lockKey, async () => {
    let currentStat: fs.Stats
    try {
      currentStat = await fsp.stat(canonicalAbs)
      if (!currentStat.isFile()) return { status: "not_found" }
    } catch {
      return { status: "not_found" }
    }

    if (
      !opts.force &&
      typeof opts.expectedMtimeMs === "number" &&
      Number.isFinite(opts.expectedMtimeMs) &&
      Math.abs(currentStat.mtimeMs - opts.expectedMtimeMs) > 0.001
    ) {
      return { status: "conflict", currentMtimeMs: currentStat.mtimeMs, size: currentStat.size }
    }

    const tmpPath = `${canonicalAbs}.inflo-tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
    try {
      await fsp.writeFile(tmpPath, opts.content, { encoding: "utf-8", mode: currentStat.mode })
      await fsp.rename(tmpPath, canonicalAbs)
    } catch {
      await fsp.unlink(tmpPath).catch(() => {})
      await fsp.writeFile(canonicalAbs, opts.content, "utf-8")
    }

    let stat = await fsp.stat(canonicalAbs)
    // Guarantee mtime strictly advances so same-millisecond concurrent saves are detected as conflicts
    if (stat.mtimeMs <= currentStat.mtimeMs) {
      const bumpedSec = (Math.floor(currentStat.mtimeMs) + 2) / 1000
      await fsp.utimes(canonicalAbs, bumpedSec, bumpedSec).catch(() => {})
      stat = await fsp.stat(canonicalAbs)
    }

    return {
      status: "saved",
      relativePath: toRelativePath(root, targetAbs),
      size: stat.size,
      mtimeMs: stat.mtimeMs,
    }
  })
}
