"use client"

import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from "react"
import { ArrowDown } from "lucide-react"
import type { AgentMessage } from "@/shared/contracts/chat/messages"
import type { CheckpointSummary } from "@/shared/contracts/runs/status"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { Button } from "@/components/ui/button"
import { useChat, useLiveMessages } from "@/features/chat/use-chat"
import { type AssistantQuote } from "@/shared/chat/composer-citation"
import { AssistantSelectionAction } from "@/features/chat/messages/actions/assistant-selection-action"
import { useAssistantQuoteHighlight } from "@/features/chat/messages/citations/assistant-quote-navigation"
import { WorkingSection } from "@/features/chat/messages/activity/working-section"
import { TooltipProvider } from "@/components/ui/tooltip"
import { UserMessageRow } from "@/features/chat/messages/rows/user-message-row"
import { AssistantMessageRow } from "@/features/chat/messages/rows/assistant-message-row"

const EMPTY_MESSAGES: AgentMessage[] = []

interface MessageListProps {
  threadId: string
  isLoading: boolean
  viewportRef: RefObject<HTMLDivElement | null>
  quoteRequest: AssistantQuote | null
}

export function MessageList({ threadId, isLoading, viewportRef, quoteRequest }: MessageListProps) {
  const messages = useLiveMessages(threadId) ?? EMPTY_MESSAGES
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
  } = useChat((state) => ({
    currentThread: state.currentThread,
    activeRunThreadId: state.activeRunThreadId,
    editAndResendMessage: state.editAndResendMessage,
    deleteMessagePair: state.deleteMessagePair,
    rollbackToTurn: state.rollbackToTurn,
    submitApproval: state.submitApproval,
    submitAnswers: state.submitAnswers,
    isGenerating: state.isGenerating,
  }))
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

  const isNearBottom = useCallback(() => {
    const container = viewportRef.current
    if (!container) return true
    return container.scrollHeight - container.scrollTop - container.clientHeight < 120
  }, [viewportRef])

  const scrollToBottomInstant = useCallback(() => {
    const container = viewportRef.current
    if (!container) return
    container.scrollTop = container.scrollHeight - container.clientHeight
  }, [viewportRef])

  const scrollToBottomSmooth = useCallback(() => {
    userHasScrolledUp.current = false
    setShowScrollToBottom(false)
    messagesEndRef.current?.scrollIntoView({ behavior: "smooth" })
  }, [])

  useEffect(() => {
    setMounted(true)
  }, [])

  useEffect(() => {
    const container = viewportRef.current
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
  }, [mounted, viewportRef, isNearBottom])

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

  const pauseAutoScroll = useCallback(() => {
    userHasScrolledUp.current = true
  }, [])
  useAssistantQuoteHighlight(mounted ? quoteRequest : null, viewportRef, pauseAutoScroll)

  const handleCopy = useCallback((id: string, text: string) => {
    if (!navigator.clipboard) return
    void navigator.clipboard.writeText(text)
    setCopiedMessageId(id)
    setTimeout(() => {
      setCopiedMessageId((prev) => (prev === id ? null : prev))
    }, 1500)
  }, [])

  const cancelEdit = useCallback(() => setEditingMessageId(null), [])
  const saveEdit = useCallback(
    (id: string, content: string) => {
      void editAndResendMessage(id, content)
      setEditingMessageId(null)
    },
    [editAndResendMessage]
  )
  const handleRequestRevert = useCallback(
    (runId: string) => {
      const cp = checkpointsByRunId.get(runId)
      if (!cp) return
      const laterFiles = Array.from(
        new Set(
          (currentThread?.checkpoints || [])
            .filter((c) => c.status === "ready" && c.runOrdinal > cp.runOrdinal)
            .flatMap((c) => c.filesChanged)
        )
      )
      setRevertTarget({ runOrdinal: cp.runOrdinal, affectedFiles: laterFiles })
    },
    [checkpointsByRunId, currentThread?.checkpoints]
  )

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
            const isStreamingThis = isLast && message.role === "assistant" && isCurrentThreadGenerating

            if (message.role === "user") {
              return (
                <UserMessageRow
                  key={message.id}
                  message={message}
                  isEditing={editingMessageId === message.id}
                  isCopied={copiedMessageId === message.id}
                  isGenerating={isCurrentThreadGenerating}
                  onStartEdit={setEditingMessageId}
                  onCancelEdit={cancelEdit}
                  onSaveEdit={saveEdit}
                  onCopy={handleCopy}
                  onDelete={deleteMessagePair}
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
                onRevert={handleRequestRevert}
                onCopy={handleCopy}
                onDelete={deleteMessagePair}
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

      {currentThread && <AssistantSelectionAction viewportRef={viewportRef} threadId={currentThread.id} />}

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
              {revertTarget?.runOrdinal}, removes later turns from this thread, and resets any external ACP
              agent session to start cleanly from here.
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
            <Button variant="ghost" disabled={reverting} onClick={() => setRevertTarget(null)}>
              Cancel
            </Button>
            <Button
              variant="destructive"
              disabled={reverting}
              onClick={async () => {
                if (!revertTarget) return
                setReverting(true)
                try {
                  const ok = await rollbackToTurn(revertTarget.runOrdinal)
                  if (ok) setRevertTarget(null)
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
