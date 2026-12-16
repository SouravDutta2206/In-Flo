import React, { memo, useMemo, useState } from "react"
import { Check, ChevronRight, Copy, FileCode2, Lightbulb } from "lucide-react"
import { cn } from "@/lib/utils"
import { WorkLogDetails, WorkLogRow } from "@/features/chat/messages/activity/work-log"
import { MessageContent } from "@/features/chat/messages/rendering/message-content"
import {
  classifyToolAction,
  extractCommandFromArgs,
  type ThinkingPart,
  type ToolCallPart,
} from "@/features/chat/messages/activity/work-summary"
import {
  computeDiffStats,
  firstMeaningfulLine,
  formatDurationCompact,
  formatToolActionLabel,
} from "@/features/chat/messages/activity/tool-labels"

import { getToolIcon } from "@/features/chat/messages/activity/activity-icons-view"

export const ThoughtWorkRow = memo(function ThoughtWorkRow({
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
        <p className="flex min-w-0 w-full items-baseline gap-1.5 text-[13px]">
          <span
            className={cn("min-w-0 flex-1 truncate", isLive ? "live-tool-shine" : "text-secondary-label")}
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
            <span className="text-2xs tabular-nums text-muted-foreground">{durationLabel}</span>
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

export const ToolWorkRow = memo(function ToolWorkRow({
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
  const diffLines = useMemo(
    () => (expanded && part.diff ? part.diff.split("\n") : null),
    [expanded, part.diff]
  )
  const durationLabel = part.durationMs ? formatDurationCompact(part.durationMs) : ""
  const cat = classifyToolAction(part)
  const commandText = extractCommandFromArgs(part.args)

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
        <p className="flex min-w-0 w-full items-baseline gap-1.5 text-[13px]">
          <span
            className={cn(
              "min-w-0 truncate",
              inProgress ? "live-tool-shine" : failed ? "text-error-foreground" : "text-secondary-label"
            )}
          >
            <span>{verb}</span>
            {target && !filePath ? (
              <span
                className={cn(
                  "ml-1.5",
                  cat === "command" ? "font-mono text-xs text-foreground/80" : "text-foreground/80"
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
            <span className="text-2xs tabular-nums text-muted-foreground">{durationLabel}</span>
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
        <WorkLogDetails kind={part.diff ? "compact-panel" : "panel"} followLive={inProgress}>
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
                  {copiedOutput ? <Check className="h-3 w-3 text-primary" /> : <Copy className="h-3 w-3" />}
                </button>
              </div>
              <pre className="p-2 text-[11.5px] leading-relaxed">
                {diffLines!.map((line, i) => {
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
              {cat === "command" && commandText ? (
                <div className="flex items-center justify-between gap-2 border-b border-border/45 pb-1.5">
                  <code className="truncate font-mono text-xs text-foreground">$ {commandText}</code>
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
