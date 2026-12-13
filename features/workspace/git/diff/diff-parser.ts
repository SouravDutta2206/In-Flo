import type { DiffTreeFile } from "@/features/workspace/git/diff/diff-file-tree"

export interface DiffFileSummary extends DiffTreeFile {
  added: number
  removed: number
  binary?: boolean
}

export interface DiffSummaryResponse {
  isGitRepo: boolean
  branch: string | null
  files: DiffFileSummary[]
  totalAdded: number
  totalRemoved: number
}

export interface ParsedDiffLine {
  type: "hunk" | "add" | "del" | "context"
  oldLine?: number
  newLine?: number
  text: string
}

export interface SplitRow {
  left?: ParsedDiffLine
  right?: ParsedDiffLine
  hunk?: string
}

export interface CachedFileDiff {
  lines: ParsedDiffLine[]
  splitRows: SplitRow[] | null
  truncated: boolean
  binary: boolean
  fullLoaded: boolean
}

export function parsePatchLines(patch: string): ParsedDiffLine[] {
  const out: ParsedDiffLine[] = []
  let oldLine = 0
  let newLine = 0
  let inHunk = false

  const rawLines = patch.split(/\r?\n/)
  for (let i = 0; i < rawLines.length; i++) {
    const line = rawLines[i]
    if (line === "" && i === rawLines.length - 1) break
    if (line.startsWith("@@")) {
      const m = line.match(/@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/)
      if (m) {
        oldLine = Number.parseInt(m[1], 10)
        newLine = Number.parseInt(m[2], 10)
      }
      inHunk = true
      out.push({ type: "hunk", text: line })
      continue
    }
    if (!inHunk) continue
    const ch = line.charCodeAt(0)
    if (ch === 43) {
      out.push({ type: "add", newLine: newLine++, text: line.slice(1) })
    } else if (ch === 45) {
      out.push({ type: "del", oldLine: oldLine++, text: line.slice(1) })
    } else if (ch === 92) {
      continue
    } else {
      out.push({
        type: "context",
        oldLine: oldLine++,
        newLine: newLine++,
        text: ch === 32 ? line.slice(1) : line,
      })
    }
  }
  return out
}

export function buildSplitRows(lines: ParsedDiffLine[]): SplitRow[] {
  const rows: SplitRow[] = []
  let i = 0
  while (i < lines.length) {
    const cur = lines[i]
    if (cur.type === "hunk") {
      rows.push({ hunk: cur.text })
      i++
    } else if (cur.type === "context") {
      rows.push({ left: cur, right: cur })
      i++
    } else {
      const dels: ParsedDiffLine[] = []
      const adds: ParsedDiffLine[] = []
      while (i < lines.length && lines[i].type === "del") {
        dels.push(lines[i++])
      }
      while (i < lines.length && lines[i].type === "add") {
        adds.push(lines[i++])
      }
      const maxLen = Math.max(dels.length, adds.length)
      for (let j = 0; j < maxLen; j++) {
        rows.push({ left: dels[j], right: adds[j] })
      }
    }
  }
  return rows
}
