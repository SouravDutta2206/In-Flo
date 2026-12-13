"use client"

import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react"
import { ChevronDown, ChevronRight, Lightbulb } from "lucide-react"
import { cn } from "@/lib/utils"
import type { ApprovalDecision } from "@/shared/contracts/agents/configuration"
import type { AgentStartupPhase } from "@/shared/contracts/runs/status"
import { useChat } from "@/features/chat/use-chat"
import { getThreadPanelKey } from "@/features/workspace/panel/right-panel-store"
import { openWorkspaceFileResolved } from "@/features/workspace/external-editors/workspace-file-open"
import { ActivityShimmerOverlay, WorkLogBlock, WorkLogList } from "@/features/chat/messages/activity/work-log"
import { MessageContent } from "@/features/chat/messages/rendering/message-content"
import {
  splitExpandedWorkParts,
  summarizeWorkParts,
  type ThinkingPart,
  type ToolCallPart,
  type WorkSectionPart,
} from "@/features/chat/messages/activity/work-summary"
import {
  firstMeaningfulLine,
  formatDurationCompact,
  formatToolActionLabel,
} from "@/features/chat/messages/activity/tool-labels"
import { getToolIcon } from "@/features/chat/messages/activity/activity-icons-view"
import { ThoughtWorkRow, ToolWorkRow } from "@/features/chat/messages/activity/work-rows-view"
import { PendingApprovalBanner } from "@/features/chat/messages/activity/pending-approval-view"
import { CollapsibleToolSubGroup } from "@/features/chat/messages/activity/tool-group-view"

export interface WorkingSectionProps {
  parts: WorkSectionPart[]
  isStreaming: boolean
  isMessageStreaming?: boolean
  startedAt?: string
  totalDurationMs?: number
  onApprove?: (approvalId: string, decision: ApprovalDecision) => Promise<void>
}

