import {
  classifyToolAction,
  extractCommandFromArgs,
  extractFilePathFromArgs,
  type ToolCallPart,
} from "@/features/chat/messages/activity/work-summary"

export function getBasename(filePath: string): string {
  const parts = filePath.replace(/\\/g, "/").split("/").filter(Boolean)
  return parts[parts.length - 1] || filePath
}

export function formatDurationCompact(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return ""
  const sec = ms / 1000
  if (sec < 1) return `${Math.round(ms)}ms`
  if (sec < 60) return `${sec < 10 ? sec.toFixed(1) : Math.round(sec)}s`
  const mins = Math.floor(sec / 60)
  const rem = Math.round(sec % 60)
  return rem > 0 ? `${mins}m ${rem}s` : `${mins}m`
}

export function firstMeaningfulLine(text: string): string {
  for (const rawLine of text.split("\n")) {
    const cleaned = rawLine
      .replace(/^#+\s*/, "")
      .replace(/^[-*]\s+/, "")
      .trim()
    if (cleaned) return cleaned
  }
  return ""
}

export function computeDiffStats(diff?: string): { added: number; removed: number } | null {
  if (!diff) return null
  let added = 0
  let removed = 0
  for (const line of diff.split("\n")) {
    if (line.startsWith("+") && !line.startsWith("+++")) added++
    else if (line.startsWith("-") && !line.startsWith("---")) removed++
  }
  if (added === 0 && removed === 0) return null
  return { added, removed }
}

export function formatToolActionLabel(
  part: ToolCallPart,
  inProgress: boolean
): {
  verb: string
  target: string
  filePath: string | null
} {
  const cat = classifyToolAction(part)
  const filePath = extractFilePathFromArgs(part.args || {})
  const failed = part.status === "error" || part.status === "denied"

  if (cat === "read") {
    const verb = inProgress ? "Reading" : failed ? "Failed to read" : "Read"
    const target = filePath
      ? getBasename(filePath)
      : part.name === "view_image" && part.summary
        ? part.summary
        : part.name
    return { verb, target, filePath }
  }
  if (cat === "edit") {
    const isWrite =
      part.name.toLowerCase().includes("write") ||
      part.name.toLowerCase().includes("create") ||
      (typeof part.args?.Content === "string" &&
        part.args.Target === undefined &&
        part.args.Edits === undefined)
    const verb = inProgress
      ? isWrite
        ? "Writing"
        : "Editing"
      : failed
        ? isWrite
          ? "Failed to write"
          : "Failed to edit"
        : isWrite
          ? "Wrote"
          : "Edited"
    return { verb, target: filePath ? getBasename(filePath) : part.name, filePath }
  }
  if (cat === "command") {
    const cmd = extractCommandFromArgs(part.args)
    const verb = inProgress ? "Running" : failed ? "Command failed" : "Ran"
    return { verb, target: cmd.trim().replace(/\s+/g, " ") || part.name, filePath: null }
  }
  if (cat === "code-search") {
    const q =
      typeof part.args?.query === "string"
        ? part.args.query
        : typeof part.args?.pattern === "string"
          ? part.args.pattern
          : typeof part.args?.regex === "string"
            ? part.args.regex
            : ""
    const verb = inProgress ? "Searching" : "Searched"
    return { verb, target: q || filePath || part.name, filePath: null }
  }
  if (cat === "file-search") {
    const verb = inProgress ? "Listing" : "Listed"
    return { verb, target: filePath || ".", filePath: null }
  }
  if (cat === "web-search" || cat === "browser") {
    const q =
      typeof part.args?.query === "string"
        ? part.args.query
        : typeof part.args?.url === "string"
          ? part.args.url
          : ""
    const verb = inProgress
      ? part.name.toLowerCase().includes("fetch")
        ? "Fetching"
        : cat === "browser"
          ? "Using browser"
          : "Searching web"
      : part.name.toLowerCase().includes("fetch")
        ? "Fetched"
        : cat === "browser"
          ? "Used browser"
          : "Searched web"
    return { verb, target: q || part.name, filePath: null }
  }
  if (cat === "docs") {
    const q = typeof part.args?.query === "string" ? part.args.query : ""
    const verb = inProgress ? "Searching documents" : "Searched documents"
    return { verb, target: q, filePath: null }
  }

  return {
    verb: part.summary || part.name,
    target: filePath ? getBasename(filePath) : "",
    filePath,
  }
}
