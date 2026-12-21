import { memo, useLayoutEffect, useRef, useState } from "react"
import { Check, Copy, ImageIcon, Pencil, Trash2 } from "lucide-react"
import type { AgentMessage, MessagePart } from "@/shared/contracts/chat/messages"
import { cn } from "@/lib/utils"
import { FileEntryIcon } from "@/components/files/file-entry-icon"
import { formatAttachmentSize } from "@/shared/documents/chat-attachment-policy"
import { rawAttachmentUrl, type AttachmentScope } from "@/features/chat/composer/attachments/attachment-url"
import { MessageContent } from "@/features/chat/messages/rendering/message-content"
import { EditMessageInput } from "@/features/chat/composer/edit-message-input"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { formatDayAwareTimestamp, formatFullTimestampTooltip } from "@/features/chat/messages/rows/timestamps"
export const COLLAPSED_USER_MESSAGE_THRESHOLD_PX = 188
export const COLLAPSED_USER_MESSAGE_FADE_MASK =
  "linear-gradient(to bottom, black calc(100% - 1.75rem), transparent)"

type AttachmentPart = Extract<MessagePart, { type: "attachment" }>
const attachmentChipClassName =
  "inline-flex max-w-[220px] items-center gap-1.5 rounded-[5px] border border-[#343434] bg-[#2a2a2a] px-2 py-0.5 text-left text-[11.5px] text-foreground transition-colors hover:border-[#4a4a4a] hover:bg-[#323232]"

function SavedAttachmentChip({
  part,
  rawUrl,
  onOpen,
}: {
  part: AttachmentPart
  rawUrl?: string
  onOpen?: (fileId: string, name: string) => void
}) {
  const [failed, setFailed] = useState(false)
  return (
    <button
      type="button"
      disabled={!rawUrl}
      onClick={() => onOpen?.(part.fileId, part.name)}
      title={`Open ${part.name}`}
      className={attachmentChipClassName}
    >
      {rawUrl && !failed ? (
        <img
          src={rawUrl}
          alt={part.name}
          className="h-5 w-5 shrink-0 rounded object-cover"
          onError={() => setFailed(true)}
        />
      ) : (
        <ImageIcon className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
      )}
      <span className="truncate font-medium">{part.name}</span>
      {failed ? (
        <span className="shrink-0 text-[10.5px] text-muted-foreground">Unavailable</span>
      ) : part.sizeBytes ? (
        <span className="shrink-0 text-[10.5px] tabular-nums text-muted-foreground">
          · {formatAttachmentSize(part.sizeBytes)}
        </span>
      ) : null}
    </button>
  )
}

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
  onOpenAttachment?: (fileId: string, name: string) => void
  attachmentScope?: AttachmentScope
  attachmentsPending?: boolean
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
  onOpenAttachment,
  attachmentScope,
  attachmentsPending,
}: UserMessageRowProps) {
  const contentRef = useRef<HTMLDivElement>(null)
  const [canCollapse, setCanCollapse] = useState(false)
  const [expanded, setExpanded] = useState(false)
  const attachmentParts = (message.parts || []).filter(
    (part): part is AttachmentPart => part.type === "attachment"
  )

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
            {attachmentParts.length > 0 && (
              <div data-message-attachments="true" className="mb-2 flex flex-wrap items-center gap-1.5">
                {attachmentParts.map((part) => {
                  if (part.kind === "image") {
                    const rawUrl = attachmentsPending
                      ? undefined
                      : rawAttachmentUrl(part.fileId, attachmentScope)
                    return (
                      <SavedAttachmentChip
                        key={rawUrl ?? part.fileId}
                        part={part}
                        rawUrl={rawUrl}
                        onOpen={onOpenAttachment}
                      />
                    )
                  }
                  return (
                    <button
                      key={part.fileId}
                      type="button"
                      onClick={() => onOpenAttachment?.(part.fileId, part.name)}
                      title={`Open ${part.name}`}
                      className={attachmentChipClassName}
                    >
                      <FileEntryIcon pathValue={part.name} kind="file" className="h-3 w-3 shrink-0" />
                      <span className="truncate font-medium">{part.name}</span>
                      {typeof part.pageCount === "number" && part.pageCount > 0 && (
                        <span className="shrink-0 text-[10.5px] tabular-nums text-muted-foreground">
                          · {part.pageCount}p
                        </span>
                      )}
                    </button>
                  )
                })}
              </div>
            )}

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
