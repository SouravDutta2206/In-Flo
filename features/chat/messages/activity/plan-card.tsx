"use client"

import { useState } from "react"
import { Check, ChevronRight, Circle, CircleDot, ListTodo, XCircle } from "lucide-react"
import type { PlanStep } from "@/shared/contracts/chat/messages"
import { cn } from "@/lib/utils"
import { WorkLogDetails, WorkLogRow } from "@/features/chat/messages/activity/work-log"

interface PlanCardProps {
  steps: PlanStep[]
}

/**
 * Quiet collapsible Tasks row matching T3 Code's `todo_list` timeline item
 * (apps/web/src/session-logic.ts + ThreadDetailsTasks.tsx).
 * Collapsed: `Tasks done/total · current step`; expanded: full checklist.
 */
export function PlanCard({ steps }: PlanCardProps) {
  const [expanded, setExpanded] = useState(false)

  if (!steps || steps.length === 0) return null

  const done = steps.filter((s) => s.status === "done").length
  const current = steps.find((s) => s.status === "in_progress") ?? steps.find((s) => s.status === "pending")
  const allDone = done === steps.length

  return (
    <div className="my-0.5" data-plan-tasks="">
      <WorkLogRow
        expanded={expanded}
        onClick={() => setExpanded((v) => !v)}
        icon={<ListTodo className="h-3.5 w-3.5" />}
        label={
          <p className="flex min-w-0 w-full items-baseline gap-1.5 text-[13px]">
            <span className="shrink-0 text-secondary-label tabular-nums">
              Tasks {done}/{steps.length}
            </span>
            {current ? (
              <span className="min-w-0 flex-1 truncate text-muted-foreground">· {current.title}</span>
            ) : allDone ? (
              <span className="shrink-0 text-xs text-success-foreground">· All done</span>
            ) : null}
          </p>
        }
        trailing={
          <span className="flex h-4 w-4 shrink-0 items-center justify-center" aria-hidden="true">
            <ChevronRight
              className={cn(
                "h-3 w-3 text-icon-muted opacity-70 transition-transform duration-200",
                expanded && "rotate-90"
              )}
            />
          </span>
        }
      >
        {expanded && (
          <WorkLogDetails kind="panel" className="border-0 bg-transparent">
            <ul className="flex max-h-56 flex-col gap-1 overflow-y-auto text-[13px]">
              {steps.map((step) => (
                <li key={step.id} className="flex min-w-0 items-start gap-2 py-1">
                  <span
                    aria-hidden="true"
                    className={cn(
                      "flex h-4 shrink-0 items-center [&>svg]:h-3.5 [&>svg]:w-3.5",
                      step.status === "done"
                        ? "text-[#e8e8e8]"
                        : step.status === "in_progress"
                          ? "text-[#6bbad5]"
                          : step.status === "failed"
                            ? "text-error-foreground"
                            : "text-muted-foreground/40"
                    )}
                  >
                    {step.status === "done" ? (
                      <Check />
                    ) : step.status === "in_progress" ? (
                      <CircleDot />
                    ) : step.status === "failed" ? (
                      <XCircle />
                    ) : (
                      <Circle />
                    )}
                  </span>
                  <span
                    className={cn(
                      "min-w-0 flex-1 break-words",
                      step.status === "done"
                        ? "text-muted-foreground"
                        : step.status === "in_progress"
                          ? "text-foreground/90"
                          : step.status === "failed"
                            ? "text-error-foreground"
                            : "text-muted-foreground"
                    )}
                  >
                    {step.title}
                  </span>
                </li>
              ))}
            </ul>
          </WorkLogDetails>
        )}
      </WorkLogRow>
    </div>
  )
}
