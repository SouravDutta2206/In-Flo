"use client"

import { useState } from "react"
import {
  BookOpen,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  CircleAlert,
  ClipboardList,
  Loader2,
  Sparkles,
} from "lucide-react"
import { MessageContent } from "@/features/chat/messages/rendering/message-content"
import type { MessagePart, SourceItem } from "@/shared/contracts/chat/messages"
import { cn } from "@/lib/utils"

type ResearchPart = Extract<MessagePart, { type: "research" }>

interface ResearchProgressCardProps {
  part: ResearchPart
  sources?: Record<string, SourceItem>
}

const STEPS = [
  { label: "Clarify", phase: "clarifying" },
  { label: "Plan", phase: "planning" },
  { label: "Investigate", phase: "researching" },
  { label: "Synthesize", phase: "writing" },
  { label: "Complete", phase: "complete" },
] as const

export function ResearchProgressCard({ part, sources }: ResearchProgressCardProps) {
  const [planOpen, setPlanOpen] = useState(false)
  const [notesOpen, setNotesOpen] = useState(false)

  const currentIdx = STEPS.findIndex((s) => s.phase === part.phase)
  const isRunning = ["clarifying", "planning", "researching", "writing"].includes(part.phase)
  const isComplete = part.phase === "complete"
  const hasError = part.phase === "error"

  return (
    <div className="my-2 w-full border p-4 space-y-3.5 relative overflow-hidden rounded-[8px] border-[#323232] bg-card">
      <div className="flex items-center justify-between gap-3 border-b border-border/60 pb-2.5">
        <div className="flex items-center gap-2.5 min-w-0">
          <div className="h-7 w-7 border flex items-center justify-center shrink-0 rounded-md border-border bg-muted text-info">
            {hasError ? (
              <CircleAlert aria-hidden="true" className="h-3.5 w-3.5 text-error-foreground" />
            ) : isComplete ? (
              <CheckCircle2 aria-hidden="true" className="h-3.5 w-3.5 text-success-foreground" />
            ) : (
              <Sparkles aria-hidden="true" className="h-3.5 w-3.5" />
            )}
          </div>
          <div className="min-w-0">
            <h3 className="font-semibold text-sm text-foreground">Deep Research</h3>
            <p
              className={cn(
                "break-words text-xs",
                hasError ? "text-error-foreground" : "text-muted-foreground"
              )}
            >
              {part.statusMessage || (hasError ? "Research failed" : "Multi-source iterative investigation")}
            </p>
          </div>
        </div>
        {isRunning && <Loader2 className="h-4 w-4 animate-spin shrink-0 text-info" />}
      </div>

      {/* Stepper */}
      <div className="flex flex-wrap items-center justify-between gap-y-2 w-full max-w-2xl mx-auto px-1 select-none">
        {STEPS.map((step, idx) => {
          const isActive = idx <= currentIdx
          const isCurrent = idx === currentIdx
          const isFinished = isActive && (!isCurrent || isComplete)
          return (
            <div key={step.label} className="flex items-center flex-1 last:flex-none">
              <div className="flex flex-col items-center gap-1">
                <div
                  className={cn(
                    "h-5 w-5 rounded-full border flex items-center justify-center text-2xs font-semibold transition-all tabular-nums",
                    isFinished
                      ? "border-success/40 bg-success/10 text-success-foreground"
                      : isCurrent
                        ? "border-info/50 bg-info/15 text-info-foreground"
                        : "bg-transparent border-border text-muted-foreground"
                  )}
                >
                  {isFinished ? "✓" : idx + 1}
                </div>
                <span
                  className={cn(
                    "text-3xs font-medium",
                    isCurrent
                      ? cn("text-primary", isComplete ? "text-success-foreground" : "text-info-foreground")
                      : isActive
                        ? "text-foreground/80"
                        : "text-muted-foreground"
                  )}
                >
                  {step.label}
                </span>
              </div>
              {idx < STEPS.length - 1 && (
                <div
                  className={cn(
                    "h-px flex-1 mx-1 sm:mx-2",
                    idx < currentIdx ? "bg-success/45" : "bg-border/70"
                  )}
                />
              )}
            </div>
          )
        })}
      </div>

      {part.planMd && (
        <div className="border rounded-lg overflow-hidden border-border bg-transparent">
          <button
            type="button"
            onClick={() => setPlanOpen(!planOpen)}
            className="w-full flex items-center justify-between px-3 py-2 hover:bg-muted/40 transition-colors"
          >
            <div className="flex items-center gap-2 text-muted-foreground">
              <ClipboardList className="h-3.5 w-3.5 text-info" />
              <span className="font-medium text-xs text-foreground">Research Plan</span>
            </div>
            {planOpen ? (
              <ChevronDown className="h-3.5 w-3.5 text-muted-foreground" />
            ) : (
              <ChevronRight className="h-3.5 w-3.5 text-muted-foreground" />
            )}
          </button>
          {planOpen && (
            <div className="p-3.5 border-t border-border/50 bg-background/40">
              <MessageContent content={part.planMd} isUser={false} compact hideSourcesFooter />
            </div>
          )}
        </div>
      )}

      {part.notesMd && (
        <div className="border rounded-lg overflow-hidden border-border bg-transparent">
          <button
            type="button"
            onClick={() => setNotesOpen(!notesOpen)}
            className="w-full flex items-center justify-between px-3 py-2 hover:bg-muted/40 transition-colors"
          >
            <div className="flex items-center gap-2 text-muted-foreground">
              <BookOpen className="h-3.5 w-3.5 text-info" />
              <span className="font-medium text-xs text-foreground">Investigation Trail</span>
            </div>
            {notesOpen ? (
              <ChevronDown className="h-3.5 w-3.5 text-muted-foreground" />
            ) : (
              <ChevronRight className="h-3.5 w-3.5 text-muted-foreground" />
            )}
          </button>
          {notesOpen && (
            <div className="p-3.5 border-t border-border/50 bg-background/40">
              <MessageContent
                content={part.notesMd}
                isUser={false}
                compact
                sources={sources}
                hideSourcesFooter
              />
            </div>
          )}
        </div>
      )}
    </div>
  )
}
