"use client"

import React, { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react"
import {
  ArrowDown,
  ArrowRightLeft,
  Brain,
  Check,
  Clock,
  Copy,
  Cpu,
  Gauge,
  Pencil,
  RotateCcw,
  Trash2,
} from "lucide-react"
import { format, isToday, isYesterday } from "date-fns"
import type { AgentMessage, ApprovalDecision, CheckpointSummary, MessagePart } from "@/types/agent"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { Button } from "@/components/ui/button"
import { cn } from "@/lib/utils"
import { useChat } from "@/context/chat-context"
import { MessageContent } from "@/components/messages/content/message-content"
import { SourcesFooter } from "@/components/messages/content/sources-footer"
import { WorkingSection, type WorkPart } from "@/components/messages/working-section"
import { PlanCard } from "@/components/messages/plan-card"
import { AskUserCard } from "@/components/messages/ask-user-card"
import { ResearchProgressCard } from "@/components/messages/research-progress-card"
import { HtmlRenderFrame } from "@/components/messages/html-render-frame"
import { EditMessageInput } from "@/components/input-box/edit-message-input"
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip"

interface MessageListProps {
  messages: AgentMessage[]
  isLoading: boolean
}

const COLLAPSED_USER_MESSAGE_THRESHOLD_PX = 188
const COLLAPSED_USER_MESSAGE_FADE_MASK =
  "linear-gradient(to bottom, black calc(100% - 1.75rem), transparent)"

function formatDayAwareTimestamp(iso: string): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return ""
  if (isToday(date)) return format(date, "HH:mm")
  if (isYesterday(date)) return `Yesterday, ${format(date, "HH:mm")}`
  return format(date, "MMM d, HH:mm")
}

function formatFullTimestampTooltip(iso: string): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return ""
  return format(date, "EEE, MMM d, yyyy 'at' HH:mm:ss")
}

type AssistantSegment =
  | { kind: "work"; parts: WorkPart[]; key: string }
  | { kind: "part"; part: Exclude<MessagePart, { type: "thinking" | "tool_call" }>; key: string }

/**
 * Group contiguous `thinking` and `tool_call` parts into cohesive T3 Code WorkingSection blocks,
 * preserving exact chronological order with prose (`text`), plans, ask_user, research, and HTML previews.
 */
function groupAssistantParts(parts: MessagePart[]): AssistantSegment[] {
  const segments: AssistantSegment[] = []
  let currentWork: WorkPart[] = []
  let workStartIdx = 0

  const flushWork = () => {
    if (currentWork.length > 0) {
      segments.push({
        kind: "work",
        parts: currentWork,
        key: `work-${workStartIdx}`,
      })
      currentWork = []
    }
  }

  parts.forEach((part, idx) => {
    if (part.type === "thinking" || part.type === "tool_call") {
      if (currentWork.length === 0) workStartIdx = idx
      currentWork.push(part)
    } else {
      flushWork()
      segments.push({
        kind: "part",
        part,
        key: `${part.type}-${idx}`,
      })
    }
  })

  flushWork()
  return segments
}

