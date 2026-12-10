import type { MessagePart } from "@/types/agent"

export type ToolCallPart = Extract<MessagePart, { type: "tool_call" }>
export type ThinkingPart = Extract<MessagePart, { type: "thinking" }>
export type TextPart = Extract<MessagePart, { type: "text" }>
export type WorkSectionPart = ThinkingPart | ToolCallPart | TextPart

export type ToolGroupAction =
  | "read"
  | "edit"
  | "command"
  | "browser"
  | "web-search"
  | "file-search"
  | "code-search"
  | "docs"
  | "other"

export interface WorkSummaryResult {
  summary: string
  hasFailure: boolean
  summaryKind: ToolGroupAction | "reasoning" | "mixed"
}

/**
 * Classify a tool call into T3 Code's ToolGroupAction buckets.
 * Mirrors packages/client-runtime/src/work-log/presentation.ts.
 */
export function classifyToolAction(name: string): ToolGroupAction {
  const n = name.toLowerCase()
  if (
    n.includes("read") ||
    n.includes("view_file") ||
    n.includes("get_file") ||
    n === "cat"
  ) {
    return "read"
  }
  if (
    n.includes("write") ||
    n.includes("edit") ||
    n.includes("patch") ||
    n.includes("replace") ||
    n.includes("create_file") ||
    n.includes("delete_file") ||
    n.includes("str_replace")
  ) {
    return "edit"
  }
  if (
    n.includes("run") ||
    n.includes("exec") ||
    n.includes("bash") ||
    n.includes("shell") ||
    n.includes("terminal") ||
    n.includes("command")
  ) {
    return "command"
  }
  if (
    n.includes("browser") ||
    n.includes("preview_") ||
    n.includes("playwright") ||
    n.includes("puppeteer")
  ) {
    return "browser"
  }
  if (n.includes("web") || n.includes("fetch") || n.includes("url") || n.includes("browse")) {
    return "web-search"
  }
  if (n.includes("doc") || n.includes("bank") || n.includes("rag") || n.includes("knowledge")) {
    return "docs"
  }
  if (
    n.includes("list") ||
    n.includes("tree") ||
    n.includes("ls") ||
    n.includes("dir") ||
    n.includes("glob") ||
    n.includes("find_by_name")
  ) {
    return "file-search"
  }
  if (n.includes("search") || n.includes("grep") || n.includes("find")) {
    return "code-search"
  }
  return "other"
}

export function extractFilePathFromArgs(args?: Record<string, unknown>): string | null {
  if (!args) return null
  const candidate =
    args.path ??
    args.filePath ??
    args.file_path ??
    args.file ??
    args.targetPath ??
    args.relativePath ??
    args.filename
  if (typeof candidate === "string" && candidate.trim().length > 0) {
    return candidate.trim().replace(/\\/g, "/")
  }
  return null
}

function toolGroupActionCount(action: ToolGroupAction, parts: readonly ToolCallPart[]): number {
  if (action !== "edit" && action !== "read") return parts.length
  const files = new Set<string>()
  let entriesWithoutFiles = 0
  for (const part of parts) {
    const filePath = extractFilePathFromArgs(part.args)
    if (!filePath) {
      entriesWithoutFiles += 1
    } else {
      files.add(filePath)
    }
  }
  return files.size + entriesWithoutFiles
}

function toolGroupActionLabel(action: ToolGroupAction, count: number): string {
  switch (action) {
    case "read":
      return count === 1 ? "Read 1 file" : `Read ${count} files`
    case "edit":
      return count === 1 ? "Changed 1 file" : `Changed ${count} files`
    case "command":
      return count === 1 ? "Ran 1 command" : `Ran ${count} commands`
    case "browser":
      return count === 1 ? "Used browser 1 time" : `Used browser ${count} times`
    case "web-search":
      return count === 1 ? "Searched the web 1 time" : `Searched the web ${count} times`
    case "file-search":
      return "Searched files"
    case "code-search":
      return count === 1 ? "Searched code 1 time" : `Searched code ${count} times`
    case "docs":
      return count === 1 ? "Searched documents 1 time" : `Searched documents ${count} times`
    case "other":
      return count === 1 ? "Used 1 tool" : `Used ${count} tools`
  }
}

function summaryActionPriority(action: ToolGroupAction): number {
  switch (action) {
    case "command":
    case "edit":
      return 0
    case "other":
      return 2
    default:
      return 1
  }
}

function joinClauses(items: readonly string[]): string {
  if (items.length < 2) return items[0] ?? ""
  if (items.length === 2) return `${items[0]} and ${items[1]}`
  return `${items.slice(0, -1).join(", ")}, and ${items[items.length - 1]}`
}

