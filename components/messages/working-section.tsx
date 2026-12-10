"use client"

import React, { memo, useEffect, useMemo, useRef, useState } from "react"
import {
  AlertCircle,
  BookOpen,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  FileCode2,
  FilePen,
  FileText,
  FolderOpen,
  Globe,
  Lightbulb,
  Loader2,
  Search,
  ShieldAlert,
  Terminal,
  Wrench,
  X,
} from "lucide-react"
import type { ApprovalDecision, MessagePart } from "@/types/agent"
import { cn } from "@/lib/utils"
import { useChat } from "@/context/chat-context"
import { useActiveWorkspace } from "@/hooks/use-active-workspace"
import { getThreadPanelKey } from "@/lib/right-panel-store"
import { openWorkspaceFileResolved } from "@/lib/workspace-file-open"
import {
  ActivityShimmerOverlay,
  WorkLogBlock,
  WorkLogDetails,
  WorkLogList,
  WorkLogRow,
} from "@/components/messages/work-log"
import { MessageContent } from "@/components/messages/content/message-content"
import { FileEntryIcon } from "@/components/right-panel/files/file-entry-icon"

import {
  classifyToolAction,
  extractFilePathFromArgs,
  splitExpandedWorkParts,
  summarizeWorkParts,
  type ThinkingPart,
  type ToolCallPart,
  type ToolGroupAction,
  type WorkSectionPart,
} from "@/lib/work-summary"

export type WorkPart = WorkSectionPart

interface WorkingSectionProps {
  parts: WorkSectionPart[]
  isStreaming: boolean
  isMessageStreaming?: boolean
  startedAt?: string
  totalDurationMs?: number
  onApprove?: (approvalId: string, decision: ApprovalDecision) => Promise<void>
}

function getBasename(filePath: string): string {
  const parts = filePath.replace(/\\/g, "/").split("/").filter(Boolean)
  return parts[parts.length - 1] || filePath
}

