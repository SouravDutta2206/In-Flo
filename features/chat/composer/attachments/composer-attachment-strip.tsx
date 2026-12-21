"use client"

import * as React from "react"
import { ChevronRight, Loader2, Paperclip, X } from "lucide-react"
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible"
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip"
import { FileEntryIcon } from "@/components/files/file-entry-icon"
import { cn } from "@/lib/utils"
import { formatTokens } from "@/shared/formatting/numbers"
import type { UploadedFileContext } from "@/shared/contracts/documents"

const MAX_INLINE_ATTACHMENTS = 3

/**
 * T3 Code ComposerAttachButton:
 * Ghost icon trigger with Paperclip icon shifted 1px down to optically center on the footer row.
 */
export function ComposerAttachButton({
  isUploading,
  disabled,
  onClick,
}: {
  isUploading: boolean
  disabled?: boolean
  onClick: () => void
}) {
  return (
    <TooltipProvider delayDuration={350}>
      <Tooltip>
        <TooltipTrigger asChild>
          <button
            type="button"
            disabled={disabled || isUploading}
            onPointerDown={(e) => e.preventDefault()}
            onClick={onClick}
            aria-label="Attach files"
            className={cn(
              "inline-flex shrink-0 cursor-pointer items-center justify-center outline-none transition-colors h-[29px] w-[29px] rounded-[5px] text-[#aeaeae] hover:text-foreground",
              "hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
              "disabled:pointer-events-none disabled:opacity-50"
            )}
          >
            {isUploading ? (
              <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
            ) : (
              <Paperclip className="h-4 w-4 translate-y-px" aria-hidden="true" />
            )}
          </button>
        </TooltipTrigger>
        <TooltipContent side="top" className="text-xs">
          Attach files (PDF, Markdown, TXT, code)
        </TooltipContent>
      </Tooltip>
    </TooltipProvider>
  )
}

/**
 * T3 Code ComposerAttachmentFileList:
 * Clean inline file rows inside the composer body above the prompt editor.
 * Shows up to 3 documents inline; with more than 3, collapses into an expandable
 * bounded scrollable list so the composer window height stays limited.
 */
export function ComposerAttachmentFileList({
  files,
  uploadingNames = [],
  onOpen,
  onRemove,
  onClearAll,
}: {
  files: UploadedFileContext[]
  uploadingNames?: string[]
  onOpen: (file: UploadedFileContext) => void
  onRemove: (file: UploadedFileContext) => void
  onClearAll?: () => void
}) {
  const totalCount = files.length + uploadingNames.length
  const isCollapsible = totalCount > MAX_INLINE_ATTACHMENTS
  const [isExpanded, setIsExpanded] = React.useState(false)

  React.useEffect(() => {
    if (!isCollapsible && isExpanded) {
      setIsExpanded(false)
    }
  }, [isCollapsible, isExpanded])

  if (totalCount === 0) return null

  const totalTokens = files.reduce((sum, file) => sum + (file.tokens ?? 0), 0)
  const totalPages = files.reduce((sum, file) => sum + (file.pageCount ?? 0), 0)
  const totalChunks = files.reduce((sum, file) => sum + (file.chunks ?? 0), 0)
  const countSummary = totalPages > 0 ? `${totalPages}p` : `${totalChunks} chunks`

  const summaryMeta =
    uploadingNames.length > 0
      ? files.length > 0
        ? `${formatTokens(totalTokens)} tokens · Processing ${uploadingNames.length}…`
        : `Processing ${uploadingNames.length}…`
      : `${formatTokens(totalTokens)} tokens · ${countSummary}`

  const rows = (
    <>
      {files.map((file) => (
        <div
          key={file.id}
          className="group flex min-w-0 items-center gap-2 rounded-md px-1 py-0.5 text-sm text-foreground transition-colors hover:bg-accent/50"
        >
          <button
            type="button"
            onClick={() => onOpen(file)}
            aria-label={`Open attachment: ${file.name}`}
            className="flex min-w-0 flex-1 items-center gap-2 rounded text-left focus-visible:outline focus-visible:outline-1 focus-visible:outline-current"
          >
            <FileEntryIcon pathValue={file.name} kind="file" className="h-3.5 w-3.5 shrink-0" />
            <span className="min-w-0 flex-1 truncate text-xs font-medium" title={file.name}>
              {file.name}
            </span>
            <span className="shrink-0 text-2xs tabular-nums text-secondary-label">
              {formatTokens(file.tokens)} tokens ·{" "}
              {typeof file.pageCount === "number" && file.pageCount > 0
                ? `${file.pageCount}p`
                : `${file.chunks} chunks`}
            </span>
          </button>
          <button
            type="button"
            onClick={() => onRemove(file)}
            aria-label={`Remove ${file.name}`}
            className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
          >
            <X className="h-3 w-3" />
          </button>
        </div>
      ))}

      {uploadingNames.map((name, idx) => (
        <div
          key={`uploading-${name}-${idx}`}
          className="flex min-w-0 items-center gap-2 rounded-md px-1 py-0.5 text-xs text-muted-foreground"
        >
          <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-info" />
          <span className="min-w-0 flex-1 truncate">{name}</span>
          <span className="shrink-0 text-2xs text-secondary-label">Processing…</span>
        </div>
      ))}
    </>
  )

  if (isCollapsible) {
    return (
      <Collapsible
        open={isExpanded}
        onOpenChange={setIsExpanded}
        data-composer-attachment-list="true"
        data-composer-attachment-collapsible="true"
        className="mb-2.5 flex flex-col border-b pb-2 border-[#323232]"
      >
        <div className="flex min-w-0 items-center gap-1.5">
          <CollapsibleTrigger
            type="button"
            onPointerDown={(e) => e.preventDefault()}
            className="flex min-w-0 flex-1 items-center gap-1.5 rounded-md px-1 py-1 text-left text-xs text-foreground transition-colors hover:bg-accent/50"
          >
            <ChevronRight
              className={cn(
                "h-3.5 w-3.5 shrink-0 text-muted-foreground transition-transform duration-150",
                isExpanded && "rotate-90"
              )}
              aria-hidden="true"
            />
            {uploadingNames.length > 0 ? (
              <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-info" aria-hidden="true" />
            ) : (
              <Paperclip className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
            )}
            <span className="truncate font-medium">{totalCount} documents attached</span>
            <span className="shrink-0 text-2xs tabular-nums text-secondary-label">{summaryMeta}</span>
          </CollapsibleTrigger>

          {files.length > 0 && onClearAll && (
            <button
              type="button"
              onClick={onClearAll}
              className="shrink-0 rounded px-1.5 py-0.5 text-3xs font-medium text-muted-foreground transition-colors hover:bg-accent/50 hover:text-destructive"
            >
              Remove all
            </button>
          )}
        </div>

        <CollapsibleContent className="mt-1">
          <div
            data-composer-attachment-scroll="true"
            className="flex max-h-40 flex-col gap-1 overflow-y-auto overscroll-contain pr-1"
          >
            {rows}
          </div>
        </CollapsibleContent>
      </Collapsible>
    )
  }

  return (
    <div
      data-composer-attachment-list="true"
      className="mb-2.5 flex flex-col gap-1 border-b pb-2 border-[#323232]"
    >
      {rows}

      {files.length > 1 && onClearAll && (
        <div className="flex justify-end pt-0.5">
          <button
            type="button"
            onClick={onClearAll}
            className="text-3xs font-medium text-muted-foreground transition-colors hover:text-destructive"
          >
            Remove all ({files.length})
          </button>
        </div>
      )}
    </div>
  )
}