/**
 * Port of T3 Code's `summarizeToolGroup` & `toolGroupSummaryKind`
 * (packages/client-runtime/src/work-log/presentation.ts).
 *
 * Selects the top 2 highest-priority action buckets (restored to first-seen order),
 * appends "performed N other action(s)" for any remaining tool calls,
 * and joins them with Oxford-comma sentence casing:
 * e.g. "Ran 2 commands, changed 1 file, and performed 3 other actions".
 */
export function summarizeWorkParts(parts: readonly WorkSectionPart[]): WorkSummaryResult {
  const toolParts = parts.filter((p): p is ToolCallPart => p.type === "tool_call")
  const thinkingParts = parts.filter(
    (p): p is ThinkingPart => p.type === "thinking" && p.text.trim().length > 0
  )

  if (toolParts.length === 0) {
    if (thinkingParts.length === 0) {
      return { summary: "", hasFailure: false, summaryKind: "other" }
    }
    return {
      summary: thinkingParts.length === 1 ? "Thought" : `Thought (×${thinkingParts.length})`,
      hasFailure: false,
      summaryKind: "reasoning",
    }
  }

  const groups = new Map<ToolGroupAction, ToolCallPart[]>()
  for (const part of toolParts) {
    const action = classifyToolAction(part.name)
    const bucket = groups.get(action)
    if (bucket) bucket.push(part)
    else groups.set(action, [part])
  }

  const summaries = [...groups.entries()].map(([action, entries], index) => ({
    index,
    action,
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
  const remainingCount = toolParts.length - selected.reduce((sum, g) => sum + g.count, 0)
  if (remainingCount > 0) {
    labels.push(
      remainingCount === 1
        ? "Performed 1 other action"
        : `Performed ${remainingCount} other actions`
    )
  }

  const sentenceLabels = labels.map((label, idx) =>
    idx === 0 ? label : label.charAt(0).toLowerCase() + label.slice(1)
  )

  const summaryKind: WorkSummaryResult["summaryKind"] =
    groups.size === 1 ? [...groups.keys()][0]! : "mixed"

  return {
    summary: joinClauses(sentenceLabels),
    hasFailure: summaries.some((g) => g.failedCount > 0),
    summaryKind,
  }
}

// --- Turn-fold reply retention (ported from T3 Code's turnFoldReplies.ts & orchestrationV2Timeline.ts) ---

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

function isShortInterimNarration(text: string): boolean {
  return (
    text.length < 320 &&
    !text.includes("\n\n") &&
    !RICH_STRUCTURE_RE.test(text) &&
    !text.match(LIST_ITEM_RE) &&
    looksLikeInterimNarration(text)
  )
}

function isThinReply(text: string): boolean {
  return (
    text.length <= 260 &&
    !RICH_STRUCTURE_RE.test(text) &&
    (text.match(LIST_ITEM_RE)?.length ?? 0) < 2
  )
}

/**
 * Selects indices of `text` parts that stay visible outside a collapsed turn fold:
 * - the terminal (last) non-empty text part
 * - a text part immediately preceding an `ask_user` prompt
 * - a substantive earlier answer followed only by a short sign-off (thin reply)
 *
 * All other intermediate `text` parts between tool calls fold into the turn's WorkingSection.
 */
export function selectRetainedTextPartIndices(parts: readonly MessagePart[]): Set<number> {
  const retained = new Set<number>()

  // 1. Retain text immediately before an `ask_user` part (skipping thinking)
  for (let i = 0; i < parts.length; i += 1) {
    if (parts[i]?.type !== "ask_user") continue
    for (let cursor = i - 1; cursor >= 0; cursor -= 1) {
      const prev = parts[cursor]
      if (!prev || prev.type === "thinking") continue
      if (prev.type === "text" && prev.text.trim().length > 0) {
        retained.add(cursor)
      }
      break
    }
  }

  // 2. Find terminal non-empty text part
  let terminalIdx = -1
  for (let i = parts.length - 1; i >= 0; i -= 1) {
    const p = parts[i]
    if (p?.type === "text" && p.text.trim().length > 0) {
      terminalIdx = i
      break
    }
  }
  if (terminalIdx === -1) return retained
  retained.add(terminalIdx)

  // 3. If terminal text is a short sign-off ("Done!"), retain the substantive answer before it
  const terminalText = (parts[terminalIdx] as TextPart).text.trim()
  if (!isThinReply(terminalText)) return retained

  let housekeepingTools = 0
  for (let cursor = terminalIdx - 1; cursor >= 0; cursor -= 1) {
    const p = parts[cursor]
    if (!p || p.type === "thinking") continue
    if (p.type === "text") {
      const trimmed = p.text.trim()
      if (trimmed.length < MIN_ANSWER_LENGTH) continue
      if (trimmed.length >= terminalText.length * 1.5 && !isShortInterimNarration(trimmed)) {
        retained.add(cursor)
      }
      break
    }
    if (p.type === "tool_call" && HOUSEKEEPING_TOOL_RE.test(p.name)) {
      housekeepingTools += 1
      if (housekeepingTools <= MAX_HOUSEKEEPING_TOOLS) continue
    }
    break
  }

  return retained
}

export type AssistantSegment =
  | { kind: "work"; parts: WorkSectionPart[]; key: string }
  | { kind: "part"; part: Exclude<MessagePart, { type: "thinking" | "tool_call" }>; key: string }

/**
 * Group an assistant message's parts using T3 Code's turn-fold semantics:
 * - Intermediate `text` parts that appear between `thinking`/`tool_call` parts are folded
 *   into the SAME collapsible `work` segment instead of splitting it into multiple sections.
 * - The terminal `text` reply (and any retained text before `ask_user` or before a thin sign-off)
 *   stays visible outside the fold.
 * - Persistent interactive/display cards (`handoff_divider`, `plan`, `ask_user`, `research`,
 *   `html_render`) stay visible outside the fold at their chronological position.
 * - If a message has no `thinking` or `tool_call` parts at all, parts render as-is.
 */
export function groupAssistantParts(
  parts: readonly MessagePart[],
  options?: { isStreaming?: boolean }
): AssistantSegment[] {
  const hasWork = parts.some((p) => p.type === "thinking" || p.type === "tool_call")
  if (!hasWork) {
    return parts.map((part, idx) => ({
      kind: "part",
      part: part as Exclude<MessagePart, { type: "thinking" | "tool_call" }>,
      key: `${part.type}-${idx}`,
    }))
  }

  const isStreaming = options?.isStreaming ?? false
  const retainedTextIndices = selectRetainedTextPartIndices(parts)

  // While streaming, if the last non-empty text part still has work after it,
  // it's an intermediate message (the agent resumed calling tools), so fold it too.
  // Only keep a trailing text part visible if no work has appeared after it yet.
  let lastWorkIdx = -1
  for (let i = parts.length - 1; i >= 0; i -= 1) {
    const p = parts[i]
    if (p && (p.type === "thinking" || p.type === "tool_call")) {
      lastWorkIdx = i
      break
    }
  }

  // Also check: in a settled turn, if there is a terminal text part followed ONLY by
  // trailing tool calls, should the terminal text stay outside? Yes (retainedTextIndices has it).
  // In a streaming turn, if a text part has work after it, it is interim narration while tools run.
  const isRetainedOutside = (idx: number): boolean => {
    if (!retainedTextIndices.has(idx)) return false
    if (isStreaming && idx < lastWorkIdx) {
      // Still keep text right before ask_user visible
      for (let next = idx + 1; next < parts.length; next += 1) {
        const nextPart = parts[next]
        if (!nextPart || nextPart.type === "thinking") continue
        if (nextPart.type === "ask_user") return true
        break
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
      segments.push({
        kind: "work",
        parts: currentWork,
        key: `work-${workStartIdx}`,
      })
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
      if (!part.text.trim()) {
        // Ignore blank text chunks so they never split work groups
        return
      }
      if (!isRetainedOutside(idx)) {
        // Fold intermediate text message into the active/surrounding work section
        // (only if there is work before or after it in this turn — which hasWork guarantees)
        if (currentWork.length === 0) workStartIdx = idx
        currentWork.push(part)
        return
      }
    }

    // Persistent card or retained text reply: flush work before it
    flushWork()
    segments.push({
      kind: "part",
      part,
      key: `${part.type}-${idx}`,
    })
  })

  flushWork()
  return segments
}

export type ExpandedWorkChunk =
  | { kind: "tools"; parts: Array<ThinkingPart | ToolCallPart>; key: string }
  | { kind: "text"; part: TextPart; key: string }

/**
 * Inside an expanded WorkingSection that contains folded intermediate text messages,
 * split the chronological stream into contiguous tool/thinking groups interleaved with
 * the intermediate text parts — matching T3 Code's expanded TurnFold view.
 */
export function splitExpandedWorkParts(parts: readonly WorkSectionPart[]): ExpandedWorkChunk[] {
  const chunks: ExpandedWorkChunk[] = []
  let currentTools: Array<ThinkingPart | ToolCallPart> = []
  let toolsStartIdx = 0

  const flushTools = () => {
    if (currentTools.length > 0) {
      chunks.push({
        kind: "tools",
        parts: currentTools,
        key: `tools-${toolsStartIdx}`,
      })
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
