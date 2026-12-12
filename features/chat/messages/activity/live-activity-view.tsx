import { Lightbulb } from "lucide-react"
import { ActivityShimmerOverlay } from "@/features/chat/messages/activity/work-log"
import { type ThinkingPart, type ToolCallPart } from "@/features/chat/messages/activity/work-summary"
import { formatToolActionLabel } from "@/features/chat/messages/activity/tool-labels"
import { getToolIcon } from "@/features/chat/messages/activity/activity-icons-view"
import { firstMeaningfulLine } from "@/features/chat/messages/activity/format-activity"

export function LiveActivityPreview({ part }: { part: ThinkingPart | ToolCallPart }) {
  const isToolRunning = part.type === "tool_call" && part.status === "running"
  const shouldShimmer = part.type === "thinking" || isToolRunning
  const rowContent =
    part.type === "thinking" ? (
      <span className="flex min-w-0 items-center gap-2 text-sm text-secondary-label">
        <Lightbulb className="h-3.5 w-3.5 shrink-0 text-icon-muted" />
        <span className="truncate">{firstMeaningfulLine(part.text) || "Thinking..."}</span>
      </span>
    ) : (
      (() => {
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
    )

  return (
    <div className="relative overflow-hidden py-0.5">
      {rowContent}
      {shouldShimmer ? <ActivityShimmerOverlay>{rowContent}</ActivityShimmerOverlay> : null}
    </div>
  )
}
