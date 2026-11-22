"use client"

import { CheckCircle2, Circle, Loader2, XCircle, ListChecks } from "lucide-react"
import type { PlanStep } from "@/types/agent"
import { cn } from "@/lib/utils"

interface PlanCardProps {
  steps: PlanStep[]
}

export function PlanCard({ steps }: PlanCardProps) {
  if (!steps || steps.length === 0) return null
  const completed = steps.filter((s) => s.status === "done").length

  return (
    <div className="my-2 rounded-xl border border-border/75 bg-card/70 p-3.5 space-y-2">
      <div className="flex items-center justify-between text-xs text-muted-foreground">
        <div className="flex items-center gap-2 font-medium text-foreground">
          <ListChecks className="h-4 w-4 text-primary" />
          <span>Plan</span>
        </div>
        <span className="tabular-nums">
          {completed}/{steps.length} done
        </span>
      </div>

      <div className="space-y-1.5">
        {steps.map((step) => (
          <div key={step.id} className="flex items-center gap-2 text-xs">
            {step.status === "done" ? (
              <CheckCircle2 className="h-3.5 w-3.5 text-success-foreground shrink-0" />
            ) : step.status === "in_progress" ? (
              <Loader2 className="h-3.5 w-3.5 text-primary animate-spin shrink-0" />
            ) : step.status === "failed" ? (
              <XCircle className="h-3.5 w-3.5 text-error-foreground shrink-0" />
            ) : (
              <Circle className="h-3.5 w-3.5 text-icon-muted shrink-0" />
            )}
            <span
              className={cn(
                step.status === "done" && "text-muted-foreground line-through",
                step.status === "in_progress" && "text-foreground font-medium",
                step.status === "pending" && "text-secondary-label",
                step.status === "failed" && "text-error-foreground"
              )}
            >
              {step.title}
            </span>
          </div>
        ))}
      </div>
    </div>
  )
}
