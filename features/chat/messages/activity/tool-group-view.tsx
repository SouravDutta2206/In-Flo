import { useMemo, useState } from "react"
import { ChevronRight } from "lucide-react"
import { cn } from "@/lib/utils"
import { WorkLogList, WorkLogRow } from "@/features/chat/messages/activity/work-log"
import {
  summarizeWorkParts,
  type ThinkingPart,
  type ToolCallPart,
} from "@/features/chat/messages/activity/work-summary"
import { getSummaryKindIcon } from "@/features/chat/messages/activity/activity-icons-view"
import { ThoughtWorkRow, ToolWorkRow } from "@/features/chat/messages/activity/work-rows-view"

export function CollapsibleToolSubGroup({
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
  const { summary, summaryKind } = useMemo(() => summarizeWorkParts(parts), [parts])

  return (
    <div className="min-w-0">
      <WorkLogRow
        expanded={open}
        onClick={() => setOpen((v) => !v)}
        icon={getSummaryKindIcon(summaryKind, false)}
        label={
          <p className="flex min-w-0 w-full items-baseline gap-1.5 text-sm leading-relaxed">
            <span className="min-w-0 truncate text-secondary-label">{summary || "Activity"}</span>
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
                <ThoughtWorkRow key={`sub-think-${idx}`} part={part} isLive={isStreaming && isLastItem} />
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
