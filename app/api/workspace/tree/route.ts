import fs from "node:fs"
import path from "node:path"
import { NextRequest, NextResponse } from "next/server"
import { scoreQueryMatch } from "@/lib/filesystem-browse"
import {
  ensureValidWorkspace,
  IGNORED_DIRS,
  resolveWorkspacePath,
  toRelativePath,
} from "@/server/tools/workspace-guard"

export const runtime = "nodejs"

export interface WorkspaceTreeEntry {
  name: string
  relativePath: string
  type: "dir" | "file"
  size?: number
  ext?: string
  ignored?: boolean
}

const collator = new Intl.Collator(undefined, {
  numeric: true,
  sensitivity: "base",
})

const IGNORED_FILES = new Set([
  ".DS_Store",
  "Thumbs.db",
  "desktop.ini",
  "tsconfig.tsbuildinfo",
])

function readSimpleGitignoreNames(root: string): Set<string> {
  const names = new Set<string>()
  try {
    const gitignorePath = path.join(root, ".gitignore")
    if (!fs.existsSync(gitignorePath)) return names
    const raw = fs.readFileSync(gitignorePath, "utf-8")
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim()
      if (!trimmed || trimmed.startsWith("#") || trimmed.startsWith("!")) continue
      const cleaned = trimmed.replace(/^\/+/, "").replace(/\/+$/, "")
      if (!cleaned || cleaned.includes("*") || cleaned.includes("/")) continue
      names.add(cleaned)
    }
  } catch {
    // ignore
  }
  return names
}

function isIgnoredEntry(
  name: string,
  isDir: boolean,
  gitignoreNames: Set<string>
): boolean {
  if (isDir && IGNORED_DIRS.has(name)) return true
  if (!isDir && IGNORED_FILES.has(name)) return true
  if (gitignoreNames.has(name)) return true
  return false
}

function listDirectory(
  root: string,
  dirAbs: string,
  includeIgnored: boolean,
  gitignoreNames: Set<string>
): WorkspaceTreeEntry[] {
  const raw = fs.readdirSync(dirAbs, { withFileTypes: true })
  const entries: WorkspaceTreeEntry[] = []

  for (const dirent of raw) {
    if (dirent.name === ".git") continue
    const isDir = dirent.isDirectory()
    const isFile = dirent.isFile()
    if (!isDir && !isFile) continue

    const ignored = isIgnoredEntry(dirent.name, isDir, gitignoreNames)
    if (ignored && !includeIgnored) continue

    const abs = path.join(dirAbs, dirent.name)
    const rel = toRelativePath(root, abs)

    if (isDir) {
      entries.push({
        name: dirent.name,
        relativePath: rel,
        type: "dir",
        ...(ignored ? { ignored: true } : {}),
      })
    } else {
      let size = 0
      try {
        size = fs.statSync(abs).size
      } catch {
        // ignore
      }
      entries.push({
        name: dirent.name,
        relativePath: rel,
        type: "file",
        size,
        ext: path.extname(dirent.name).toLowerCase().replace(/^\./, ""),
        ...(ignored ? { ignored: true } : {}),
      })
    }
  }

  entries.sort((a, b) => {
    if (a.type !== b.type) return a.type === "dir" ? -1 : 1
    return collator.compare(a.name, b.name)
  })

  return entries
}

/** Lower score is better; null means no match. */
function scoreWorkspaceMatch(name: string, relativePath: string, lowerQuery: string): number | null {
  const nameScore = scoreQueryMatch({
    value: name.toLowerCase(),
    query: lowerQuery,
    exactBase: 0,
    prefixBase: 1000,
    boundaryBase: 2000,
    includesBase: 3000,
    fuzzyBase: 4000,
    boundaryMarkers: [" ", "-", "_", "."],
  })
  const pathScore = scoreQueryMatch({
    value: relativePath.toLowerCase(),
    query: lowerQuery,
    exactBase: 500,
    prefixBase: 1500,
    boundaryBase: 2500,
    includesBase: 3500,
    fuzzyBase: 4500,
    boundaryMarkers: ["/", " ", "-", "_", "."],
  })
  if (nameScore === null) return pathScore
  if (pathScore === null) return nameScore
  return Math.min(nameScore, pathScore)
}

