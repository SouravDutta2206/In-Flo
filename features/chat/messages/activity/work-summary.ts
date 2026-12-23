import type { AgentMessage, MessagePart } from "@/shared/contracts/chat/messages"

export type HandoffDividerPart = Extract<MessagePart, { type: "handoff_divider" }>
export type ToolCallPart = Extract<MessagePart, { type: "tool_call" }>

export function isPairedTurnAssistant(
  user: AgentMessage | undefined,
  assistant: AgentMessage | undefined
): assistant is AgentMessage {
  if (!user || !assistant || user.role !== "user" || assistant.role !== "assistant") return false
  return !user.runId || !assistant.runId || user.runId === assistant.runId
}

export function getHandoffDividerParts(message: AgentMessage | undefined): HandoffDividerPart[] {
  if (!message?.parts?.length) return []
  return message.parts.filter((part): part is HandoffDividerPart => part.type === "handoff_divider")
}
export type ThinkingPart = Extract<MessagePart, { type: "thinking" }>
export type TextPart = Extract<MessagePart, { type: "text" }>
export type WorkSectionPart = ThinkingPart | ToolCallPart | TextPart

export type ToolGroupAction =
  "read" | "edit" | "command" | "browser" | "web-search" | "file-search" | "code-search" | "docs" | "other"

export interface WorkSummaryResult {
  summary: string
  hasFailure: boolean
  summaryKind: ToolGroupAction | "reasoning" | "mixed"
}

const TOOL_ACTION_RULES: ReadonlyArray<readonly [ToolGroupAction, RegExp]> = [
  ["read", /read|view_file|view_image|get_file|^cat$/],
  ["edit", /write|edit|patch|replace|create_file|delete_file|str_replace/],
  ["command", /run|exec|bash|shell|terminal|command/],
  ["browser", /browser|preview_|playwright|puppeteer/],
  ["web-search", /web|fetch|url|browse/],
  ["docs", /doc|bank|rag|knowledge/],
  ["file-search", /list|tree|ls|dir|glob|find_by_name/],
  ["code-search", /search|grep|find/],
]

const EDIT_ARG_KEYS = [
  "content",
  "Content",
  "replacement",
  "Replacement",
  "edits",
  "Edits",
  "target",
  "Target",
  "codeContent",
  "CodeContent",
  "replacementContent",
  "ReplacementContent",
  "replacementChunks",
  "ReplacementChunks",
] as const

const COMMAND_ARG_KEYS = ["command", "cmd", "CommandLine", "commandLine"] as const

export function extractCommandFromArgs(args?: Record<string, unknown>): string {
  if (!args) return ""
  for (const key of COMMAND_ARG_KEYS) {
    const candidate = args[key]
    if (typeof candidate === "string" && candidate.trim().length > 0) return candidate
  }
  return ""
}

function classifyByAcpKind(kind: string, lowerName: string): ToolGroupAction | null {
  switch (kind.trim().toLowerCase()) {
    case "read":
      return "read"
    case "edit":
    case "write":
    case "delete":
    case "move":
      return "edit"
    case "execute":
      return "command"
    case "fetch":
      return "web-search"
    case "search":
      if (/browser|preview_|playwright|puppeteer/.test(lowerName)) return "browser"
      if (/web|fetch|url|browse/.test(lowerName)) return "web-search"
      if (/doc|bank|rag|knowledge/.test(lowerName)) return "docs"
      if (/list|tree|ls|dir|glob|find_by_name/.test(lowerName)) return "file-search"
      return "code-search"
    default:
      return null
  }
}

export function classifyToolAction(
  input: string | Pick<ToolCallPart, "name" | "kind" | "args">
): ToolGroupAction {
  const name = typeof input === "string" ? input : input.name
  const kind = typeof input === "string" ? undefined : input.kind
  const args = typeof input === "string" ? undefined : input.args
  const n = name.toLowerCase()

  if (kind) {
    const byKind = classifyByAcpKind(kind, n)
    if (byKind) return byKind
  }

  // External ACP harnesses (e.g. Antigravity) format file operations as "File <path>",
  // which would otherwise match path segments like /web/, /docs/, /editor/, /shell/, etc.
  if (/^file\s+/i.test(name)) {
    const hasEditArg = Boolean(args && EDIT_ARG_KEYS.some((key) => args[key] !== undefined))
    return hasEditArg ? "edit" : "read"
  }

  if (args && extractCommandFromArgs(args)) return "command"

  const targetName = n.replace(/^mcp\s+tool\s+/i, "")
  for (const [action, re] of TOOL_ACTION_RULES) if (re.test(targetName)) return action
  return "other"
}

