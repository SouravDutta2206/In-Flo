import { memo, useLayoutEffect, useRef, useState } from "react"
import { Check, Copy, Pencil, Trash2 } from "lucide-react"
import type { AgentMessage } from "@/shared/contracts/chat/messages"
import { cn } from "@/lib/utils"
import { MessageContent } from "@/features/chat/messages/rendering/message-content"
import { EditMessageInput } from "@/features/chat/composer/edit-message-input"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { formatDayAwareTimestamp, formatFullTimestampTooltip } from "@/features/chat/messages/rows/timestamps"
export const COLLAPSED_USER_MESSAGE_THRESHOLD_PX = 188
export const COLLAPSED_USER_MESSAGE_FADE_MASK =
  "linear-gradient(to bottom, black calc(100% - 1.75rem), transparent)"

export interface UserMessageRowProps {
  message: AgentMessage
  isEditing: boolean
  isCopied: boolean
  isGenerating: boolean
  onStartEdit: (id: string) => void
  onCancelEdit: () => void
  onSaveEdit: (id: string, newContent: string) => void
  onCopy: (id: string, text: string) => void
  onDelete: (id: string) => Promise<void>
}

export const UserMessageRow = memo(function UserMessageRow({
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
      className="group flex flex-col items-end gap-[3px] pb-0"
      data-timeline-row-kind="message"
      data-message-role="user"
      data-message-id={message.id}
    >
      <div
        data-user-message-bubble=""
        className={cn(
          "relative min-w-0 p-3 text-message-foreground break-words rounded-[9px] bg-[#212121]",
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
            isCopied ? "opacity-100" : "opacity-0 focus-within:opacity-100 group-hover:opacity-100"
          )}
        >
          <Tooltip>
            <TooltipTrigger asChild>
              <span className="cursor-default tabular-nums text-[11px] text-[#8d8d8d]">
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
                  onClick={() => onStartEdit(message.id)}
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

            <Tooltip>
              <TooltipTrigger asChild>
                <button
                  type="button"
                  disabled={isGenerating}
                  onClick={() => void onDelete(message.id)}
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
