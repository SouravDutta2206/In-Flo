import fs from "node:fs"
import os from "node:os"
import path from "node:path"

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

/**
 * Resolve a relative or absolute path strictly inside the active workspace root.
 * Prevents path traversal (e.g., `../../etc/passwd` or switching drives on Windows).
 */
export function resolveWorkspacePath(workspaceRoot: string, inputPath = "."): string {
  const normalizedRoot = path.resolve(workspaceRoot)
  const resolved = path.isAbsolute(inputPath)
    ? path.resolve(inputPath)
    : path.resolve(normalizedRoot, inputPath)

  const cmpRoot = process.platform === "win32" ? normalizedRoot.toLowerCase() : normalizedRoot
  const cmpTarget = process.platform === "win32" ? resolved.toLowerCase() : resolved

  if (cmpTarget !== cmpRoot && !cmpTarget.startsWith(cmpRoot + path.sep)) {
    throw new Error(
      `Access denied: path "${inputPath}" resolves outside the active workspace "${normalizedRoot}".`
    )
  }

  return resolved
}

export function toRelativePath(workspaceRoot: string, absPath: string): string {
  const rel = path.relative(path.resolve(workspaceRoot), absPath)
  return (rel || ".").replace(/\\/g, "/")
}

export function expandHomePath(value: string, home: string = os.homedir()): string {
  if (!value) return value
  if (value === "~") return home
  if (value.startsWith("~/") || value.startsWith("~\\")) {
    return path.join(home, value.slice(2))
  }
  return value
}

/** Normalize a user-supplied host directory path (expands `~` and bare Windows drives like `D:`). */
export function resolveHostDirectoryPath(rawPath: string): string {
  const trimmed = rawPath.trim()
  const normalizedDrive = /^[a-zA-Z]:$/.test(trimmed) ? `${trimmed}\\` : trimmed
  return path.resolve(expandHomePath(normalizedDrive))
}

export function ensureValidWorkspace(workspaceRoot: string): string {
  const abs = resolveHostDirectoryPath(workspaceRoot)
  if (!fs.existsSync(abs) || !fs.statSync(abs).isDirectory()) {
    throw new Error(`Workspace directory does not exist: ${abs}`)
  }
  return abs
}

export interface ResolvedWorkspaceTarget {
  absPath: string
  relativePath: string
  isDirectory: boolean
  resolvedBySearch: boolean
}