export function MessageList({ messages, isLoading }: MessageListProps) {
  const messagesEndRef = useRef<HTMLDivElement>(null)
  const {
    currentThread,
    activeRunThreadId,
    editAndResendMessage,
    deleteMessagePair,
    rollbackToTurn,
    submitApproval,
    submitAnswers,
    isGenerating,
  } = useChat()
  const isCurrentThreadGenerating =
    isGenerating && (!activeRunThreadId || activeRunThreadId === currentThread?.id)
  const [mounted, setMounted] = useState(false)
  const [copiedMessageId, setCopiedMessageId] = useState<string | null>(null)
  const [editingMessageId, setEditingMessageId] = useState<string | null>(null)
  const [showScrollToBottom, setShowScrollToBottom] = useState(false)
  const [revertTarget, setRevertTarget] = useState<{
    runOrdinal: number
    affectedFiles: string[]
  } | null>(null)
  const [reverting, setReverting] = useState(false)

  const checkpointsByRunId = useMemo(() => {
    const map = new Map<string, CheckpointSummary>()
    for (const cp of currentThread?.checkpoints || []) {
      if (cp.status === "ready") map.set(cp.runId, cp)
    }
    return map
  }, [currentThread?.checkpoints])
  const userHasScrolledUp = useRef(false)
  const lastScrollTop = useRef(0)
  const scrollContainerRef = useRef<HTMLElement | null>(null)

  const getScrollContainer = useCallback(() => {
    if (scrollContainerRef.current) return scrollContainerRef.current
    let element = messagesEndRef.current?.parentElement
    while (element) {
      const style = window.getComputedStyle(element)
      if (style.overflowY === "auto" || style.overflowY === "scroll") {
        scrollContainerRef.current = element
        return element
      }
      element = element.parentElement
    }
    return null
  }, [])

  const isNearBottom = useCallback(() => {
    const container = getScrollContainer()
    if (!container) return true
    return container.scrollHeight - container.scrollTop - container.clientHeight < 120
  }, [getScrollContainer])

  const scrollToBottomInstant = useCallback(() => {
    const container = getScrollContainer()
    if (!container) return
    container.scrollTop = container.scrollHeight - container.clientHeight
  }, [getScrollContainer])

  const scrollToBottomSmooth = useCallback(() => {
    userHasScrolledUp.current = false
    setShowScrollToBottom(false)
    messagesEndRef.current?.scrollIntoView({ behavior: "smooth" })
  }, [])

  useEffect(() => {
    setMounted(true)
  }, [])

  useEffect(() => {
    const container = getScrollContainer()
    if (!container) return
    const handleScroll = () => {
      const currentScrollTop = container.scrollTop
      const nearBottom = isNearBottom()
      if (currentScrollTop < lastScrollTop.current - 10 && !nearBottom) {
        userHasScrolledUp.current = true
      }
      if (nearBottom) {
        userHasScrolledUp.current = false
      }
      setShowScrollToBottom(!nearBottom)
      lastScrollTop.current = currentScrollTop
    }
    container.addEventListener("scroll", handleScroll, { passive: true })
    return () => container.removeEventListener("scroll", handleScroll)
  }, [mounted, getScrollContainer, isNearBottom])

  useEffect(() => {
    if (mounted && messages.length > 0) {
      userHasScrolledUp.current = false
      requestAnimationFrame(() => {
        scrollToBottomInstant()
      })
    }
  }, [mounted]) // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!userHasScrolledUp.current) {
      requestAnimationFrame(() => {
        scrollToBottomInstant()
      })
    }
  }, [messages, isLoading, scrollToBottomInstant])

  const handleCopy = useCallback((id: string, text: string) => {
    if (!navigator.clipboard) return
    void navigator.clipboard.writeText(text)
    setCopiedMessageId(id)
    setTimeout(() => {
      setCopiedMessageId((prev) => (prev === id ? null : prev))
    }, 1500)
  }, [])

  if (!mounted) {
    return <div className="flex-1" />
  }

  return (
    <TooltipProvider delayDuration={350}>
      <div className="messages-timeline-row-frame flex-1 flex flex-col pt-4 pb-6 min-w-0">
        {messages.length === 0 ? (
          <div className="flex h-full items-center justify-center">
            <div className="text-center space-y-1.5">
              <h3 className="text-base font-medium text-foreground">Start a new conversation</h3>
              <p className="text-sm text-muted-foreground">Type a message below to begin</p>
            </div>
          </div>
        ) : (
          messages.map((message, index) => {
            const isLast = index === messages.length - 1
            const isStreamingThis =
              isLast && message.role === "assistant" && isCurrentThreadGenerating

            if (message.role === "user") {
              return (
                <UserMessageRow
                  key={message.id}
                  message={message}
                  isEditing={editingMessageId === message.id}
                  isCopied={copiedMessageId === message.id}
                  isGenerating={isCurrentThreadGenerating}
                  onStartEdit={() => setEditingMessageId(message.id)}
                  onCancelEdit={() => setEditingMessageId(null)}
                  onSaveEdit={(id, newContent) => {
                    void editAndResendMessage(id, newContent)
                    setEditingMessageId(null)
                  }}
                  onCopy={() => handleCopy(message.id, message.content)}
                  onDelete={() => void deleteMessagePair(message.id)}
                />
              )
            }

            const cp = message.runId ? checkpointsByRunId.get(message.runId) : undefined
            const canRevertHere = Boolean(
              currentThread?.space === "code" &&
                !isCurrentThreadGenerating &&
                cp &&
                cp.status === "ready" &&
                !isLast
            )

            return (
              <AssistantMessageRow
                key={message.id}
                message={message}
                isStreaming={isStreamingThis}
                isCopied={copiedMessageId === message.id}
                canRevert={canRevertHere}
                onRevert={
                  canRevertHere && cp
                    ? () => {
                        const laterFiles = Array.from(
                          new Set(
                            (currentThread?.checkpoints || [])
                              .filter((c) => c.status === "ready" && c.runOrdinal > cp.runOrdinal)
                              .flatMap((c) => c.filesChanged)
                          )
                        )
                        setRevertTarget({ runOrdinal: cp.runOrdinal, affectedFiles: laterFiles })
                      }
                    : undefined
                }
                onCopy={() => handleCopy(message.id, message.content)}
                onDelete={() => void deleteMessagePair(message.id)}
                onApprove={submitApproval}
                onSubmitAnswers={submitAnswers}
              />
            )
          })
        )}

        {/* Active loading state before the assistant message placeholder arrives (including after a delivered steer) */}
        {((isLoading && !isCurrentThreadGenerating) ||
          (isCurrentThreadGenerating &&
            messages.length > 0 &&
            messages[messages.length - 1]?.role === "user")) && (
          <div className="w-full min-w-0 pb-4">
            <WorkingSection parts={[]} isStreaming={true} />
          </div>
        )}

        <div ref={messagesEndRef} />
      </div>

      {/* T3 Code floating scroll-to-bottom button */}
      {showScrollToBottom && (
        <div className="pointer-events-none sticky bottom-3 z-20 flex justify-center">
          <button
            type="button"
            onClick={scrollToBottomSmooth}
            aria-label="Scroll to bottom"
            className="pointer-events-auto inline-flex h-8 w-8 items-center justify-center rounded-full border border-border bg-popover/95 text-muted-foreground shadow-md backdrop-blur-sm transition-all hover:bg-accent hover:text-foreground"
          >
            <ArrowDown className="h-4 w-4" />
          </button>
        </div>
      )}
      {/* Rollback Confirmation Dialog */}
      <Dialog
        open={Boolean(revertTarget)}
        onOpenChange={(open) => {
          if (!open && !reverting) setRevertTarget(null)
        }}
      >
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>Revert to Turn {revertTarget?.runOrdinal}?</DialogTitle>
            <DialogDescription>
              This restores your workspace files to the checkpoint taken at the end of Turn{" "}
              {revertTarget?.runOrdinal}, removes later turns from this thread, and resets any
              external ACP agent session to start cleanly from here.
            </DialogDescription>
          </DialogHeader>
          {revertTarget && revertTarget.affectedFiles.length > 0 && (
            <div className="max-h-40 overflow-y-auto rounded-md border border-border bg-muted/40 p-2 text-xs">
              <p className="mb-1 font-medium text-muted-foreground">
                Files changed in later turns ({revertTarget.affectedFiles.length}):
              </p>
              <ul className="space-y-0.5 font-mono text-[11px]">
                {revertTarget.affectedFiles.map((f) => (
                  <li key={f} className="truncate">
                    {f}
                  </li>
                ))}
              </ul>
            </div>
          )}
          <DialogFooter>
            <Button
              variant="ghost"
              disabled={reverting}
              onClick={() => setRevertTarget(null)}
            >
              Cancel
            </Button>
            <Button
              variant="destructive"
              disabled={reverting}
              onClick={async () => {
                if (!revertTarget) return
                setReverting(true)
                try {
                  await rollbackToTurn(revertTarget.runOrdinal)
                  setRevertTarget(null)
                } finally {
                  setReverting(false)
                }
              }}
            >
              {reverting ? "Reverting..." : "Revert Workspace & Thread"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </TooltipProvider>
  )
}

