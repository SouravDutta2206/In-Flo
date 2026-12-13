"use client"

import { useEffect, useMemo, useRef, useState } from "react"
import { ChevronDown, ChevronRight } from "lucide-react"
import { cn } from "@/lib/utils"
import { useChat } from "@/features/chat/use-chat"
import { useActiveWorkspace } from "@/features/workspace/use-active-workspace"
import { getThreadPanelKey } from "@/features/workspace/panel/right-panel-store"
import { openWorkspaceFileResolved } from "@/features/workspace/external-editors/workspace-file-open"
import { WorkLogBlock, WorkLogList } from "@/features/chat/messages/activity/work-log"
import { MessageContent } from "@/features/chat/messages/rendering/message-content"

import {
  splitExpandedWorkParts,
  summarizeWorkParts,
  type ToolCallPart,
} from "@/features/chat/messages/activity/work-summary"
import type { WorkingSectionProps } from "@/features/chat/messages/activity/work-parts"
import { formatDurationCompact } from "@/features/chat/messages/activity/format-activity"
import { ThoughtWorkRow, ToolWorkRow } from "@/features/chat/messages/activity/work-rows-view"

import { PendingApprovalBanner } from "@/features/chat/messages/activity/pending-approval-view"
import { CollapsibleToolSubGroup } from "@/features/chat/messages/activity/tool-group-view"
import { LiveActivityPreview } from "@/features/chat/messages/activity/live-activity-view"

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
  const { activeSpace, currentThreadId, activeStartupStatus } = useChat((state) => ({
    activeSpace: state.activeSpace,
    currentThreadId: state.currentThread?.id,
    activeStartupStatus: state.activeStartupStatus,
  }))
  const { workspaceRoot } = useActiveWorkspace()
  const threadKey = getThreadPanelKey(currentThreadId, activeSpace)

  const visibleParts = useMemo(
    () =>
      parts.filter((p) => {
        if (p.type === "thinking" || p.type === "text") return p.text.trim().length > 0
        return true
      }),
    [parts]
  )

  const effectiveMessageStreaming = isMessageStreaming ?? isStreaming
  const hasRunningTool = visibleParts.some((p) => p.type === "tool_call" && p.status === "running")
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

  const onlyThinking = visibleParts.length > 0 && visibleParts.every((p) => p.type === "thinking")
  const hasFoldedText = useMemo(() => visibleParts.some((p) => p.type === "text"), [visibleParts])
  const expandedChunks = useMemo(
    () => (hasFoldedText ? splitExpandedWorkParts(visibleParts) : null),
    [hasFoldedText, visibleParts]
  )
  const { summary: summaryText } = useMemo(() => summarizeWorkParts(visibleParts), [visibleParts])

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
            <span className={cn("shrink-0", isActivelyWorking && "live-tool-shine")}>{headerLabel}</span>
            {!isActivelyWorking && summaryText && !onlyThinking ? (
              <span className="truncate text-xs text-muted-foreground/75">· {summaryText}</span>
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
                    <div key={chunk.key} className="px-1 py-0.5 text-sm text-foreground/90">
                      <MessageContent content={chunk.part.text} isUser={false} compact hideSourcesFooter />
                    </div>
                  )
                }
                if (chunk.parts.length === 1) {
                  const single = chunk.parts[0]!
                  return (
                    <WorkLogList key={chunk.key}>
                      {single.type === "thinking" ? (
                        <ThoughtWorkRow part={single} isLive={isStreaming && isLastChunk} />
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
                    <ThoughtWorkRow key={`think-${idx}`} part={part} isLive={isStreaming && isLastItem} />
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