function normalizeCandidatePath(raw: string): string {
  return raw
    .trim()
    .replace(/^@+/, "")
    .replace(/^file:\/\/\/?/i, "")
    .replace(/\\/g, "/")
    .replace(/^\.\//, "")
    .replace(/\/+$/, "")
}

function tryExistingWorkspacePath(
  root: string,
  candidate: string
): Omit<ResolvedWorkspaceTarget, "resolvedBySearch"> | null {
  if (!candidate) return null
  try {
    const abs = resolveWorkspacePath(root, candidate)
    if (!fs.existsSync(abs)) return null
    const stat = fs.statSync(abs)
    if (!stat.isFile() && !stat.isDirectory()) return null
    return {
      absPath: abs,
      relativePath: toRelativePath(root, abs),
      isDirectory: stat.isDirectory(),
    }
  } catch {
    return null
  }
}

/**
 * Resolve a file or folder reference inside the active workspace.
 * 1) Direct exact path match (fast O(1))
 * 2) Contextual hint match from the conversation/message (fast O(1) per hint)
 * 3) Workspace-wide filename / suffix match (BFS skipping IGNORED_DIRS), ranked by
 *    hinted directories, exact casing, file preference, and path depth.
 */
export function resolveWorkspaceTarget(
  workspaceRoot: string,
  inputPath: string,
  hints: string[] = []
): ResolvedWorkspaceTarget | null {
  const root = ensureValidWorkspace(workspaceRoot)
  const cleaned = normalizeCandidatePath(inputPath)
  if (!cleaned) return null

  // 1. Exact path match
  const direct = tryExistingWorkspacePath(root, cleaned)
  if (direct) {
    return { ...direct, resolvedBySearch: false }
  }

  // If the caller explicitly passed an absolute path outside or missing, don't fuzzy-match it
  // unless we extract its basename? Actually if it was an absolute path inside the workspace
  // that doesn't exist, check hints/basename only for relative/bare names.
  const searchNeedle = path.isAbsolute(cleaned) ? path.basename(cleaned) : cleaned.replace(/^\/+/, "")
  const needleLower = searchNeedle.toLowerCase()
  if (!needleLower || needleLower === ".") return null

  // 2. Direct contextual hint match (e.g. message mentioned "server/tools/git.ts" and user clicked "git.ts")
  const hintDirs = new Set<string>()
  for (const rawHint of hints) {
    const normHint = normalizeCandidatePath(rawHint)
    if (!normHint) continue
    const normHintLower = normHint.toLowerCase()

    // Collect directories from hints to boost nearby matches if we fall back to BFS:
    // - If hint looks like a file (basename has a dot), boost its parent directory.
    // - If hint looks like a directory (no dot in last segment), boost that directory itself.
    const slashIdx = normHintLower.lastIndexOf("/")
    const lastSeg = slashIdx >= 0 ? normHintLower.slice(slashIdx + 1) : normHintLower
    if (lastSeg.includes(".")) {
      if (slashIdx > 0) {
        hintDirs.add(normHintLower.slice(0, slashIdx))
      }
    } else {
      hintDirs.add(normHintLower)
    }

    if (normHintLower === needleLower || normHintLower.endsWith(`/${needleLower}`)) {
      const hit = tryExistingWorkspacePath(root, normHint)
      if (hit) {
        return { ...hit, resolvedBySearch: true }
      }
    }
  }

  // 3. Workspace-wide BFS search for exact filename / relative path suffix match
  const matches: Array<{
    absPath: string
    relativePath: string
    isDirectory: boolean
    score: number
  }> = []

  const queue: string[] = [root]
  const MAX_VISITED = 15_000
  let visited = 0

  while (queue.length > 0 && visited < MAX_VISITED) {
    const dir = queue.shift()!
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      continue
    }

    for (const dirent of entries) {
      visited++
      if (visited >= MAX_VISITED) break

      const isDir = dirent.isDirectory()
      const isFile = dirent.isFile()
      if (!isDir && !isFile) continue
      if (isDir && IGNORED_DIRS.has(dirent.name)) continue

      const abs = path.join(dir, dirent.name)
      const rel = toRelativePath(root, abs)
      const relLower = rel.toLowerCase()

      if (relLower === needleLower || relLower.endsWith(`/${needleLower}`)) {
        let score = 0
        if (!isDir) score += 50
        if (rel === searchNeedle || rel.endsWith(`/${searchNeedle}`)) score += 100

        // Boost candidates living in a directory mentioned in the conversation
        const dirPart = relLower.includes("/") ? relLower.slice(0, relLower.lastIndexOf("/")) : ""
        if (dirPart) {
          if (hintDirs.has(dirPart)) {
            score += 500
          } else {
            for (const hd of hintDirs) {
              if (dirPart.startsWith(`${hd}/`) || hd.startsWith(`${dirPart}/`)) {
                score += 200
                break
              }
            }
          }
        }

        const depth = rel.split("/").length
        score -= depth * 10 + rel.length * 0.1
        matches.push({ absPath: abs, relativePath: rel, isDirectory: isDir, score })
      }

      if (isDir) {
        queue.push(abs)
      }
    }
  }

  if (matches.length === 0) return null
  matches.sort((a, b) => b.score - a.score)
  const best = matches[0]
  return {
    absPath: best.absPath,
    relativePath: best.relativePath,
    isDirectory: best.isDirectory,
    resolvedBySearch: true,
  }
}
