"use client"

import { useEffect, useState, type ReactNode } from "react"
import { Download, FileWarning, Loader2, Maximize2, Minus, Plus, RotateCcw, Search, X } from "lucide-react"
import { cn } from "@/lib/utils"
import { runWorker } from "./runtime/preview-utils"
import type { TextResults } from "./runtime/text-preview.worker"

export function useParsedFile<K extends keyof TextResults>(kind: K, content: string) {
  const [result, setResult] = useState<{ kind: K; content: string; value?: TextResults[K]; error?: string }>()
  useEffect(() => {
    const ctrl = new AbortController()
    const worker = new Worker(new URL("./runtime/text-preview.worker.ts", import.meta.url))
    void runWorker<TextResults[K]>(worker, { kind, content }, ctrl.signal)
      .then((value) => {
        if (!ctrl.signal.aborted) setResult({ kind, content, value })
      })
      .catch((error) => {
        if (!ctrl.signal.aborted) setResult({ kind, content, error: error.message })
      })
    return () => ctrl.abort()
  }, [kind, content])
  return result?.kind === kind ? result : { value: undefined, error: undefined }
}

export function ToolbarIconButton({
  label,
  pressed,
  disabled,
  onClick,
  children,
}: {
  label: string
  pressed?: boolean
  disabled?: boolean
  onClick: () => void
  children: ReactNode
}) {
  return (
    <button
      type="button"
      title={label}
      aria-label={label}
      aria-pressed={pressed}
      disabled={disabled}
      onClick={onClick}
      className={cn(
        "h-7 w-7 inline-flex items-center justify-center rounded-md transition-colors shrink-0 disabled:opacity-35 disabled:pointer-events-none",
        pressed
          ? "text-foreground bg-[#252525]"
          : "text-muted-foreground hover:text-foreground hover:bg-accent/70"
      )}
    >
      {children}
    </button>
  )
}

export function ViewerLoading({ label = "Loading preview…" }: { label?: string }) {
  return (
    <div
      role="status"
      className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 p-6 text-xs text-muted-foreground"
    >
      <Loader2 className="h-4 w-4 animate-spin" />
      <span>{label}</span>
    </div>
  )
}

export function ViewerEmpty({ title, description }: { title: string; description?: string }) {
  return (
    <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-1.5 px-6 text-center text-xs text-muted-foreground">
      <p className="font-medium text-foreground/85">{title}</p>
      {description && <p className="max-w-sm leading-relaxed">{description}</p>}
    </div>
  )
}

export function ViewerError({
  title = "Unable to preview this file",
  message,
  downloadUrl,
  fileName,
  onRetry,
  action,
}: {
  title?: string
  message: string
  downloadUrl?: string
  fileName?: string
  onRetry?: () => void
  action?: ReactNode
}) {
  return (
    <div
      role="alert"
      className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2.5 px-6 text-center text-xs"
    >
      <FileWarning className="h-6 w-6 text-muted-foreground" />
      <div className="space-y-1">
        <p className="font-medium text-foreground">{title}</p>
        <p className="max-w-md leading-relaxed text-muted-foreground">{message}</p>
      </div>
      <div className="flex flex-wrap items-center justify-center gap-2 pt-1">
        {onRetry && (
          <button
            type="button"
            onClick={onRetry}
            className="inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1 text-xs text-foreground transition-colors border-[#303030] bg-[#141414] hover:bg-[#252525]"
          >
            Try again
          </button>
        )}
        {downloadUrl && (
          <a
            href={downloadUrl}
            download={fileName}
            className="inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1 text-xs text-foreground transition-colors border-[#303030] bg-[#141414] hover:bg-[#252525]"
          >
            <Download className="h-3.5 w-3.5" />
            Download
          </a>
        )}
        {action}
      </div>
    </div>
  )
}

export function ViewerNotice({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <div
      role="status"
      className={cn(
        "shrink-0 border-b px-3 py-1.5 text-2xs text-muted-foreground border-[#292929] bg-[#191919]",
        className
      )}
    >
      {children}
    </div>
  )
}

export function ViewerSubheader({
  left,
  right,
  className,
}: {
  left?: ReactNode
  right?: ReactNode
  className?: string
}) {
  return (
    <div
      className={cn(
        "flex min-h-9 shrink-0 flex-wrap items-center justify-between gap-2 border-b px-3 py-1 text-2xs text-muted-foreground select-none border-[#292929] bg-[#141414]",
        className
      )}
    >
      <div className="flex min-w-0 items-center gap-2">{left}</div>
      <div className="flex shrink-0 items-center gap-1">{right}</div>
    </div>
  )
}

export function ViewerSearchInput({
  value,
  onChange,
  placeholder = "Search…",
  className,
}: {
  value: string
  onChange: (value: string) => void
  placeholder?: string
  className?: string
}) {
  return (
    <div className={cn("relative w-48 max-w-full sm:w-56", className)}>
      <Search className="pointer-events-none absolute left-2 top-1/2 h-3 w-3 -translate-y-1/2 text-muted-foreground/70" />
      <input
        type="text"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder={placeholder}
        aria-label={placeholder}
        className="h-6 w-full border pl-6 pr-6 text-xs text-foreground placeholder:text-muted-foreground/70 outline-none focus:ring-1 focus:ring-ring rounded-[5px] border-[#303030] bg-[#1d1d1d]"
      />
      {value && (
        <button
          type="button"
          onClick={() => onChange("")}
          aria-label="Clear search"
          className="absolute right-1.5 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
        >
          <X className="h-3 w-3" />
        </button>
      )}
    </div>
  )
}

export function ViewerZoomControls({
  zoom,
  min = 0.25,
  max = 4,
  onZoomIn,
  onZoomOut,
  onReset,
  onFullscreen,
}: {
  zoom: number
  min?: number
  max?: number
  onZoomIn: () => void
  onZoomOut: () => void
  onReset?: () => void
  onFullscreen?: () => void
}) {
  return (
    <div className="flex items-center gap-0.5">
      <button
        type="button"
        disabled={zoom <= min}
        onClick={onZoomOut}
        title="Zoom out"
        aria-label="Zoom out"
        className="inline-flex h-6 w-6 items-center justify-center rounded transition-colors hover:bg-accent hover:text-foreground disabled:opacity-35"
      >
        <Minus className="h-3.5 w-3.5" />
      </button>
      <span className="min-w-10 text-center font-mono tabular-nums text-foreground/90">
        {Math.round(zoom * 100)}%
      </span>
      <button
        type="button"
        disabled={zoom >= max}
        onClick={onZoomIn}
        title="Zoom in"
        aria-label="Zoom in"
        className="inline-flex h-6 w-6 items-center justify-center rounded transition-colors hover:bg-accent hover:text-foreground disabled:opacity-35"
      >
        <Plus className="h-3.5 w-3.5" />
      </button>
      {onReset && (
        <button
          type="button"
          onClick={onReset}
          title="Reset zoom"
          aria-label="Reset zoom"
          className="inline-flex h-6 w-6 items-center justify-center rounded transition-colors hover:bg-accent hover:text-foreground"
        >
          <RotateCcw className="h-3.5 w-3.5" />
        </button>
      )}
      {onFullscreen && (
        <button
          type="button"
          onClick={onFullscreen}
          title="Fullscreen"
          aria-label="Fullscreen"
          className="inline-flex h-6 w-6 items-center justify-center rounded transition-colors hover:bg-accent hover:text-foreground"
        >
          <Maximize2 className="h-3.5 w-3.5" />
        </button>
      )}
    </div>
  )
}
