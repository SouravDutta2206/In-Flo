"use client"

import { toast } from "sonner"
import { useRightPanelStore } from "@/features/workspace/panel/right-panel-store"
import { TOOL_FILE_PATH_KEYS } from "@/features/chat/messages/activity/work-summary"
import type { AgentMessage } from "@/shared/contracts/chat/messages"

const MESSAGE_PATH_PATTERN =
  /(?:^|[\s(`"'\[])(@?(?:[a-zA-Z]:[\\/])?[a-zA-Z0-9._\-\[\]@]+(?:[\\/][a-zA-Z0-9._\-\[\]@]+)+)/g

export function stripWorkspacePrefix(filePath: string, workspaceRoot: string | null): string {
  const normalized = filePath
    .trim()
    .replace(/^@+/, "")
    .replace(/^file:\/\/\/?/i, "")
    .replace(/\\/g, "/")
  if (workspaceRoot) {
    const rootNorm = workspaceRoot.replace(/\\/g, "/").replace(/\/+$/, "")
    if (normalized.toLowerCase().startsWith(`${rootNorm.toLowerCase()}/`)) {
      return normalized.slice(rootNorm.length + 1)
    }
  }
  return normalized.replace(/^\.\//, "")
}

function collectNormalizedPath(
  raw: unknown,
  workspaceRoot: string | null,
  seen: Set<string>,
  out: string[]
): void {
  if (typeof raw !== "string") return
  const cleaned = stripWorkspacePrefix(raw, workspaceRoot)
    .replace(/#L\d+(?:-L?\d+)?$/i, "")
    .replace(/:\d+(?::\d+)?$/, "")
    .replace(/\/+$/, "")
  if (
    !cleaned ||
    cleaned === "." ||
    cleaned.includes(" ") ||
    /^https?:\/\//i.test(cleaned) ||
    !cleaned.includes("/")
  )
    return
  const key = cleaned.toLowerCase()
  if (seen.has(key)) return
  seen.add(key)
  out.push(cleaned)
}

export function extractMessageTextPaths(content: string, workspaceRoot: string | null): string[] {
  if (!content) return []
  const seen = new Set<string>()
  const out: string[] = []
  MESSAGE_PATH_PATTERN.lastIndex = 0
  for (let m: RegExpExecArray | null; (m = MESSAGE_PATH_PATTERN.exec(content)) !== null;) {
    collectNormalizedPath(m[1], workspaceRoot, seen, out)
  }
  return out
}

export function extractContextualWorkspacePaths(
  messageText: string,
  threadMessages: AgentMessage[] | undefined,
  workspaceRoot: string | null
): string[] {
  const out = extractMessageTextPaths(messageText, workspaceRoot)
  const seen = new Set(out.map((p) => p.toLowerCase()))

  if (Array.isArray(threadMessages)) {
    for (let i = threadMessages.length - 1; i >= 0 && out.length < 60; i--) {
      const parts = threadMessages[i]?.parts
      if (!Array.isArray(parts)) continue
      for (let j = parts.length - 1; j >= 0; j--) {
        const part = parts[j]
        if (part.type !== "tool_call") continue
        if (part.args) {
          for (const key of TOOL_FILE_PATH_KEYS)
            collectNormalizedPath(part.args[key], workspaceRoot, seen, out)
        }
        if (typeof part.summary === "string") collectNormalizedPath(part.summary, workspaceRoot, seen, out)
      }
    }
  }
  return out
}

export function matchContextualPath(rawPath: string, contextPaths: string[]): string | null {
  const cleaned = rawPath.trim().replace(/^@+/, "").replace(/\\/g, "/").replace(/^\.\//, "")
  if (!cleaned) return null
  const lower = cleaned.toLowerCase()
  return (
    contextPaths.find((c) => {
      const cl = c.toLowerCase()
      return cl === lower || cl.endsWith(`/${lower}`)
    }) ?? null
  )
}

function pickRelevantHints(cleanedPath: string, contextPaths: string[]): string[] {
  if (contextPaths.length === 0) return []
  const lower = cleanedPath.toLowerCase()
  const direct: string[] = []
  const other: string[] = []
  for (const p of contextPaths) {
    const pLower = p.toLowerCase()
    if (pLower === lower || pLower.endsWith(`/${lower}`)) direct.push(p)
    else if (other.length < 10) other.push(p)
  }
  return [...direct.slice(0, 6), ...other].slice(0, 12)
}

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
    const params = new URLSearchParams({ root: workspaceRoot, path: cleaned, resolve: "1" })
    for (const hint of pickRelevantHints(cleaned, contextPaths)) params.append("hint", hint)
    const res = await fetch(`/api/workspace/file?${params.toString()}`)
    if (res.ok) {
      const data = (await res.json()) as { found?: boolean; relativePath?: string | null }
      if (data.found && data.relativePath) {
        openFile(threadKey, data.relativePath, { line, source: "workspace" })
        return true
      }
      toast.error(`File not found in workspace: ${cleaned}`)
      return false
    }
  } catch {}

  openFile(threadKey, cleaned, { line, source: "workspace" })
  return true
}