interface UserMessageRowProps {
  message: AgentMessage
  isEditing: boolean
  isCopied: boolean
  isGenerating: boolean
  onStartEdit: () => void
  onCancelEdit: () => void
  onSaveEdit: (id: string, newContent: string) => void
  onCopy: () => void
  onDelete: () => void
}

const UserMessageRow = memo(function UserMessageRow({
  message,
  isEditing,
  isCopied,
  isGenerating,
  onStartEdit,
  onCancelEdit,
  onSaveEdit,
  onCopy,
  onDelete,
}: UserMessageRowProps) {
  const contentRef = useRef<HTMLDivElement>(null)
  const [canCollapse, setCanCollapse] = useState(false)
  const [expanded, setExpanded] = useState(false)

  useLayoutEffect(() => {
    const el = contentRef.current
    if (!el || isEditing) return
    const check = () => {
      setCanCollapse(el.scrollHeight > COLLAPSED_USER_MESSAGE_THRESHOLD_PX)
    }
    check()
    const ro = new ResizeObserver(check)
    ro.observe(el)
    return () => ro.disconnect()
  }, [message.content, isEditing])

  const isCollapsed = canCollapse && !expanded

  return (
    <div
      className="group flex flex-col items-end gap-1 pb-4"
      data-timeline-row-kind="message"
      data-message-role="user"
      data-message-id={message.id}
    >
      <div
        data-user-message-bubble=""
        className={cn(
          "relative min-w-0 rounded-2xl bg-message p-3 text-message-foreground break-words",
          isEditing ? "w-full" : "max-w-[80%]"
        )}
      >
        {isEditing ? (
          <EditMessageInput
            initialContent={message.content}
            messageId={message.id}
            onSave={onSaveEdit}
            onCancel={onCancelEdit}
          />
        ) : (
          <div>
            <div
              className={cn("relative", isCollapsed && "max-h-44 overflow-hidden")}
              style={
                isCollapsed
                  ? {
                      WebkitMaskImage: COLLAPSED_USER_MESSAGE_FADE_MASK,
                      maskImage: COLLAPSED_USER_MESSAGE_FADE_MASK,
                    }
                  : undefined
              }
            >
              <div ref={contentRef}>
                <MessageContent content={message.content} isUser={true} />
              </div>
            </div>

            {canCollapse && (
              <div className="mt-1.5 flex items-center justify-end">
                <button
                  type="button"
                  aria-expanded={expanded}
                  onClick={() => setExpanded((v) => !v)}
                  className="rounded-md px-1.5 py-0.5 text-xs font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                >
                  {expanded ? "Show less" : "Show full message"}
                </button>
              </div>
            )}
          </div>
        )}
      </div>

      {/* T3 Code hover-reveal user actions row (timestamp + Edit + Copy + Delete; no fork) */}
      {!isEditing && (
        <div
          className={cn(
            "flex w-full max-w-[80%] items-center justify-end gap-x-2 pe-1 text-xs tabular-nums transition-opacity duration-200",
            isCopied
              ? "opacity-100"
              : "opacity-0 focus-within:opacity-100 group-hover:opacity-100"
          )}
        >
          <Tooltip>
            <TooltipTrigger asChild>
              <span className="cursor-default text-xs text-muted-foreground tabular-nums">
                {formatDayAwareTimestamp(message.createdAt)}
              </span>
            </TooltipTrigger>
            <TooltipContent side="top" className="text-xs">
              {formatFullTimestampTooltip(message.createdAt)}
            </TooltipContent>
          </Tooltip>

          <div className="flex items-center gap-0.5">
            <Tooltip>
              <TooltipTrigger asChild>
                <button
                  type="button"
                  disabled={isGenerating}
                  onClick={onStartEdit}
                  aria-label="Edit message"
                  className="inline-flex h-6 w-6 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:pointer-events-none disabled:opacity-40"
                >
                  <Pencil className="h-3 w-3" />
                </button>
              </TooltipTrigger>
              <TooltipContent side="top" className="text-xs">
                Edit message
              </TooltipContent>
            </Tooltip>

            <Tooltip>
              <TooltipTrigger asChild>
                <button
                  type="button"
                  onClick={onCopy}
                  aria-label="Copy message"
                  className="inline-flex h-6 w-6 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                >
                  {isCopied ? (
                    <Check className="h-3 w-3 text-primary" />
                  ) : (
                    <Copy className="h-3 w-3" />
                  )}
                </button>
              </TooltipTrigger>
              <TooltipContent side="top" className="text-xs">
                {isCopied ? "Copied" : "Copy message"}
              </TooltipContent>
            </Tooltip>

            <Tooltip>
              <TooltipTrigger asChild>
                <button
                  type="button"
                  disabled={isGenerating}
                  onClick={onDelete}
                  aria-label="Delete message pair"
                  className="inline-flex h-6 w-6 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-destructive disabled:pointer-events-none disabled:opacity-40"
                >
                  <Trash2 className="h-3 w-3" />
                </button>
              </TooltipTrigger>
              <TooltipContent side="top" className="text-xs">
                Delete message pair
              </TooltipContent>
            </Tooltip>
          </div>
        </div>
      )}
    </div>
  )
})

