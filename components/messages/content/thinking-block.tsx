"use client"

import { useState } from "react"
import { ChevronRight, Lightbulb } from "lucide-react"
import { cn } from "@/lib/utils"
import { WorkLogDetails, WorkLogRow } from "@/components/messages/work-log"

interface ThinkingBlockProps {
  thinking: string
  isStreaming?: boolean
  thinkingDuration?: number
}

export function ThinkingBlock({
  thinking,
  isStreaming = false,
  thinkingDuration,
}: ThinkingBlockProps) {
  const [expanded, setExpanded] = useState(false)

  if (!thinking || !thinking.trim()) return null

  const durationSec =
    thinkingDuration && thinkingDuration > 0
      ? `${(thinkingDuration / 1000).toFixed(1)}s`
      : null

  const firstLine =
    thinking
      .split("\n")
      .map((l) => l.trim())
      .find(Boolean) || ""

  return (
    <div className="my-1.5">
      <WorkLogRow
        expanded={expanded}
        onClick={() => setExpanded((v) => !v)}
        icon={<Lightbulb className="h-3.5 w-3.5" />}
        label={
          <p className="flex min-w-0 w-full items-baseline gap-1.5 text-sm leading-relaxed">
            <span
              className={cn(
                "min-w-0 flex-1 truncate",
                isStreaming ? "live-tool-shine" : "text-secondary-label"
              )}
            >
              {expanded
                ? isStreaming
                  ? "Thinking"
                  : "Thought"
                : firstLine
                  ? `${isStreaming ? "Thinking" : "Thought"}: ${firstLine}`
                  : isStreaming
                    ? "Thinking..."
                    : "Thought"}
            </span>
          </p>
        }
        trailing={
          <>
            {durationSec ? (
              <span className="text-2xs tabular-nums text-muted-foreground/75">{durationSec}</span>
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
          <WorkLogDetails kind="prose" followLive={isStreaming}>
            <div className="whitespace-pre-wrap text-sm leading-relaxed text-foreground/80">
              {thinking}
            </div>
          </WorkLogDetails>
        )}
      </WorkLogRow>
    </div>
  )
}
