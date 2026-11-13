"use client"

import { useState, useEffect, useRef, useMemo, useCallback } from "react"
import {
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  HelpCircle,
  Loader2,
  Send,
  X,
} from "lucide-react"
import { Button } from "@/components/ui/button"
import { ComposerBanner } from "@/components/input-box/composer-surface"
import { normalizeClarificationQuestions } from "@/lib/clarification"
import { cn } from "@/lib/utils"
import type { ClarificationQuestionInput } from "@/types/agent"

interface ComposerPendingUserInputPanelProps {
  requestId: string
  questions: ClarificationQuestionInput[]
  onSubmit: (requestId: string, answers: string[]) => Promise<void>
}

interface QuestionDraft {
  selected: string[]
  custom: string
}

function stripRecommendedPrefix(label: string): { text: string; recommended: boolean } {
  const m = label.match(/^\(recommended\)\s*/i)
  if (m) {
    return { text: label.slice(m[0].length).trim() || label, recommended: true }
  }
  return { text: label, recommended: false }
}

function resolveAnswerForQuestion(draft: QuestionDraft | undefined): string {
  if (!draft) return ""
  const custom = draft.custom.trim()
  if (draft.selected.length > 0 && custom) {
    return `${draft.selected.join(", ")} — ${custom}`
  }
  if (custom) return custom
  return draft.selected.join(", ")
}