interface AssistantMessageRowProps {
  message: AgentMessage
  isStreaming: boolean
  isCopied: boolean
  canRevert?: boolean
  onRevert?: () => void
  onCopy: () => void
  onDelete: () => void
  onApprove: (approvalId: string, decision: ApprovalDecision) => Promise<void>
  onSubmitAnswers: (requestId: string, answers: string[]) => Promise<void>
}

const AssistantMessageRow = memo(function AssistantMessageRow({
  message,
  isStreaming,
  isCopied,
  canRevert,
  onRevert,
  onCopy,
  onDelete,
  onApprove,
  onSubmitAnswers,
}: AssistantMessageRowProps) {
  const hasParts = Boolean(message.parts && message.parts.length > 0)
  const segments = useMemo(
    () => (hasParts ? groupAssistantParts(message.parts) : []),
    [hasParts, message.parts]
  )

  const estimatedTokens = useMemo(() => {
    const textLen = message.content?.length ?? 0
    return textLen > 0 ? Math.ceil(textLen / 4) : 0
  }, [message.content])

  const durationSec =
    message.durationMs && message.durationMs > 0 ? message.durationMs / 1000 : null
  const tokensPerSec =
    estimatedTokens > 0 && durationSec && durationSec > 0
      ? (estimatedTokens / durationSec).toFixed(1)
      : null

  return (
    <div
      className="group/assistant flex w-full min-w-0 flex-col items-start pb-5"
      data-timeline-row-kind="message"
      data-message-role="assistant"
      data-message-id={message.id}
    >
      <div className="w-full min-w-0 px-1 py-0.5 space-y-2.5">
        {hasParts ? (
          segments.map((segment, segIdx) => {
            const isLastSegment = segIdx === segments.length - 1
            if (segment.kind === "work") {
              return (
                <WorkingSection
                  key={segment.key}
                  parts={segment.parts}
                  isStreaming={isStreaming && isLastSegment}
                  isMessageStreaming={isStreaming}
                  startedAt={segIdx === 0 ? message.createdAt : undefined}
                  totalDurationMs={segments.length === 1 ? message.durationMs : undefined}
                  onApprove={onApprove}
                />
              )
            }

            const { part } = segment
            switch (part.type) {
              case "handoff_divider":
                return (
                  <div
                    key={segment.key}
                    className="my-1.5 flex items-center gap-2 text-[11px] text-muted-foreground"
                  >
                    <div className="h-px flex-1 bg-border/70" />
                    <span className="inline-flex items-center gap-1.5 rounded-full border border-border/70 bg-muted/40 px-2.5 py-0.5">
                      <ArrowRightLeft className="h-3 w-3 text-primary" />
                      <span>
                        Switched from <strong>{part.fromAgentName}</strong> to{" "}
                        <strong>{part.toAgentName}</strong> · {part.coveredTurns} turn
                        {part.coveredTurns === 1 ? "" : "s"} handed off
                        {part.omittedItems > 0 ? ` (${part.omittedItems} older omitted)` : ""}
                      </span>
                    </span>
                    <div className="h-px flex-1 bg-border/70" />
                  </div>
                )
              case "plan":
                return <PlanCard key={segment.key} steps={part.steps} />
              case "ask_user":
                return (
                  <AskUserCard
                    key={segment.key}
                    requestId={part.requestId}
                    questions={part.questions}
                    answers={part.answers}
                    status={part.status}
                    onSubmit={onSubmitAnswers}
                  />
                )
              case "research":
                return (
                  <ResearchProgressCard
                    key={segment.key}
                    part={part}
                    sources={message.sources}
                  />
                )
              case "html_render":
                return (
                  <HtmlRenderFrame
                    key={segment.key}
                    id={part.id}
                    title={part.title}
                    html={part.html}
                    height={part.height}
                  />
                )
              case "text":
                if (!part.text) return null
                return (
                  <MessageContent
                    key={segment.key}
                    content={part.text}
                    isUser={false}
                    isStreaming={isStreaming && isLastSegment}
                    sources={message.sources}
                    hideSourcesFooter
                  />
                )
              default:
                return null
            }
          })
        ) : message.content ? (
          <MessageContent
            content={message.content}
            isUser={false}
            isStreaming={isStreaming}
            sources={message.sources}
            hideSourcesFooter
          />
        ) : isStreaming ? (
          <WorkingSection parts={[]} isStreaming={true} startedAt={message.createdAt} />
        ) : null}

        {/* Unified SourcesFooter with bank:// & web citations */}
        {message.sources && Object.keys(message.sources).length > 0 && (
          <SourcesFooter sources={message.sources} />
        )}

        {/* Integrated T3 Code assistant footer + In-Flo lower metadata strip (no fork button) */}
        {!isStreaming && (
          <div className="mt-2 flex flex-wrap items-center gap-x-2 gap-y-1 pt-0.5 text-xs text-muted-foreground tabular-nums">
            {/* Compact T3-style Copy & Delete actions */}
            <div className="flex items-center gap-0.5 -ml-1">
              {message.content && (
                <Tooltip>
                  <TooltipTrigger asChild>
                    <button
                      type="button"
                      onClick={onCopy}
                      aria-label="Copy message"
                      className="inline-flex h-6 w-6 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                    >
                      {isCopied ? (
                        <Check className="h-3 w-3 text-primary" />
                      ) : (
                        <Copy className="h-3 w-3" />
                      )}
                    </button>
                  </TooltipTrigger>
                  <TooltipContent side="top" className="text-xs">
                    {isCopied ? "Copied" : "Copy message"}
                  </TooltipContent>
                </Tooltip>
              )}

              <Tooltip>
                <TooltipTrigger asChild>
                  <button
                    type="button"
                    onClick={onDelete}
                    aria-label="Delete message pair"
                    className="inline-flex h-6 w-6 items-center justify-center rounded-md text-muted-foreground opacity-0 transition-all hover:bg-accent hover:text-destructive focus-visible:opacity-100 group-hover/assistant:opacity-100"
                  >
                    <Trash2 className="h-3 w-3" />
                  </button>
                </TooltipTrigger>
                <TooltipContent side="top" className="text-xs">
                  Delete message pair
                </TooltipContent>
              </Tooltip>

              {canRevert && onRevert && (
                <Tooltip>
                  <TooltipTrigger asChild>
                    <button
                      type="button"
                      onClick={onRevert}
                      aria-label="Revert workspace and thread to here"
                      className="inline-flex h-6 items-center gap-1 rounded-md px-1.5 text-[11px] text-muted-foreground opacity-0 transition-all hover:bg-accent hover:text-foreground focus-visible:opacity-100 group-hover/assistant:opacity-100"
                    >
                      <RotateCcw className="h-3 w-3" />
                      <span>Revert to here</span>
                    </button>
                  </TooltipTrigger>
                  <TooltipContent side="top" className="text-xs">
                    Restore workspace files & conversation to this checkpoint
                  </TooltipContent>
                </Tooltip>
              )}
            </div>

            {/* Timestamp / Date */}
            <Tooltip>
              <TooltipTrigger asChild>
                <span className="cursor-default text-xs text-muted-foreground">
                  {formatDayAwareTimestamp(message.createdAt)}
                </span>
              </TooltipTrigger>
              <TooltipContent side="top" className="text-xs">
                {formatFullTimestampTooltip(message.createdAt)}
              </TooltipContent>
            </Tooltip>

            {/* Existing In-Flo Lower Metadata Strip: Model (Provider) · Tokens · Speed · Duration */}
            {message.model && (
              <>
                <span aria-hidden="true" className="text-muted-foreground/45">
                  ·
                </span>
                <span className="inline-flex items-center gap-1">
                  <Brain className="h-3 w-3 shrink-0 text-icon-muted" />
                  <span>
                    {message.model} ({message.provider || "unknown"})
                  </span>
                </span>
              </>
            )}

            {estimatedTokens > 0 && (
              <>
                <span aria-hidden="true" className="text-muted-foreground/45">
                  ·
                </span>
                <span className="inline-flex items-center gap-1">
                  <Cpu className="h-3 w-3 shrink-0 text-icon-muted" />
                  <span>{estimatedTokens} tokens</span>
                </span>
              </>
            )}

            {tokensPerSec && (
              <>
                <span aria-hidden="true" className="text-muted-foreground/45">
                  ·
                </span>
                <span className="inline-flex items-center gap-1">
                  <Gauge className="h-3 w-3 shrink-0 text-icon-muted" />
                  <span>{tokensPerSec} tok/s</span>
                </span>
              </>
            )}

            {durationSec !== null && (
              <>
                <span aria-hidden="true" className="text-muted-foreground/45">
                  ·
                </span>
                <span className="inline-flex items-center gap-1">
                  <Clock className="h-3 w-3 shrink-0 text-icon-muted" />
                  <span>{durationSec.toFixed(1)}s</span>
                </span>
              </>
            )}
          </div>
        )}
      </div>
    </div>
  )
})
