"use client"

import { Target } from "lucide-react"
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip"
import type { ThreadGoal } from "@/shared/contracts/runs/status"
import { ComposerBanner } from "@/features/chat/composer/actions/composer-surface"
import { cn } from "@/lib/utils"

export function GoalStatusBanner({
  goal,
  onCommand,
}: {
  goal: ThreadGoal
  onCommand: (action: "pause" | "resume" | "clear") => void
}) {
  const paused = goal.status === "paused"
  const actionButtonClass =
    "rounded-md px-2 py-1 text-xs font-medium text-foreground/90 transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"

  return (
    <ComposerBanner.Surface>
      <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 px-3 py-1.5 text-xs">
        <Target
          aria-hidden="true"
          className={cn("h-3.5 w-3.5 shrink-0", paused ? "text-warning-foreground" : "text-info")}
        />
        <span role="status" className="shrink-0 font-medium text-foreground">
          {paused ? "Goal paused" : "Active goal"}
        </span>
        <div className="min-w-0 flex-1 basis-24">
          {goal.objective && (
            <TooltipProvider delayDuration={250}>
              <Tooltip>
                <TooltipTrigger asChild>
                  <span tabIndex={0} className="block truncate text-secondary-label">
                    {goal.objective}
                  </span>
                </TooltipTrigger>
                <TooltipContent className="max-h-56 max-w-xs overflow-auto whitespace-pre-wrap break-words text-xs">
                  {goal.objective}
                </TooltipContent>
              </Tooltip>
            </TooltipProvider>
          )}
        </div>
        <button
          type="button"
          className={actionButtonClass}
          onClick={() => onCommand(paused ? "resume" : "pause")}
        >
          {paused ? "Resume" : "Pause"}
        </button>
        <button type="button" className={actionButtonClass} onClick={() => onCommand("clear")}>
          Clear
        </button>
      </div>
    </ComposerBanner.Surface>
  )
}