export function ComposerPendingUserInputPanel({
  requestId,
  questions: rawQuestions,
  onSubmit,
}: ComposerPendingUserInputPanelProps) {
  const questions = useMemo(
    () => normalizeClarificationQuestions(rawQuestions),
    [rawQuestions]
  )

  const [questionIndex, setQuestionIndex] = useState(0)
  const [collapsed, setCollapsed] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [drafts, setDrafts] = useState<Record<string, QuestionDraft>>({})
  const autoAdvanceTimerRef = useRef<number | null>(null)

  useEffect(() => {
    setQuestionIndex(0)
    setCollapsed(false)
    setDrafts({})
    setSubmitting(false)
  }, [requestId])

  useEffect(() => {
    return () => {
      if (autoAdvanceTimerRef.current !== null) {
        window.clearTimeout(autoAdvanceTimerRef.current)
      }
    }
  }, [])

  const activeQuestion = questions[questionIndex] || questions[0]
  const activeDraft = activeQuestion ? drafts[activeQuestion.id] || { selected: [], custom: "" } : { selected: [], custom: "" }

  const buildFinalAnswers = useCallback(
    (nextDrafts: Record<string, QuestionDraft>) =>
      questions.map((q) => resolveAnswerForQuestion(nextDrafts[q.id]) || "No preference"),
    [questions]
  )

  const handleFinalSubmit = useCallback(
    async (overrideDrafts?: Record<string, QuestionDraft>) => {
      if (submitting) return
      setSubmitting(true)
      try {
        const answers = buildFinalAnswers(overrideDrafts ?? drafts)
        await onSubmit(requestId, answers)
      } finally {
        setSubmitting(false)
      }
    },
    [buildFinalAnswers, drafts, onSubmit, requestId, submitting]
  )

  const handleDismiss = async () => {
    if (submitting) return
    setSubmitting(true)
    try {
      await onSubmit(requestId, [])
    } finally {
      setSubmitting(false)
    }
  }

  const handleOptionSelect = useCallback(
    (optionValue: string) => {
      if (!activeQuestion || submitting) return

      if (activeQuestion.multiSelect) {
        setDrafts((prev) => {
          const cur = prev[activeQuestion.id] || { selected: [], custom: "" }
          const exists = cur.selected.includes(optionValue)
          return {
            ...prev,
            [activeQuestion.id]: {
              ...cur,
              selected: exists
                ? cur.selected.filter((v) => v !== optionValue)
                : [...cur.selected, optionValue],
            },
          }
        })
        return
      }

      // Single-select: update and smoothly auto-advance (or submit if last)
      const nextDrafts: Record<string, QuestionDraft> = {
        ...drafts,
        [activeQuestion.id]: {
          selected: [optionValue],
          custom: "",
        },
      }
      setDrafts(nextDrafts)

      if (autoAdvanceTimerRef.current !== null) {
        window.clearTimeout(autoAdvanceTimerRef.current)
      }
      autoAdvanceTimerRef.current = window.setTimeout(() => {
        autoAdvanceTimerRef.current = null
        if (questionIndex < questions.length - 1) {
          setQuestionIndex((i) => Math.min(i + 1, questions.length - 1))
        } else {
          void handleFinalSubmit(nextDrafts)
        }
      }, 200)
    },
    [activeQuestion, drafts, handleFinalSubmit, questionIndex, questions.length, submitting]
  )

  // Keyboard digit shortcuts 1-9 when no text input is focused
  useEffect(() => {
    if (!activeQuestion || collapsed || submitting) return
    const options = activeQuestion.options || []
    if (options.length === 0) return

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) return
      const target = event.target as HTMLElement | null
      if (
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.isContentEditable)
      ) {
        return
      }
      const digit = Number.parseInt(event.key, 10)
      if (Number.isNaN(digit) || digit < 1 || digit > 9) return
      const opt = options[digit - 1]
      if (!opt) return
      event.preventDefault()
      if (event.repeat) return
      handleOptionSelect(opt.value || opt.label)
    }

    document.addEventListener("keydown", onKeyDown)
    return () => document.removeEventListener("keydown", onKeyDown)
  }, [activeQuestion, collapsed, handleOptionSelect, submitting])

  if (!activeQuestion) return null

  const options = activeQuestion.options || []
  const isLast = questionIndex === questions.length - 1
  const hasCurrentAnswer = resolveAnswerForQuestion(activeDraft).length > 0
  const answeredCount = questions.filter((q) => resolveAnswerForQuestion(drafts[q.id]).length > 0).length

  return (
    <ComposerBanner.Surface variant="info" className="overflow-hidden">
      {/* Header bar with stepper & collapse */}
      <div className="flex items-center justify-between gap-2 px-3 py-2 border-b border-border/60 bg-muted/20">
          <div className="flex items-center gap-2 min-w-0">
            <HelpCircle className="h-3.5 w-3.5 text-primary shrink-0" />
            <span className="text-xs font-semibold text-foreground shrink-0">
              Clarification
            </span>

            {questions.length > 1 && (
              <div className="flex items-center gap-1 overflow-x-auto">
                {questions.map((q, idx) => {
                  const done = resolveAnswerForQuestion(drafts[q.id]).length > 0
                  const active = idx === questionIndex
                  return (
                    <button
                      key={q.id}
                      type="button"
                      onClick={() => {
                        setCollapsed(false)
                        setQuestionIndex(idx)
                      }}
                      className={cn(
                        "inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-3xs font-medium transition-colors shrink-0",
                        active
                          ? "bg-primary/15 text-primary border border-primary/35"
                          : done
                            ? "bg-success/10 text-success border border-success/25"
                            : "text-muted-foreground hover:text-foreground hover:bg-accent"
                      )}
                    >
                      {done && <Check className="h-2.5 w-2.5" />}
                      <span>{q.header || `Q${idx + 1}`}</span>
                    </button>
                  )
                })}
              </div>
            )}
          </div>

          <div className="flex items-center gap-1 shrink-0">
            <span className="text-3xs font-mono text-muted-foreground mr-1">
              {questionIndex + 1} / {questions.length}
            </span>

            <button
              type="button"
              onClick={() => setCollapsed((v) => !v)}
              title={collapsed ? "Expand questions" : "Collapse to inspect chat"}
              className="h-6 w-6 inline-flex items-center justify-center rounded text-muted-foreground hover:text-foreground hover:bg-accent"
            >
              {collapsed ? <ChevronUp className="h-3.5 w-3.5" /> : <ChevronDown className="h-3.5 w-3.5" />}
            </button>

            <button
              type="button"
              disabled={submitting}
              onClick={() => void handleDismiss()}
              title="Skip clarifying questions"
              className="h-6 px-1.5 inline-flex items-center gap-0.5 rounded text-2xs text-muted-foreground hover:text-foreground hover:bg-accent"
            >
              <X className="h-3 w-3" />
              <span>Skip</span>
            </button>
          </div>
        </div>

        {/* Question Body */}
        {!collapsed && (
          <div className="p-3 space-y-2.5">
            <div className="flex items-start justify-between gap-2">
              <p className="text-sm font-medium text-foreground leading-snug">
                {activeQuestion.question}
              </p>
              {activeQuestion.multiSelect && (
                <span className="text-3xs font-mono text-muted-foreground px-1.5 py-0.5 rounded bg-muted shrink-0">
                  Multi-select
                </span>
              )}
            </div>

            {/* Numbered Option Cards (1-9) */}
            {options.length > 0 && (
              <div className="space-y-1.5">
                {options.map((opt, idx) => {
                  const val = opt.value || opt.label
                  const selected = activeDraft.selected.includes(val)
                  const { text, recommended } = stripRecommendedPrefix(opt.label)

                  return (
                    <button
                      key={`${activeQuestion.id}-${idx}`}
                      type="button"
                      disabled={submitting}
                      onClick={() => handleOptionSelect(val)}
                      className={cn(
                        "w-full flex items-start gap-2.5 px-2.5 py-2 rounded-lg border text-left transition-all",
                        selected
                          ? "border-primary bg-primary/10 text-foreground"
                          : "border-border/80 bg-background/60 hover:bg-accent/60 hover:border-input text-foreground/90"
                      )}
                    >
                      <span
                        className={cn(
                          "mt-0.5 h-5 w-5 rounded border text-3xs font-mono inline-flex items-center justify-center shrink-0 transition-colors",
                          selected
                            ? "bg-primary border-primary text-primary-foreground"
                            : "border-border bg-muted/60 text-muted-foreground"
                        )}
                      >
                        {activeQuestion.multiSelect && selected ? (
                          <Check className="h-3 w-3" />
                        ) : (
                          idx + 1
                        )}
                      </span>

                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-1.5 flex-wrap">
                          <span className="text-xs font-medium leading-snug">{text}</span>
                          {recommended && (
                            <span className="px-1.5 py-0.2 rounded bg-primary/15 text-primary text-3xs font-medium">
                              Recommended
                            </span>
                          )}
                        </div>
                        {opt.description && (
                          <p className="text-2xs text-muted-foreground mt-0.5 leading-snug">
                            {opt.description}
                          </p>
                        )}
                      </div>
                    </button>
                  )
                })}
              </div>
            )}

            {/* Custom "Other" input */}
            {activeQuestion.allowCustom !== false && (
              <div className="flex items-center gap-1.5">
                <input
                  value={activeDraft.custom}
                  onChange={(e) => {
                    const value = e.target.value
                    setDrafts((prev) => {
                      const cur = prev[activeQuestion.id] || { selected: [], custom: "" }
                      return {
                        ...prev,
                        [activeQuestion.id]: {
                          ...cur,
                          custom: value,
                        },
                      }
                    })
                  }}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && !e.shiftKey && hasCurrentAnswer) {
                      e.preventDefault()
                      if (isLast) void handleFinalSubmit()
                      else setQuestionIndex((i) => i + 1)
                    }
                  }}
                  disabled={submitting}
                  placeholder={
                    options.length > 0
                      ? "Or type a custom answer..."
                      : "Type your answer..."
                  }
                  className="flex-1 h-8 px-2.5 rounded-lg bg-background border border-border text-xs text-foreground placeholder:text-muted-foreground/75 focus:outline-none focus:ring-1 focus:ring-ring"
                />
              </div>
            )}

            {/* Footer controls: Back / Next / Submit */}
            <div className="flex items-center justify-between pt-1">
              <div className="flex items-center gap-1">
                {questions.length > 1 && (
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    disabled={questionIndex === 0 || submitting}
                    onClick={() => setQuestionIndex((i) => Math.max(0, i - 1))}
                    className="h-7 px-2 text-xs gap-1"
                  >
                    <ChevronLeft className="h-3.5 w-3.5" />
                    Back
                  </Button>
                )}
                {options.length > 0 && (
                  <span className="hidden sm:inline text-3xs font-mono text-muted-foreground/70 ml-1">
                    Press 1–{Math.min(options.length, 9)} to pick
                  </span>
                )}
              </div>

              <div className="flex items-center gap-1.5">
                {!isLast ? (
                  <Button
                    type="button"
                    size="sm"
                    disabled={submitting}
                    onClick={() => setQuestionIndex((i) => Math.min(questions.length - 1, i + 1))}
                    className="h-7 px-3 text-xs gap-1 rounded-md"
                  >
                    <span>Next</span>
                    <ChevronRight className="h-3.5 w-3.5" />
                  </Button>
                ) : (
                  <Button
                    type="button"
                    size="sm"
                    disabled={submitting || (answeredCount === 0 && !hasCurrentAnswer)}
                    onClick={() => void handleFinalSubmit()}
                    className="h-7 px-3 text-xs gap-1.5 rounded-md"
                  >
                    {submitting ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <Send className="h-3 w-3" />
                    )}
                    <span>Submit{questions.length > 1 ? ` (${answeredCount}/${questions.length})` : ""}</span>
                  </Button>
                )}
              </div>
            </div>
          </div>
        )}
    </ComposerBanner.Surface>
  )
}