export const TOOL_FILE_PATH_KEYS = [
  "path",
  "Path",
  "filePath",
  "FilePath",
  "file_path",
  "file",
  "targetPath",
  "TargetPath",
  "relativePath",
  "filename",
] as const

export function extractFilePathFromArgs(args?: Record<string, unknown>): string | null {
  if (!args) return null
  for (const key of TOOL_FILE_PATH_KEYS) {
    const candidate = args[key]
    if (typeof candidate === "string" && candidate.trim().length > 0)
      return candidate.trim().replace(/\\/g, "/")
  }
  return null
}

function toolGroupActionCount(action: ToolGroupAction, parts: readonly ToolCallPart[]): number {
  if (action !== "edit" && action !== "read") return parts.length
  const files = new Set<string>()
  let withoutFiles = 0
  for (const part of parts) {
    const fp = extractFilePathFromArgs(part.args)
    if (fp) files.add(fp)
    else withoutFiles += 1
  }
  return files.size + withoutFiles
}

const plural = (n: number, singular: string, pluralWord: string) =>
  n === 1 ? `1 ${singular}` : `${n} ${pluralWord}`

function toolGroupActionLabel(action: ToolGroupAction, count: number): string {
  switch (action) {
    case "read":
      return `Read ${plural(count, "file", "files")}`
    case "edit":
      return `Changed ${plural(count, "file", "files")}`
    case "command":
      return `Ran ${plural(count, "command", "commands")}`
    case "browser":
      return `Used browser ${plural(count, "time", "times")}`
    case "web-search":
      return `Searched the web ${plural(count, "time", "times")}`
    case "file-search":
      return "Searched files"
    case "code-search":
      return `Searched code ${plural(count, "time", "times")}`
    case "docs":
      return `Searched documents ${plural(count, "time", "times")}`
    case "other":
      return `Used ${plural(count, "tool", "tools")}`
  }
}

const summaryActionPriority = (action: ToolGroupAction) =>
  action === "command" || action === "edit" ? 0 : action === "other" ? 2 : 1

function joinClauses(items: readonly string[]): string {
  if (items.length < 2) return items[0] ?? ""
  if (items.length === 2) return `${items[0]} and ${items[1]}`
  return `${items.slice(0, -1).join(", ")}, and ${items[items.length - 1]}`
}

export function summarizeWorkParts(parts: readonly WorkSectionPart[]): WorkSummaryResult {
  const toolParts = parts.filter((p): p is ToolCallPart => p.type === "tool_call")
  const thinkingParts = parts.filter(
    (p): p is ThinkingPart => p.type === "thinking" && p.text.trim().length > 0
  )

  if (toolParts.length === 0) {
    if (thinkingParts.length === 0) return { summary: "", hasFailure: false, summaryKind: "other" }
    return {
      summary: thinkingParts.length === 1 ? "Thought" : `Thought (×${thinkingParts.length})`,
      hasFailure: false,
      summaryKind: "reasoning",
    }
  }

  const groups = new Map<ToolGroupAction, ToolCallPart[]>()
  for (const part of toolParts) {
    const action = classifyToolAction(part)
    const bucket = groups.get(action)
    if (bucket) bucket.push(part)
    else groups.set(action, [part])
  }

  const summaries = [...groups.entries()].map(([action, entries], index) => ({
    index,
    count: entries.length,
    priority: summaryActionPriority(action),
    label: toolGroupActionLabel(action, toolGroupActionCount(action, entries)),
    failedCount: entries.filter((e) => e.status === "error" || e.status === "denied").length,
  }))

  const selected = [...summaries]
    .sort((a, b) => a.priority - b.priority || a.index - b.index)
    .slice(0, 2)
    .sort((a, b) => a.index - b.index)

  const labels = selected.map((g) => g.label)
  const remaining = toolParts.length - selected.reduce((sum, g) => sum + g.count, 0)
  if (remaining > 0) labels.push(`Performed ${plural(remaining, "other action", "other actions")}`)

  const sentenceLabels = labels.map((l, idx) => (idx === 0 ? l : l.charAt(0).toLowerCase() + l.slice(1)))
  return {
    summary: joinClauses(sentenceLabels),
    hasFailure: summaries.some((g) => g.failedCount > 0),
    summaryKind: groups.size === 1 ? [...groups.keys()][0]! : "mixed",
  }
}