function computeDiffStats(diff?: string): { added: number; removed: number } | null {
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

function formatToolActionLabel(part: ToolCallPart, inProgress: boolean): {
  verb: string
  target: string
  filePath: string | null
} {
  const cat = classifyToolAction(part.name)
  const filePath = extractFilePathFromArgs(part.args || {})
  const failed = part.status === "error" || part.status === "denied"

  if (cat === "read") {
    const verb = inProgress ? "Reading" : failed ? "Failed to read" : "Read"
    return { verb, target: filePath ? getBasename(filePath) : part.name, filePath }
  }
  if (cat === "edit") {
    const isWrite = part.name.toLowerCase().includes("write") || part.name.toLowerCase().includes("create")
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
    const cmd =
      typeof part.args?.command === "string"
        ? part.args.command
        : typeof part.args?.cmd === "string"
          ? part.args.cmd
          : ""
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

function getSummaryKindIcon(kind: ToolGroupAction | "reasoning" | "mixed", hasFailure: boolean): React.ReactNode {
  if (hasFailure) {
    return <AlertCircle className="h-3.5 w-3.5 text-tool-error-icon" />
  }
  switch (kind) {
    case "reasoning":
      return <Lightbulb className="h-3.5 w-3.5" />
    case "read":
      return <FileText className="h-3.5 w-3.5" />
    case "edit":
      return <FilePen className="h-3.5 w-3.5" />
    case "command":
      return <Terminal className="h-3.5 w-3.5" />
    case "code-search":
      return <Search className="h-3.5 w-3.5" />
    case "file-search":
      return <FolderOpen className="h-3.5 w-3.5" />
    case "web-search":
    case "browser":
      return <Globe className="h-3.5 w-3.5" />
    case "docs":
      return <BookOpen className="h-3.5 w-3.5" />
    default:
      return <Wrench className="h-3.5 w-3.5" />
  }
}

function getToolIcon(part: ToolCallPart, isRunning: boolean): React.ReactNode {
  if (isRunning) {
    return <Loader2 className="h-3.5 w-3.5 animate-spin text-icon-muted" />
  }
  if (part.status === "error" || part.status === "denied") {
    return <AlertCircle className="h-3.5 w-3.5 text-tool-error-icon" />
  }
  const cat = classifyToolAction(part.name)
  const filePath = extractFilePathFromArgs(part.args || {})
  if ((cat === "read" || cat === "edit") && filePath) {
    return <FileEntryIcon pathValue={filePath} kind="file" className="h-3.5 w-3.5 shrink-0" />
  }
  return getSummaryKindIcon(cat, false)
}

function formatDurationCompact(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return ""
  const sec = ms / 1000
  if (sec < 1) return `${Math.round(ms)}ms`
  if (sec < 60) return `${sec < 10 ? sec.toFixed(1) : Math.round(sec)}s`
  const mins = Math.floor(sec / 60)
  const rem = Math.round(sec % 60)
  return rem > 0 ? `${mins}m ${rem}s` : `${mins}m`
}

function firstMeaningfulLine(text: string): string {
  for (const rawLine of text.split("\n")) {
    const cleaned = rawLine.replace(/^#+\s*/, "").replace(/^[-*]\s+/, "").trim()
    if (cleaned) return cleaned
  }
  return ""
}

const ThoughtWorkRow = memo(function ThoughtWorkRow({
  part,
  isLive,
}: {
  part: ThinkingPart
  isLive: boolean
}) {
  const [expanded, setExpanded] = useState(false)
  const trimmed = part.text.trim()
  if (!trimmed) return null

  const preview = firstMeaningfulLine(trimmed)
  const durationLabel = part.durationMs ? formatDurationCompact(part.durationMs) : ""

  return (
    <WorkLogRow
      expanded={expanded}
      onClick={() => setExpanded((v) => !v)}
      icon={<Lightbulb className={cn("h-3.5 w-3.5", isLive && "text-foreground/80")} />}
      label={
        <p className="flex min-w-0 w-full items-baseline gap-1.5 text-sm leading-relaxed">
          <span
            className={cn(
              "min-w-0 flex-1 truncate",
              isLive ? "live-tool-shine" : "text-secondary-label"
            )}
          >
            {expanded
              ? isLive
                ? "Thinking"
                : "Thought"
              : preview
                ? `${isLive ? "Thinking" : "Thought"}: ${preview}`
                : isLive
                  ? "Thinking..."
                  : "Thought"}
          </span>
        </p>
      }
      trailing={
        <>
          {durationLabel ? (
            <span className="text-2xs tabular-nums text-muted-foreground/75">{durationLabel}</span>
          ) : null}
          <span className="flex h-4 w-4 shrink-0 items-center justify-center" aria-hidden="true">
            <ChevronRight
              className={cn(
                "h-3 w-3 text-icon-muted opacity-70 transition-transform duration-200",
                expanded && "rotate-90"
              )}
            />
          </span>
        </>
      }
    >
      {expanded && (
        <WorkLogDetails kind="prose" followLive={isLive}>
          <MessageContent content={trimmed} isUser={false} compact hideSourcesFooter />
        </WorkLogDetails>
      )}
    </WorkLogRow>
  )
})

const ToolWorkRow = memo(function ToolWorkRow({
  part,
  isLive,
  isMessageStreaming,
  onOpenFile,
}: {
  part: ToolCallPart
  isLive: boolean
  isMessageStreaming: boolean
  onOpenFile: (path: string) => void
}) {
  const [expanded, setExpanded] = useState(false)
  const [copiedOutput, setCopiedOutput] = useState(false)

  const inProgress = isLive || (isMessageStreaming && part.status === "running")
  const failed = part.status === "error" || part.status === "denied"
  const { verb, target, filePath } = formatToolActionLabel(part, inProgress)
  const diffStats = useMemo(() => computeDiffStats(part.diff), [part.diff])
  const durationLabel = part.durationMs ? formatDurationCompact(part.durationMs) : ""
  const cat = classifyToolAction(part.name)

  const hasExpandableDetail = Boolean(
    part.diff ||
      (part.output && part.output.trim().length > 0) ||
      (part.args && Object.keys(part.args).length > 0)
  )

  const handleCopyOutput = async (e: React.MouseEvent) => {
    e.stopPropagation()
    const payload = part.output || part.diff || JSON.stringify(part.args, null, 2)
    if (!payload || !navigator.clipboard) return
    try {
      await navigator.clipboard.writeText(payload)
      setCopiedOutput(true)
      setTimeout(() => setCopiedOutput(false), 1400)
    } catch {
      // Ignore
    }
  }

  return (
    <WorkLogRow
      data-work-entry-id={part.callId}
      expanded={expanded}
      onClick={hasExpandableDetail ? () => setExpanded((v) => !v) : undefined}
      icon={getToolIcon(part, inProgress)}
      label={
        <p className="flex min-w-0 w-full items-baseline gap-1.5 text-sm leading-relaxed">
          <span
            className={cn(
              "min-w-0 truncate",
              inProgress
                ? "live-tool-shine"
                : failed
                  ? "text-error-foreground"
                  : "text-secondary-label"
            )}
          >
            <span>{verb}</span>
            {target && !filePath ? (
              <span
                className={cn(
                  "ml-1.5",
                  cat === "command"
                    ? "font-mono text-xs text-foreground/80"
                    : "text-foreground/80"
                )}
              >
                {target}
              </span>
            ) : null}
          </span>

          {filePath ? (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation()
                onOpenFile(filePath)
              }}
              title={`Open ${filePath}`}
              className="min-w-0 truncate rounded px-1 font-mono text-xs text-foreground/85 underline-offset-2 hover:bg-accent hover:text-foreground hover:underline"
            >
              {target}
            </button>
          ) : null}

          {diffStats ? (
            <span className="inline-flex shrink-0 items-center gap-1 font-mono text-2xs tabular-nums">
              {diffStats.added > 0 && (
                <span className="text-diff-addition-foreground">+{diffStats.added}</span>
              )}
              {diffStats.removed > 0 && (
                <span className="text-diff-deletion-foreground">-{diffStats.removed}</span>
              )}
            </span>
          ) : null}
        </p>
      }
      trailing={
        <>
          {durationLabel ? (
            <span className="text-2xs tabular-nums text-muted-foreground/75">{durationLabel}</span>
          ) : null}
          {hasExpandableDetail ? (
            <span className="flex h-4 w-4 shrink-0 items-center justify-center" aria-hidden="true">
              <ChevronRight
                className={cn(
                  "h-3 w-3 text-icon-muted opacity-70 transition-transform duration-200",
                  expanded && "rotate-90"
                )}
              />
            </span>
          ) : null}
        </>
      }
    >
      {expanded && hasExpandableDetail && (
        <WorkLogDetails
          kind={part.diff ? "compact-panel" : "panel"}
          followLive={inProgress}
        >
          {/* Diff view (T3 Code compact diff preview) */}
          {part.diff ? (
            <div className="max-h-72 overflow-auto font-mono text-xs leading-relaxed">
              <div className="flex items-center justify-between border-b border-border/50 bg-muted/40 px-2.5 py-1 text-2xs text-muted-foreground">
                <span className="flex items-center gap-1.5 truncate">
                  <FileCode2 className="h-3 w-3 shrink-0" />
                  <span className="truncate">{filePath || "Changes"}</span>
                </span>
                <button
                  type="button"
                  onClick={(e) => void handleCopyOutput(e)}
                  className="inline-flex h-5 items-center gap-1 rounded px-1.5 hover:bg-accent hover:text-foreground"
                >
                  {copiedOutput ? (
                    <Check className="h-3 w-3 text-primary" />
                  ) : (
                    <Copy className="h-3 w-3" />
                  )}
                </button>
              </div>
              <pre className="p-2 text-[11.5px] leading-relaxed">
                {part.diff.split("\n").map((line, i) => {
                  const isAdd = line.startsWith("+") && !line.startsWith("+++")
                  const isDel = line.startsWith("-") && !line.startsWith("---")
                  const isHunk = line.startsWith("@@")
                  return (
                    <div
                      key={i}
                      className={cn(
                        "px-1.5 whitespace-pre-wrap break-all",
                        isAdd && "bg-diff-addition/12 text-diff-addition-foreground",
                        isDel && "bg-diff-deletion/12 text-diff-deletion-foreground",
                        isHunk && "text-info-foreground/80",
                        !isAdd && !isDel && !isHunk && "text-secondary-label"
                      )}
                    >
                      {line || " "}
                    </div>
                  )
                })}
              </pre>
            </div>
          ) : (
            <div className="space-y-2">
              {/* Show command or args header if helpful */}
              {cat === "command" && typeof part.args?.command === "string" ? (
                <div className="flex items-center justify-between gap-2 border-b border-border/45 pb-1.5">
                  <code className="truncate font-mono text-xs text-foreground">
                    $ {part.args.command}
                  </code>
                  {part.output ? (
                    <button
                      type="button"
                      onClick={(e) => void handleCopyOutput(e)}
                      title="Copy output"
                      className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded text-muted-foreground hover:bg-accent hover:text-foreground"
                    >
                      {copiedOutput ? (
                        <Check className="h-3 w-3 text-primary" />
                      ) : (
                        <Copy className="h-3 w-3" />
                      )}
                    </button>
                  ) : null}
                </div>
              ) : null}

              {/* Tool output */}
              {part.output ? (
                <pre
                  className={cn(
                    "max-h-72 overflow-auto whitespace-pre-wrap break-words font-mono text-xs leading-relaxed select-text",
                    failed ? "text-error-foreground" : "text-secondary-label"
                  )}
                >
                  {part.output}
                </pre>
              ) : part.args && Object.keys(part.args).length > 0 ? (
                <pre className="max-h-52 overflow-auto whitespace-pre-wrap break-words font-mono text-xs leading-relaxed text-secondary-label select-text">
                  {JSON.stringify(part.args, null, 2)}
                </pre>
              ) : (
                <div className="text-xs italic text-muted-foreground">No output.</div>
              )}
            </div>
          )}
        </WorkLogDetails>
      )}
    </WorkLogRow>
  )
})

function PendingApprovalBanner({
  part,
  onApprove,
}: {
  part: ToolCallPart
  onApprove: (approvalId: string, decision: ApprovalDecision) => Promise<void>
}) {
  const [submitting, setSubmitting] = useState(false)
  const { verb, target } = formatToolActionLabel(part, false)

  const handleDecision = async (decision: ApprovalDecision) => {
    if (!part.approvalId || submitting) return
    setSubmitting(true)
    try {
      await onApprove(part.approvalId, decision)
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <div className="my-2 rounded-xl border border-warning/40 bg-warning/8 p-3 text-sm">
      <div className="flex items-start gap-2.5">
        <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0 text-warning-foreground" />
        <div className="min-w-0 flex-1 space-y-2">
          <div className="flex flex-wrap items-baseline gap-1.5">
            <span className="font-medium text-foreground">Approval required</span>
            <span className="text-xs text-muted-foreground">
              {verb} {target}
            </span>
          </div>

          {part.args && Object.keys(part.args).length > 0 && (
            <pre className="max-h-36 overflow-auto rounded-md border border-border/60 bg-background/80 p-2 font-mono text-xs text-foreground/90 whitespace-pre-wrap break-words">
              {typeof part.args.command === "string"
                ? part.args.command
                : JSON.stringify(part.args, null, 2)}
            </pre>
          )}

          <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
            <button
              type="button"
              disabled={submitting}
              onClick={() => void handleDecision("allow")}
              className="inline-flex h-7 items-center gap-1 rounded-md bg-primary px-2.5 text-xs font-medium text-primary-foreground transition-colors hover:bg-primary/90 disabled:opacity-50"
            >
              <Check className="h-3.5 w-3.5" />
              Allow Once
            </button>
            <button
              type="button"
              disabled={submitting}
              onClick={() => void handleDecision("allow-thread")}
              className="inline-flex h-7 items-center gap-1 rounded-md border border-border bg-card px-2.5 text-xs font-medium text-foreground transition-colors hover:bg-accent disabled:opacity-50"
            >
              Allow for Thread
            </button>
            <button
              type="button"
              disabled={submitting}
              onClick={() => void handleDecision("deny")}
              className="inline-flex h-7 items-center gap-1 rounded-md border border-destructive/40 bg-destructive/10 px-2.5 text-xs font-medium text-error-foreground transition-colors hover:bg-destructive/20 disabled:opacity-50"
            >
              <X className="h-3.5 w-3.5" />
              Deny
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}

/**
 * T3 Code WorkingSection:
 * Houses all consecutive `thinking` and `tool_call` steps into T3 Code's unified
 * `Working for Xs` (live) / `Worked for Xs` (completed collapsible fold) experience.
 */
export function WorkingSection({
  parts,
  isStreaming,
  isMessageStreaming,
  startedAt,
  totalDurationMs,
  onApprove,
}: WorkingSectionProps) {
  const { activeSpace, currentThread, activeStartupStatus } = useChat()
  const { workspaceRoot } = useActiveWorkspace()
  const threadKey = getThreadPanelKey(currentThread?.id, activeSpace)

  const visibleParts = useMemo(
    () =>
      parts.filter((p) => {
        if (p.type === "thinking" || p.type === "text") return p.text.trim().length > 0
        return true
      }),
    [parts]
  )

  const effectiveMessageStreaming = isMessageStreaming ?? isStreaming
  const hasRunningTool = visibleParts.some(
    (p) => p.type === "tool_call" && p.status === "running"
  )
  const isActivelyWorking = isStreaming || (effectiveMessageStreaming && hasRunningTool)

  // Default: collapsed when finished (T3 Code turn-fold), expanded only if user clicks
  const [expanded, setExpanded] = useState(false)

  // Live elapsed timer while actively working
  const fallbackOriginRef = useRef<number>(Date.now())
  const [elapsedMs, setElapsedMs] = useState<number>(() => {
    if (startedAt) {
      const diff = Date.now() - new Date(startedAt).getTime()
      if (Number.isFinite(diff) && diff > 0) return diff
    }
    return 0
  })

  useEffect(() => {
    if (!isActivelyWorking) return
    const parsedStart = startedAt ? new Date(startedAt).getTime() : NaN
    const origin = Number.isFinite(parsedStart) ? parsedStart : fallbackOriginRef.current
    const tick = () => {
      setElapsedMs(Math.max(0, Date.now() - origin))
    }
    tick()
    const timer = window.setInterval(tick, 1000)
    return () => window.clearInterval(timer)
  }, [isActivelyWorking, startedAt])

  const pendingApprovals = useMemo(
    () =>
      effectiveMessageStreaming
        ? visibleParts.filter(
            (p): p is ToolCallPart =>
              p.type === "tool_call" && p.status === "awaiting_approval" && Boolean(p.approvalId)
          )
        : [],
    [effectiveMessageStreaming, visibleParts]
  )

  // Compute aggregate duration from parts or fallback to turn duration
  const computedDurationMs = useMemo(() => {
    let sum = 0
    for (const p of visibleParts) {
      if (p.type !== "text" && p.durationMs && p.durationMs > 0) sum += p.durationMs
    }
    if (sum > 0) return sum
    if (totalDurationMs && totalDurationMs > 0) return totalDurationMs
    return 0
  }, [visibleParts, totalDurationMs])

  const onlyThinking =
    visibleParts.length > 0 && visibleParts.every((p) => p.type === "thinking")
  const hasFoldedText = useMemo(
    () => visibleParts.some((p) => p.type === "text"),
    [visibleParts]
  )
  const expandedChunks = useMemo(
    () => (hasFoldedText ? splitExpandedWorkParts(visibleParts) : null),
    [hasFoldedText, visibleParts]
  )
  const { summary: summaryText } = useMemo(
    () => summarizeWorkParts(visibleParts),
    [visibleParts]
  )

  // Header label matching T3 Code ("Starting {Agent}" / "Resuming {Agent} session" / "Working for Xs" / "Worked for Xs")
  const headerLabel = useMemo(() => {
    if (isActivelyWorking) {
      const sec = Math.floor(elapsedMs / 1000)
      if (visibleParts.length === 0 && activeStartupStatus) {
        const phaseLabel =
          activeStartupStatus.phase === "resume"
            ? `Resuming ${activeStartupStatus.agentName} session`
            : `Starting ${activeStartupStatus.agentName}`
        return sec >= 1 ? `${phaseLabel} · ${sec}s` : phaseLabel
      }
      if (onlyThinking && visibleParts.length > 0) {
        return sec >= 1 ? `Thinking for ${sec}s` : "Thinking"
      }
      return sec >= 1 ? `Working for ${sec}s` : "Working"
    }
    const dur = formatDurationCompact(computedDurationMs)
    if (onlyThinking) {
      return dur ? `Thought for ${dur}` : "Thought"
    }
    return dur ? `Worked for ${dur}` : "Worked"
  }, [
    isActivelyWorking,
    elapsedMs,
    onlyThinking,
    visibleParts.length,
    computedDurationMs,
    activeStartupStatus,
  ])

  // Latest active tool/thought item for the compact live shimmer line when collapsed during streaming
  const latestLivePart = useMemo(() => {
    for (let i = visibleParts.length - 1; i >= 0; i -= 1) {
      const p = visibleParts[i]
      if (p && p.type !== "text") return p
    }
    return null
  }, [visibleParts])

  const handleOpenFile = (filePath: string) => {
    if (activeSpace !== "code") return
    void openWorkspaceFileResolved({
      threadKey,
      workspaceRoot,
      rawPath: filePath,
    })
  }

  if (visibleParts.length === 0 && !isActivelyWorking) {
    return null
  }

  return (
    <div className="mb-1.5" data-working-section="">
      {/* T3 Code TurnFold / WorkingTimelineRow Header */}
      <div className="border-b border-border/60 pb-2 pt-0.5">
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            aria-expanded={expanded}
            onClick={() => setExpanded((v) => !v)}
            className="flex min-w-0 cursor-pointer select-none items-center gap-1 rounded-md px-1 py-0.5 text-sm leading-relaxed text-muted-foreground tabular-nums transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70"
          >
            <span className={cn("shrink-0", isActivelyWorking && "live-tool-shine")}>
              {headerLabel}
            </span>
            {!isActivelyWorking && summaryText && !onlyThinking ? (
              <span className="truncate text-xs text-muted-foreground/75">
                · {summaryText}
              </span>
            ) : null}
            {expanded ? (
              <ChevronDown className="h-3.5 w-3.5 shrink-0" />
            ) : (
              <ChevronRight className="h-3.5 w-3.5 shrink-0" />
            )}
          </button>
        </div>

        {/* While actively working & collapsed: show live single-line activity row with shimmer */}
        {isActivelyWorking && !expanded && latestLivePart ? (
          <div className="mt-1 px-1">
            <LiveActivityPreview part={latestLivePart} />
          </div>
        ) : null}
      </div>

      {/* Expanded WorkLog list housing thoughts, tool calls, and any folded intermediate text */}
      {expanded && visibleParts.length > 0 && (
        <WorkLogBlock layout="group-content">
          {expandedChunks ? (
            <div className="space-y-2">
              {expandedChunks.map((chunk, chunkIdx) => {
                const isLastChunk = chunkIdx === expandedChunks.length - 1
                if (chunk.kind === "text") {
                  return (
                    <div
                      key={chunk.key}
                      className="px-1 py-0.5 text-sm text-foreground/90"
                    >
                      <MessageContent
                        content={chunk.part.text}
                        isUser={false}
                        compact
                        hideSourcesFooter
                      />
                    </div>
                  )
                }
                if (chunk.parts.length === 1) {
                  const single = chunk.parts[0]!
                  return (
                    <WorkLogList key={chunk.key}>
                      {single.type === "thinking" ? (
                        <ThoughtWorkRow
                          part={single}
                          isLive={isStreaming && isLastChunk}
                        />
                      ) : (
                        <ToolWorkRow
                          part={single}
                          isLive={isActivelyWorking && isLastChunk && single.status === "running"}
                          isMessageStreaming={effectiveMessageStreaming}
                          onOpenFile={handleOpenFile}
                        />
                      )}
                    </WorkLogList>
                  )
                }
                return (
                  <CollapsibleToolSubGroup
                    key={chunk.key}
                    parts={chunk.parts}
                    isStreaming={isStreaming && isLastChunk}
                    isActivelyWorking={isActivelyWorking && isLastChunk}
                    isMessageStreaming={effectiveMessageStreaming}
                    onOpenFile={handleOpenFile}
                  />
                )
              })}
            </div>
          ) : (
            <WorkLogList>
              {visibleParts.map((part, idx) => {
                const isLastItem = idx === visibleParts.length - 1
                if (part.type === "thinking") {
                  return (
                    <ThoughtWorkRow
                      key={`think-${idx}`}
                      part={part}
                      isLive={isStreaming && isLastItem}
                    />
                  )
                }
                if (part.type === "tool_call") {
                  return (
                    <ToolWorkRow
                      key={`tool-${part.callId}-${idx}`}
                      part={part}
                      isLive={isActivelyWorking && isLastItem && part.status === "running"}
                      isMessageStreaming={effectiveMessageStreaming}
                      onOpenFile={handleOpenFile}
                    />
                  )
                }
                return null
              })}
            </WorkLogList>
          )}
        </WorkLogBlock>
      )}

      {/* Pending approvals always surface visibly outside collapsed fold */}
      {pendingApprovals.length > 0 && onApprove && (
        <div className="mt-2 space-y-2">
          {pendingApprovals.map((part) => (
            <PendingApprovalBanner key={part.callId} part={part} onApprove={onApprove} />
          ))}
        </div>
      )}
    </div>
  )
}

function CollapsibleToolSubGroup({
  parts,
  isStreaming,
  isActivelyWorking,
  isMessageStreaming,
  onOpenFile,
}: {
  parts: Array<ThinkingPart | ToolCallPart>
  isStreaming: boolean
  isActivelyWorking: boolean
  isMessageStreaming: boolean
  onOpenFile: (path: string) => void
}) {
  const [open, setOpen] = useState(false)
  const { summary, summaryKind } = useMemo(
    () => summarizeWorkParts(parts),
    [parts]
  )

  return (
    <div className="min-w-0">
      <WorkLogRow
        expanded={open}
        onClick={() => setOpen((v) => !v)}
        icon={getSummaryKindIcon(summaryKind, false)}
        label={
          <p className="flex min-w-0 w-full items-baseline gap-1.5 text-sm leading-relaxed">
            <span className="min-w-0 truncate text-secondary-label">
              {summary || "Activity"}
            </span>
          </p>
        }
        trailing={
          <span className="flex h-4 w-4 shrink-0 items-center justify-center" aria-hidden="true">
            <ChevronRight
              className={cn(
                "h-3 w-3 text-icon-muted opacity-70 transition-transform duration-200",
                open && "rotate-90"
              )}
            />
          </span>
        }
      />
      {open && (
        <WorkLogList className="mt-1">
          {parts.map((part, idx) => {
            const isLastItem = idx === parts.length - 1
            if (part.type === "thinking") {
              return (
                <ThoughtWorkRow
                  key={`sub-think-${idx}`}
                  part={part}
                  isLive={isStreaming && isLastItem}
                />
              )
            }
            return (
              <ToolWorkRow
                key={`sub-tool-${part.callId}-${idx}`}
                part={part}
                isLive={isActivelyWorking && isLastItem && part.status === "running"}
                isMessageStreaming={isMessageStreaming}
                onOpenFile={onOpenFile}
              />
            )
          })}
        </WorkLogList>
      )}
    </div>
  )
}

function LiveActivityPreview({ part }: { part: ThinkingPart | ToolCallPart }) {
  const isToolRunning = part.type === "tool_call" && part.status === "running"
  const shouldShimmer = part.type === "thinking" || isToolRunning
  const rowContent =
    part.type === "thinking" ? (
      <span className="flex min-w-0 items-center gap-2 text-sm text-secondary-label">
        <Lightbulb className="h-3.5 w-3.5 shrink-0 text-icon-muted" />
        <span className="truncate">
          {firstMeaningfulLine(part.text) || "Thinking..."}
        </span>
      </span>
    ) : (() => {
        const { verb, target } = formatToolActionLabel(part, isToolRunning)
        return (
          <span className="flex min-w-0 items-center gap-2 text-sm text-secondary-label">
            <span className="flex h-3.5 w-3.5 shrink-0 items-center justify-center text-icon-muted">
              {getToolIcon(part, isToolRunning)}
            </span>
            <span className="truncate">
              {verb}
              {target ? ` ${target}` : ""}
            </span>
          </span>
        )
      })()

  return (
    <div className="relative overflow-hidden py-0.5">
      {rowContent}
      {shouldShimmer ? <ActivityShimmerOverlay>{rowContent}</ActivityShimmerOverlay> : null}
    </div>
  )
}
