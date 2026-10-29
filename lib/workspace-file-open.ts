"use client"

import { toast } from "sonner"
import { useRightPanelStore } from "@/lib/right-panel-store"
import type { AgentMessage } from "@/types/agent"

export function stripWorkspacePrefix(filePath: string, workspaceRoot: string | null): string {
  const normalized = filePath
    .trim()
    .replace(/^@+/, "")
    .replace(/^file:\/\/\/?/i, "")
    .replace(/\\/g, "/")
  if (!workspaceRoot) return normalized.replace(/^\.\//, "")
  const rootNorm = workspaceRoot.replace(/\\/g, "/").replace(/\/+$/, "")
  if (normalized.toLowerCase().startsWith(`${rootNorm.toLowerCase()}/`)) {
    return normalized.slice(rootNorm.length + 1)
  }
  return normalized.replace(/^\.\//, "")
}

/**
 * Extract multi-segment workspace paths mentioned in markdown text and recent thread tool calls
 * so bare filenames like `git.ts` or `route.ts` resolve unambiguously to the right file.
 */
export function extractContextualWorkspacePaths(
  messageText: string,
  threadMessages: AgentMessage[] | undefined,
  workspaceRoot: string | null
): string[] {
  const seen = new Set<string>()
  const out: string[] = []

  const pushPath = (raw: unknown) => {
    if (typeof raw !== "string") return
    const cleaned = stripWorkspacePrefix(raw, workspaceRoot)
      .replace(/#L\d+(?:-L?\d+)?$/i, "")
      .replace(/:\d+(?::\d+)?$/, "")
      .replace(/\/+$/, "")
    if (!cleaned || cleaned === "." || cleaned.includes(" ") || /^https?:\/\//i.test(cleaned)) {
      return
    }
    if (!cleaned.includes("/")) return
    const key = cleaned.toLowerCase()
    if (seen.has(key)) return
    seen.add(key)
    out.push(cleaned)
  }

  // 1. Paths mentioned in the current message text (inline code, markdown links, plain paths)
  if (messageText) {
    const pathPattern =
      /(?:^|[\s(`"'\[])(@?(?:[a-zA-Z]:[\\/])?[a-zA-Z0-9._\-\[\]@]+(?:[\\/][a-zA-Z0-9._\-\[\]@]+)+)/g
    let match: RegExpExecArray | null
    while ((match = pathPattern.exec(messageText)) !== null) {
      pushPath(match[1])
    }
  }

  // 2. Paths touched by tool calls in this thread (most recent first)
  if (Array.isArray(threadMessages)) {
    for (let i = threadMessages.length - 1; i >= 0; i--) {
      const parts = threadMessages[i]?.parts
      if (!Array.isArray(parts)) continue
      for (let j = parts.length - 1; j >= 0; j--) {
        const part = parts[j]
        if (part.type !== "tool_call") continue
        const args = part.args || {}
        pushPath(args.path)
        pushPath(args.filePath)
        pushPath(args.file_path)
        pushPath(args.file)
        pushPath(args.targetPath)
        pushPath(args.relativePath)
        if (typeof part.summary === "string") {
          pushPath(part.summary)
        }
      }
      if (out.length >= 60) break
    }
  }

  return out
}

/**
 * Find the best contextual full path for a bare filename/suffix for display/tooltip hints.
 */
export function matchContextualPath(rawPath: string, contextPaths: string[]): string | null {
  const cleaned = rawPath.trim().replace(/^@+/, "").replace(/\\/g, "/").replace(/^\.\//, "")
  if (!cleaned) return null
  const lower = cleaned.toLowerCase()
  for (const candidate of contextPaths) {
    const candLower = candidate.toLowerCase()
    if (candLower === lower || candLower.endsWith(`/${lower}`)) {
      return candidate
    }
  }
  return null
}

function pickRelevantHints(cleanedPath: string, contextPaths: string[]): string[] {
  if (contextPaths.length === 0) return []
  const lower = cleanedPath.toLowerCase()
  const directMatches: string[] = []
  const otherPaths: string[] = []

  for (const p of contextPaths) {
    const pLower = p.toLowerCase()
    if (pLower === lower || pLower.endsWith(`/${lower}`)) {
      directMatches.push(p)
    } else if (otherPaths.length < 10) {
      otherPaths.push(p)
    }
  }

  return [...directMatches.slice(0, 6), ...otherPaths].slice(0, 12)
}

/**
 * Resolve a workspace file reference (exact path, partial suffix, or bare filename) against
 * the active workspace, then open it in the Right Panel File Viewer + File Explorer.
 */
export async function openWorkspaceFileResolved(opts: {
  threadKey: string
  workspaceRoot: string | null
  rawPath: string
  line?: number | null
  contextPaths?: string[]
}): Promise<boolean> {
  const { threadKey, workspaceRoot, rawPath, line = null, contextPaths = [] } = opts
  const cleaned = stripWorkspacePrefix(rawPath, workspaceRoot)
  if (!cleaned) return false

  const openFile = useRightPanelStore.getState().openFile

  if (!workspaceRoot) {
    openFile(threadKey, cleaned, { line, source: "workspace" })
    return true
  }

  try {
    const params = new URLSearchParams({
      root: workspaceRoot,
      path: cleaned,
      resolve: "1",
    })
    for (const hint of pickRelevantHints(cleaned, contextPaths)) {
      params.append("hint", hint)
    }

    const res = await fetch(`/api/workspace/file?${params.toString()}`)
    if (res.ok) {
      const data = (await res.json()) as {
        found?: boolean
        relativePath?: string | null
      }
      if (data.found && data.relativePath) {
        openFile(threadKey, data.relativePath, { line, source: "workspace" })
        return true
      }
      toast.error(`File not found in workspace: ${cleaned}`)
      return false
    }
  } catch {
    // Fall back to direct open if resolve request fails
  }

  openFile(threadKey, cleaned, { line, source: "workspace" })
  return true
}