const INTERIM_NARRATION_START_RE =
  /^(?:now )?(?:let me|i(?:['’]ll| will| am|['’]m) (?:now |going to )?(?:check|read|look|inspect|run|search|edit|update|fix|test|verify|start|open|create|write|build|investigate|fetch|pull|push|commit|wait|watch|review|compare|trace|find|grep|scan|query|continue|proceed|try|clean|kill|stop)|i(?:['’]m| am) (?:now |still |currently )?(?:checking|reading|looking|inspecting|running|searching|editing|updating|fixing|testing|verifying|starting|opening|creating|writing|building|investigating|fetching|pulling|pushing|committing|waiting|watching|reviewing|comparing|tracing|finding|grepping|scanning|querying|continuing|proceeding|trying|cleaning|killing|stopping))\b/i
const ANSWER_OPENER_RE =
  /^(?:now )?let me\s+(?:just |briefly )?(?:take a (?:moment|second) to )?(?:know|be (?:clear|honest|direct|upfront|explicit)|summarize|explain|clarify|recap|answer|restate|reiterate)\b/i
const RICH_STRUCTURE_RE = /(?:^#{1,6}\s+\S|^```|^\|.+\|\s*$)/m
const LIST_ITEM_RE = /^\s*(?:[-*+]|\d+\.)\s+\S/gm
const HOUSEKEEPING_TOOL_RE =
  /(?:^|[._:/-])(?:watch_pull_request|unwatch_pull_request|link_pull_requests?|link_issue|t3_background_wait|taskstop|manage_task|t3_preview_close|preview_close|device_close|t3_thread_organize|thread_organize)$/i
const MAX_HOUSEKEEPING_TOOLS = 4
const MIN_ANSWER_LENGTH = 180

export function looksLikeInterimNarration(text: string): boolean {
  const trimmed = text.trim()
  return INTERIM_NARRATION_START_RE.test(trimmed) && !ANSWER_OPENER_RE.test(trimmed)
}

const isShortInterimNarration = (text: string) =>
  text.length < 320 &&
  !text.includes("\n\n") &&
  !RICH_STRUCTURE_RE.test(text) &&
  !text.match(LIST_ITEM_RE) &&
  looksLikeInterimNarration(text)

const isThinReply = (text: string) =>
  text.length <= 260 && !RICH_STRUCTURE_RE.test(text) && (text.match(LIST_ITEM_RE)?.length ?? 0) < 2

export function selectRetainedTextPartIndices(parts: readonly MessagePart[]): Set<number> {
  const retained = new Set<number>()

  for (let i = 0; i < parts.length; i++) {
    if (parts[i]?.type !== "ask_user") continue
    for (let c = i - 1; c >= 0; c--) {
      const prev = parts[c]
      if (!prev || prev.type === "thinking") continue
      if (prev.type === "text" && prev.text.trim().length > 0) retained.add(c)
      break
    }
  }

  let terminalIdx = -1
  for (let i = parts.length - 1; i >= 0; i--) {
    const p = parts[i]
    if (p?.type === "text" && p.text.trim().length > 0) {
      terminalIdx = i
      break
    }
  }
  if (terminalIdx === -1) return retained
  retained.add(terminalIdx)

  const terminalText = (parts[terminalIdx] as TextPart).text.trim()
  if (!isThinReply(terminalText)) return retained

  let housekeeping = 0
  for (let c = terminalIdx - 1; c >= 0; c--) {
    const p = parts[c]
    if (!p || p.type === "thinking") continue
    if (p.type === "text") {
      const trimmed = p.text.trim()
      if (trimmed.length < MIN_ANSWER_LENGTH) continue
      if (trimmed.length >= terminalText.length * 1.5 && !isShortInterimNarration(trimmed)) retained.add(c)
      break
    }
    if (
      p.type === "tool_call" &&
      HOUSEKEEPING_TOOL_RE.test(p.name) &&
      ++housekeeping <= MAX_HOUSEKEEPING_TOOLS
    )
      continue
    break
  }
  return retained
}

export type AssistantSegment =
  | { kind: "work"; parts: WorkSectionPart[]; key: string }
  | { kind: "part"; part: Exclude<MessagePart, { type: "thinking" | "tool_call" }>; key: string }

export function groupAssistantParts(
  parts: readonly MessagePart[],
  options?: { isStreaming?: boolean; fallbackContent?: string }
): AssistantSegment[] {
  if (options?.fallbackContent?.trim() && !parts.some((part) => part.type === "text" && part.text.trim())) {
    parts = [...parts, { type: "text", text: options.fallbackContent }]
  }
  if (!parts.some((p) => p.type === "thinking" || p.type === "tool_call")) {
    return parts.map((part, idx) => ({
      kind: "part",
      part: part as Exclude<MessagePart, { type: "thinking" | "tool_call" }>,
      key: `${part.type}-${idx}`,
    }))
  }

  const isStreaming = options?.isStreaming ?? false
  const retainedTextIndices = selectRetainedTextPartIndices(parts)
  let lastWorkIdx = -1
  for (let i = parts.length - 1; i >= 0; i--) {
    if (parts[i]?.type === "thinking" || parts[i]?.type === "tool_call") {
      lastWorkIdx = i
      break
    }
  }

  const isRetainedOutside = (idx: number): boolean => {
    if (!retainedTextIndices.has(idx)) return false
    if (isStreaming && idx < lastWorkIdx) {
      for (let next = idx + 1; next < parts.length; next++) {
        const nextPart = parts[next]
        if (!nextPart || nextPart.type === "thinking") continue
        return nextPart.type === "ask_user"
      }
      return false
    }
    return true
  }

  const segments: AssistantSegment[] = []
  let currentWork: WorkSectionPart[] = []
  let workStartIdx = 0
  const flushWork = () => {
    if (currentWork.length > 0) {
      segments.push({ kind: "work", parts: currentWork, key: `work-${workStartIdx}` })
      currentWork = []
    }
  }

  parts.forEach((part, idx) => {
    if (part.type === "thinking" || part.type === "tool_call") {
      if (currentWork.length === 0) workStartIdx = idx
      currentWork.push(part)
      return
    }
    if (part.type === "text") {
      if (!part.text.trim()) return
      if (!isRetainedOutside(idx)) {
        if (currentWork.length === 0) workStartIdx = idx
        currentWork.push(part)
        return
      }
    }
    flushWork()
    segments.push({ kind: "part", part, key: `${part.type}-${idx}` })
  })

  flushWork()
  return segments
}

export type ExpandedWorkChunk =
  | { kind: "tools"; parts: Array<ThinkingPart | ToolCallPart>; key: string }
  | { kind: "text"; part: TextPart; key: string }

export function splitExpandedWorkParts(parts: readonly WorkSectionPart[]): ExpandedWorkChunk[] {
  const chunks: ExpandedWorkChunk[] = []
  let currentTools: Array<ThinkingPart | ToolCallPart> = []
  let toolsStartIdx = 0
  const flushTools = () => {
    if (currentTools.length > 0) {
      chunks.push({ kind: "tools", parts: currentTools, key: `tools-${toolsStartIdx}` })
      currentTools = []
    }
  }

  parts.forEach((part, idx) => {
    if (part.type === "text") {
      if (!part.text.trim()) return
      flushTools()
      chunks.push({ kind: "text", part, key: `text-${idx}` })
    } else {
      if (currentTools.length === 0) toolsStartIdx = idx
      currentTools.push(part)
    }
  })

  flushTools()
  return chunks
}
