"use client"

import { useMemo } from "react"
import { HelpCircle, CheckCircle2 } from "lucide-react"
import { normalizeClarificationQuestions } from "@/shared/chat/clarification"
import type { ClarificationQuestionInput } from "@/shared/contracts/chat/messages"

interface AskUserCardProps {
  requestId: string
  questions: ClarificationQuestionInput[]
  answers?: string[]
  status: "pending" | "answered"
  onSubmit?: (requestId: string, answers: string[]) => Promise<void>
}

export function AskUserCard({ questions: rawQuestions, answers: savedAnswers, status }: AskUserCardProps) {
  const questions = useMemo(() => normalizeClarificationQuestions(rawQuestions), [rawQuestions])

  if (status === "answered" || (savedAnswers && savedAnswers.length > 0)) {
    const skipped = !savedAnswers || savedAnswers.length === 0
    return (
      <div className="my-2.5 border rounded-lg px-3.5 py-2.5 space-y-2 text-xs border-[#323232] bg-card">
        <div className="flex items-center gap-1.5 text-2xs font-medium uppercase tracking-wider text-muted-foreground">
          <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-success-foreground" />
          <span>{skipped ? "Clarifications Skipped" : "Clarifications Provided"}</span>
        </div>
        {!skipped && (
          <div className="space-y-1.5">
            {questions.map((q, idx) => (
              <div key={q.id} className="border-l-2 border-info/45 pl-2.5 py-0.5">
                <div className="flex flex-wrap items-center gap-1.5 break-words text-muted-foreground text-2xs">
                  {q.header && (
                    <span className="px-1 rounded bg-muted font-mono text-3xs text-foreground/80">
                      {q.header}
                    </span>
                  )}
                  <span>{q.question}</span>
                </div>
                <p className="break-words text-foreground font-medium mt-0.5">{savedAnswers?.[idx] || "—"}</p>
              </div>
            ))}
          </div>
        )}
      </div>
    )
  }

  return (
    <div className="my-2.5 inline-flex items-center gap-2 px-3 py-1.5 rounded-lg border border-info/30 text-xs text-info-foreground bg-card">
      <HelpCircle className="h-3.5 w-3.5 shrink-0" />
      <span>
        Waiting for your response to {questions.length} clarifying question
        {questions.length === 1 ? "" : "s"} below...
      </span>
    </div>
  )
}
