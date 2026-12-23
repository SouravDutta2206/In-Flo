import { memo, useMemo } from "react"
import { ArrowRightLeft, Brain, Check, Clock, Copy, Cpu, Gauge, RotateCcw, Trash2 } from "lucide-react"
import type { AgentMessage } from "@/shared/contracts/chat/messages"
import type { ApprovalDecision } from "@/shared/contracts/agents/configuration"
import { assistantMessageAnchor } from "@/shared/chat/composer-citation"
import { MessageContent } from "@/features/chat/messages/rendering/message-content"
import { SourcesFooter } from "@/features/chat/messages/citations/sources-footer"
import { WorkingSection } from "@/features/chat/messages/activity/working-section"
import {
  groupAssistantParts,
  type HandoffDividerPart,
  type WorkSectionPart,
} from "@/features/chat/messages/activity/work-summary"
import { PlanCard } from "@/features/chat/messages/activity/plan-card"
import { AskUserCard } from "@/features/chat/interactions/ask-user-card"
import { ResearchProgressCard } from "@/features/chat/messages/activity/research-progress-card"
import { HtmlRenderFrame } from "@/features/chat/messages/rendering/html-render-frame"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { formatDayAwareTimestamp, formatFullTimestampTooltip } from "@/features/chat/messages/rows/timestamps"
import { cn } from "@/lib/utils"

const EMPTY_PARTS: WorkSectionPart[] = []

export function HandoffDivider({ part, className }: { part: HandoffDividerPart; className?: string }) {
  return (
    <div
      data-timeline-row-kind="handoff-divider"
      className={cn("my-1.5 flex w-full items-center gap-2 text-[11px] text-muted-foreground", className)}
    >
      <div className="h-px flex-1 bg-border/70" />
      <span className="inline-flex min-w-0 items-center gap-1.5 rounded-md border border-border bg-transparent px-2.5 py-0.5">
        <ArrowRightLeft className="h-3 w-3 shrink-0 text-info" />
        <span>
          Switched from <strong>{part.fromAgentName}</strong> to <strong>{part.toAgentName}</strong> ·{" "}
          {part.coveredTurns} turn{part.coveredTurns === 1 ? "" : "s"} handed off
          {part.omittedItems > 0 ? ` (${part.omittedItems} older omitted)` : ""}
        </span>
      </span>
      <div className="h-px flex-1 bg-border/70" />
    </div>
  )
}

export interface AssistantMessageRowProps {
  message: AgentMessage
  isStreaming: boolean
  isCopied: boolean
  hideHandoffDivider?: boolean
  canRevert?: boolean
  onRevert?: (runId: string) => void
  onCopy: (id: string, text: string) => void
  onDelete: (id: string) => Promise<void>
  onApprove: (approvalId: string, decision: ApprovalDecision) => Promise<void>
  onSubmitAnswers: (requestId: string, answers: string[]) => Promise<void>
}

export const AssistantMessageRow = memo(function AssistantMessageRow({
  message,
  isStreaming,
  isCopied,
  hideHandoffDivider = false,
  canRevert,
  onRevert,
  onCopy,
  onDelete,
  onApprove,
  onSubmitAnswers,
}: AssistantMessageRowProps) {
  const visibleParts = useMemo(
    () =>
      hideHandoffDivider
        ? (message.parts ?? []).filter((part) => part.type !== "handoff_divider")
        : (message.parts ?? []),
    [hideHandoffDivider, message.parts]
  )
  const hasParts = visibleParts.length > 0
  const segments = useMemo(
    () =>
      hasParts ? groupAssistantParts(visibleParts, { isStreaming, fallbackContent: message.content }) : [],
    [hasParts, visibleParts, message.content, isStreaming]
  )
  const workSegmentCount = useMemo(() => segments.filter((s) => s.kind === "work").length, [segments])

  const estimatedTokens = useMemo(() => {
    const textLen = message.content?.length ?? 0
    return textLen > 0 ? Math.ceil(textLen / 4) : 0
  }, [message.content])

  const durationSec = message.durationMs && message.durationMs > 0 ? message.durationMs / 1000 : null
  const tokensPerSec =
    estimatedTokens > 0 && durationSec && durationSec > 0 ? (estimatedTokens / durationSec).toFixed(1) : null

  return (
    <div
      className="group/assistant flex w-full min-w-0 scroll-mt-8 flex-col items-start pb-2.5"
      id={assistantMessageAnchor(message.id)}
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
                  totalDurationMs={workSegmentCount === 1 ? message.durationMs : undefined}
                  onApprove={onApprove}
                />
              )
            }

            const { part } = segment
            switch (part.type) {
              case "handoff_divider":
                return <HandoffDivider key={segment.key} part={part} />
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
                return <ResearchProgressCard key={segment.key} part={part} sources={message.sources} />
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
                    assistantQuoteSourceId={message.role === "assistant" ? message.id : undefined}
                    assistantQuoteSection={segment.key}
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
            assistantQuoteSourceId={message.role === "assistant" ? message.id : undefined}
            hideSourcesFooter
          />
        ) : isStreaming ? (
          <WorkingSection parts={EMPTY_PARTS} isStreaming={true} startedAt={message.createdAt} />
        ) : null}

        {/* Unified SourcesFooter with bank:// & web citations */}
        {message.sources && Object.keys(message.sources).length > 0 && (
          <SourcesFooter content={message.content} sources={message.sources} />
        )}

        {/* Integrated T3 Code assistant footer + In-Flo lower metadata strip (no fork button) */}
        {!isStreaming && (
          <div className="mt-2 flex flex-wrap items-center gap-x-2 gap-y-1 pt-0.5 tabular-nums text-[11px] text-[#8d8d8d]">
            {/* Compact T3-style Copy & Delete actions */}
            <div className="flex items-center gap-0.5 -ml-1">
              {message.content && (
                <Tooltip>
                  <TooltipTrigger asChild>
                    <button
                      type="button"
                      onClick={() => onCopy(message.id, message.content)}
                      aria-label="Copy message"
                      className="inline-flex h-6 w-6 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                    >
                      {isCopied ? <Check className="h-3 w-3 text-primary" /> : <Copy className="h-3 w-3" />}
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
                    onClick={() => void onDelete(message.id)}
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

              {canRevert && onRevert && message.runId && (
                <Tooltip>
                  <TooltipTrigger asChild>
                    <button
                      type="button"
                      onClick={() => onRevert(message.runId!)}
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
                <span className="cursor-default">{formatDayAwareTimestamp(message.createdAt)}</span>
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
                <span className="inline-flex min-w-0 items-center gap-1">
                  <Brain className="h-3 w-3 shrink-0 text-icon-muted" />
                  <span className="min-w-0 break-words">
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