const LiveActivityPreview = memo(function LiveActivityPreview({
  part,
}: {
  part: ThinkingPart | ToolCallPart
}) {
  const isToolRunning = part.type === "tool_call" && part.status === "running"
  const shouldShimmer = part.type === "thinking" || isToolRunning
  let rowContent: React.ReactNode
  if (part.type === "thinking") {
    rowContent = (
      <span className="flex min-w-0 items-center gap-2 text-sm text-secondary-label">
        <Lightbulb className="h-3.5 w-3.5 shrink-0 text-icon-muted" />
        <span className="truncate">{firstMeaningfulLine(part.text) || "Thinking..."}</span>
      </span>
    )
  } else {
    const { verb, target } = formatToolActionLabel(part, isToolRunning)
    rowContent = (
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
  }

  return (
    <div className="relative overflow-hidden py-0.5">
      {rowContent}
      {shouldShimmer ? <ActivityShimmerOverlay>{rowContent}</ActivityShimmerOverlay> : null}
    </div>
  )
})

const WorkingHeaderLabel = memo(function WorkingHeaderLabel({
  isActivelyWorking,
  startedAt,
  onlyThinking,
  hasVisibleParts,
  computedDurationMs,
  activeStartupStatus,
}: {
  isActivelyWorking: boolean
  startedAt?: string
  onlyThinking: boolean
  hasVisibleParts: boolean
  computedDurationMs: number
  activeStartupStatus: { phase: AgentStartupPhase; agentId: string; agentName: string } | null
}) {
  const fallbackOriginRef = useRef<number>(Date.now())
  const [elapsedSec, setElapsedSec] = useState<number>(() => {
    if (startedAt) {
      const diff = Date.now() - new Date(startedAt).getTime()
      if (Number.isFinite(diff) && diff > 0) return Math.floor(diff / 1000)
    }
    return 0
  })

  useEffect(() => {
    if (!isActivelyWorking) return
    const parsedStart = startedAt ? new Date(startedAt).getTime() : NaN
    const origin = Number.isFinite(parsedStart) ? parsedStart : fallbackOriginRef.current
    const tick = () => {
      const next = Math.floor(Math.max(0, Date.now() - origin) / 1000)
      setElapsedSec((prev) => (prev === next ? prev : next))
    }
    tick()
    const timer = window.setInterval(tick, 1000)
    return () => window.clearInterval(timer)
  }, [isActivelyWorking, startedAt])

  let label: string
  if (isActivelyWorking) {
    if (!hasVisibleParts && activeStartupStatus) {
      const phaseLabel =
        activeStartupStatus.phase === "resume"
          ? `Resuming ${activeStartupStatus.agentName} session`
          : `Starting ${activeStartupStatus.agentName}`
      label = elapsedSec >= 1 ? `${phaseLabel} · ${elapsedSec}s` : phaseLabel
    } else if (onlyThinking && hasVisibleParts) {
      label = elapsedSec >= 1 ? `Thinking for ${elapsedSec}s` : "Thinking"
    } else {
      label = elapsedSec >= 1 ? `Working for ${elapsedSec}s` : "Working"
    }
  } else {
    const dur = formatDurationCompact(computedDurationMs)
    label = onlyThinking ? (dur ? `Thought for ${dur}` : "Thought") : dur ? `Worked for ${dur}` : "Worked"
  }

  return <span className={cn("shrink-0", isActivelyWorking && "live-tool-shine")}>{label}</span>
})

export const WorkingSection = memo(function WorkingSection({
  parts,
  isStreaming,
  isMessageStreaming,
  startedAt,
  totalDurationMs,
  onApprove,
}: WorkingSectionProps) {
  const {
    activeSpace,
    currentThreadId,
    threadWorkspacePath,
    threadProjectId,
    projects,
    defaultWorkspace,
    activeStartupStatus,
  } = useChat((state) => ({
    activeSpace: state.activeSpace,
    currentThreadId: state.currentThread?.id,
    threadWorkspacePath: state.currentThread?.workspacePath,
    threadProjectId: state.currentThread?.projectId,
    projects: state.projects,
    defaultWorkspace: state.settings.defaultWorkspace,
    activeStartupStatus: state.activeStartupStatus,
  }))
  const threadKey = getThreadPanelKey(currentThreadId, activeSpace)
  const workspaceRoot = useMemo(() => {
    if (activeSpace !== "code") return null
    if (threadWorkspacePath) return threadWorkspacePath
    if (threadProjectId) {
      const found = projects.find((p) => p.id === threadProjectId)
      if (found) return found.rootPath
    }
    return projects[0]?.rootPath || defaultWorkspace || null
  }, [activeSpace, threadWorkspacePath, threadProjectId, projects, defaultWorkspace])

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
  const [expanded, setExpanded] = useState(false)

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

  const computedDurationMs = useMemo(() => {
    if (isActivelyWorking) return 0
    let sum = 0
    for (const p of visibleParts) {
      if (p.type !== "text" && p.durationMs && p.durationMs > 0) sum += p.durationMs
    }
    if (sum > 0) return sum
    return totalDurationMs && totalDurationMs > 0 ? totalDurationMs : 0
  }, [isActivelyWorking, visibleParts, totalDurationMs])

  const onlyThinking = visibleParts.length > 0 && visibleParts.every((p) => p.type === "thinking")
  const hasFoldedText = useMemo(
    () => (expanded ? visibleParts.some((p) => p.type === "text") : false),
    [expanded, visibleParts]
  )
  const expandedChunks = useMemo(
    () => (expanded && hasFoldedText ? splitExpandedWorkParts(visibleParts) : null),
    [expanded, hasFoldedText, visibleParts]
  )
  const summaryText = useMemo(
    () => (isActivelyWorking || onlyThinking ? "" : summarizeWorkParts(visibleParts).summary),
    [isActivelyWorking, onlyThinking, visibleParts]
  )

  const latestLivePart = useMemo(() => {
    if (!isActivelyWorking || expanded) return null
    for (let i = visibleParts.length - 1; i >= 0; i -= 1) {
      const p = visibleParts[i]
      if (p && p.type !== "text") return p
    }
    return null
  }, [isActivelyWorking, expanded, visibleParts])

  const handleOpenFile = useCallback(
    (filePath: string) => {
      if (activeSpace !== "code") return
      void openWorkspaceFileResolved({
        threadKey,
        workspaceRoot,
        rawPath: filePath,
      })
    },
    [activeSpace, threadKey, workspaceRoot]
  )

  if (visibleParts.length === 0 && !isActivelyWorking) {
    return null
  }

  return (
    <div className="mb-1.5" data-working-section="">
      <div className="border-b border-border/60 pb-2 pt-0.5">
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            aria-expanded={expanded}
            onClick={() => setExpanded((v) => !v)}
            className="flex min-w-0 cursor-pointer select-none items-center gap-1 rounded-md px-1 py-0.5 text-sm leading-relaxed text-muted-foreground tabular-nums transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70"
          >
            <WorkingHeaderLabel
              isActivelyWorking={isActivelyWorking}
              startedAt={startedAt}
              onlyThinking={onlyThinking}
              hasVisibleParts={visibleParts.length > 0}
              computedDurationMs={computedDurationMs}
              activeStartupStatus={isActivelyWorking ? activeStartupStatus : null}
            />
            {summaryText ? (
              <span className="truncate text-xs text-muted-foreground/75">· {summaryText}</span>
            ) : null}
            {expanded ? (
              <ChevronDown className="h-3.5 w-3.5 shrink-0" />
            ) : (
              <ChevronRight className="h-3.5 w-3.5 shrink-0" />
            )}
          </button>
        </div>

        {latestLivePart ? (
          <div className="mt-1 px-1">
            <LiveActivityPreview part={latestLivePart} />
          </div>
        ) : null}
      </div>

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

      {pendingApprovals.length > 0 && onApprove && (
        <div className="mt-2 space-y-2">
          {pendingApprovals.map((part) => (
            <PendingApprovalBanner key={part.callId} part={part} onApprove={onApprove} />
          ))}
        </div>
      )}
    </div>
  )
})
