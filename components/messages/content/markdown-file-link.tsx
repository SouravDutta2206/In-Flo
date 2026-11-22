"use client"

import React, { memo } from "react"
import { FileEntryIcon } from "@/components/right-panel/files/file-entry-icon"
import { cn } from "@/lib/utils"

interface MarkdownFileLinkProps {
  path: string
  line?: number | null
  label?: React.ReactNode
  onOpen: (target: { path: string; line: number | null }) => void
  className?: string
}

function getFileBasename(filePath: string): string {
  const normalized = filePath.replace(/\\/g, "/")
  const parts = normalized.split("/").filter(Boolean)
  return parts[parts.length - 1] || normalized
}

/**
 * T3 Code-style inline workspace file chip for chat prose & work logs.
 * Clicking opens the file directly in the Right Panel file viewer at the target line.
 */
export const MarkdownFileLink = memo(function MarkdownFileLink({
  path,
  line,
  label,
  onOpen,
  className,
}: MarkdownFileLinkProps) {
  const basename = getFileBasename(path)
  const defaultLabel = line ? `${basename}:${line}` : basename
  const tooltip = line ? `${path}:${line}` : path

  return (
    <button
      type="button"
      dir="ltr"
      title={`Open ${tooltip}`}
      onClick={(e) => {
        e.preventDefault()
        e.stopPropagation()
        onOpen({ path, line: line ?? null })
      }}
      className={cn(
        "chat-markdown-file-link align-baseline focus-visible:outline-2 focus-visible:outline-ring",
        className
      )}
    >
      <FileEntryIcon
        pathValue={path}
        kind="file"
        className="h-[0.95em] w-[0.95em] shrink-0"
      />
      <span
        data-slot="context-chip-label"
        className="min-w-0 truncate underline-offset-[0.2em]"
      >
        {label ?? defaultLabel}
      </span>
    </button>
  )
})