function searchWorkspaceFiles(
  root: string,
  query: string,
  options: { maxResults?: number; filesOnly?: boolean } = {}
): { entries: WorkspaceTreeEntry[]; truncated: boolean } {
  const maxResults = options.maxResults ?? 200
  const filesOnly = options.filesOnly ?? false
  const q = query.trim().toLowerCase()
  const gitignoreNames = readSimpleGitignoreNames(root)

  const scored: Array<{ entry: WorkspaceTreeEntry; score: number }> = []
  const queue: string[] = [root]
  const MAX_VISITED = 12_000
  let visited = 0
  let truncated = false

  while (queue.length > 0) {
    if (visited >= MAX_VISITED) {
      truncated = true
      break
    }
    const dir = queue.shift()!
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      continue
    }

    for (const dirent of entries) {
      if (dirent.name === ".git") continue
      visited++
      if (visited >= MAX_VISITED) {
        truncated = true
        break
      }

      if (dirent.isDirectory()) {
        if (IGNORED_DIRS.has(dirent.name) || gitignoreNames.has(dirent.name)) continue
        const abs = path.join(dir, dirent.name)
        const rel = toRelativePath(root, abs)
        if (!filesOnly && q) {
          const score = scoreWorkspaceMatch(dirent.name, rel, q)
          if (score !== null) {
            scored.push({
              entry: { name: dirent.name, relativePath: rel, type: "dir" },
              score: score + 100,
            })
          }
        }
        queue.push(abs)
      } else if (dirent.isFile()) {
        if (IGNORED_FILES.has(dirent.name) || gitignoreNames.has(dirent.name)) continue
        const abs = path.join(dir, dirent.name)
        const rel = toRelativePath(root, abs)
        if (!q) {
          scored.push({
            entry: {
              name: dirent.name,
              relativePath: rel,
              type: "file",
              ext: path.extname(dirent.name).toLowerCase().replace(/^\./, ""),
            },
            score: 0,
          })
          if (scored.length >= maxResults * 2) {
            truncated = true
            break
          }
        } else {
          const score = scoreWorkspaceMatch(dirent.name, rel, q)
          if (score !== null) {
            scored.push({
              entry: {
                name: dirent.name,
                relativePath: rel,
                type: "file",
                ext: path.extname(dirent.name).toLowerCase().replace(/^\./, ""),
              },
              score,
            })
          }
        }
      }
    }
  }

  if (q) {
    scored.sort((a, b) => {
      if (a.score !== b.score) return a.score - b.score
      if (a.entry.type !== b.entry.type) return a.entry.type === "file" ? -1 : 1
      return collator.compare(a.entry.relativePath, b.entry.relativePath)
    })
  } else {
    scored.sort((a, b) => collator.compare(a.entry.relativePath, b.entry.relativePath))
  }

  if (scored.length > maxResults) {
    truncated = true
  }

  const sliced = scored.slice(0, maxResults).map((item) => {
    if (item.entry.type === "file" && item.entry.size === undefined) {
      try {
        item.entry.size = fs.statSync(path.join(root, item.entry.relativePath)).size
      } catch {
        // ignore
      }
    }
    return item.entry
  })

  return { entries: sliced, truncated }
}

export async function GET(req: NextRequest) {
  const { searchParams } = req.nextUrl
  const rawRoot = searchParams.get("root") || process.env.INFLO_DEFAULT_WORKSPACE || process.cwd()
  const relPath = searchParams.get("path") || "."
  const query = searchParams.get("q") || ""
  const mode = searchParams.get("mode") || "list"
  const includeIgnored = searchParams.get("includeIgnored") !== "0"
  const limitParam = Number.parseInt(searchParams.get("limit") || "", 10)
  const limit = Number.isFinite(limitParam) && limitParam > 0 ? Math.min(limitParam, 500) : 200

  try {
    const root = ensureValidWorkspace(rawRoot)

    if (mode === "index" || query.trim()) {
      const { entries, truncated } = searchWorkspaceFiles(root, query, {
        maxResults: limit,
        filesOnly: mode === "index",
      })
      return NextResponse.json({
        root,
        relativePath: ".",
        query,
        entries,
        truncated,
      })
    }

    const targetAbs = resolveWorkspacePath(root, relPath)
    if (!fs.existsSync(targetAbs) || !fs.statSync(targetAbs).isDirectory()) {
      return NextResponse.json({ error: "Directory not found" }, { status: 404 })
    }

    const gitignoreNames = readSimpleGitignoreNames(root)
    const entries = listDirectory(root, targetAbs, includeIgnored, gitignoreNames)
    return NextResponse.json({
      root,
      relativePath: toRelativePath(root, targetAbs),
      entries,
      truncated: false,
    })
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Failed to read workspace tree" },
      { status: 400 }
    )
  }
}
