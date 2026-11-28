"use client"

import { memo, useLayoutEffect, useRef, useState } from "react"
import { Grid2x2, Maximize2, Minus, Plus, Scan, X } from "lucide-react"
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog"
import { formatFileSize } from "@/components/right-panel/files/file-path"
import { cn } from "@/lib/utils"

interface ImageFileViewerProps {
  src: string
  name: string
  size?: number
}

export const ImageFileViewer = memo(function ImageFileViewer({
  src,
  name,
  size,
}: ImageFileViewerProps) {
  const viewportRef = useRef<HTMLDivElement>(null)
  const [natural, setNatural] = useState<{ width: number; height: number }>({ width: 0, height: 0 })
  const [viewport, setViewport] = useState<{ width: number; height: number }>({ width: 0, height: 0 })
  const [zoom, setZoom] = useState<number | null>(null)
  const [checkerboard, setCheckerboard] = useState(true)
  const [expanded, setExpanded] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useLayoutEffect(() => {
    const node = viewportRef.current
    if (!node) return
    const update = () => {
      const style = getComputedStyle(node)
      setViewport({
        width: Math.floor(Number.parseFloat(style.width) || 0),
        height: Math.floor(Number.parseFloat(style.height) || 0),
      })
    }
    update()
    const ro = new ResizeObserver(update)
    ro.observe(node)
    return () => ro.disconnect()
  }, [])

  const fitScale =
    natural.width > 0 && viewport.width > 0
      ? Math.min(
          1,
          Math.max(1, viewport.width - 32) / natural.width,
          Math.max(1, viewport.height - 32) / natural.height
        )
      : 1

  const scale = zoom ?? fitScale
  const changeZoom = (factor: number) =>
    setZoom(Math.max(0.05, Math.min(8, scale * factor)))

  if (error) {
    return (
      <div className="flex min-h-0 flex-1 items-center justify-center p-6 text-xs text-destructive">
        {error}
      </div>
    )
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden bg-background">
      {/* T3 Code PreviewImageContent control strip */}
      <div className="flex min-h-9 shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border/60 bg-background px-3 py-1 text-2xs text-muted-foreground select-none">
        <div className="flex items-center gap-2 tabular-nums">
          <span>
            {natural.width > 0
              ? `${natural.width.toLocaleString()} × ${natural.height.toLocaleString()}`
              : "Loading image…"}
          </span>
          {size !== undefined && (
            <span className="text-muted-foreground/70">· {formatFileSize(size)}</span>
          )}
        </div>

        <div className="flex items-center gap-0.5">
          <button
            type="button"
            disabled={!natural.width || scale <= 0.05}
            onClick={() => changeZoom(1 / 1.25)}
            title="Zoom out"
            aria-label="Zoom out"
            className="h-6 w-6 inline-flex items-center justify-center rounded hover:bg-accent hover:text-foreground disabled:opacity-35 transition-colors"
          >
            <Minus className="h-3.5 w-3.5" />
          </button>
          <span className="min-w-10 text-center font-mono tabular-nums text-foreground/90">
            {Math.round(scale * 100)}%
          </span>
          <button
            type="button"
            disabled={!natural.width || scale >= 8}
            onClick={() => changeZoom(1.25)}
            title="Zoom in"
            aria-label="Zoom in"
            className="h-6 w-6 inline-flex items-center justify-center rounded hover:bg-accent hover:text-foreground disabled:opacity-35 transition-colors"
          >
            <Plus className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            onClick={() => setZoom(null)}
            title="Fit image"
            aria-label="Fit image"
            aria-pressed={zoom === null}
            className={cn(
              "h-6 w-6 inline-flex items-center justify-center rounded hover:bg-accent hover:text-foreground transition-colors",
              zoom === null && "bg-accent text-foreground"
            )}
          >
            <Scan className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            onClick={() => setZoom(1)}
            title="Actual size (100%)"
            aria-label="Actual image size"
            aria-pressed={zoom === 1}
            className={cn(
              "h-6 w-6 inline-flex items-center justify-center rounded hover:bg-accent hover:text-foreground transition-colors",
              zoom === 1 && "bg-accent text-foreground"
            )}
          >
            <Maximize2 className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            onClick={() => setCheckerboard((v) => !v)}
            title="Toggle transparency grid"
            aria-label="Toggle transparency grid"
            aria-pressed={checkerboard}
            className={cn(
              "h-6 w-6 inline-flex items-center justify-center rounded hover:bg-accent hover:text-foreground transition-colors",
              checkerboard && "bg-accent text-foreground"
            )}
          >
            <Grid2x2 className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>

      {/* Image viewport */}
      <div
        ref={viewportRef}
        className={cn(
          "min-h-0 flex-1 overflow-auto",
          checkerboard ? "inflo-checkerboard" : "bg-muted/20"
        )}
      >
        <div
          className="flex min-h-full min-w-full items-center justify-center p-4"
          style={{
            width: natural.width ? natural.width * scale + 32 : undefined,
            height: natural.height ? natural.height * scale + 32 : undefined,
          }}
        >
          <button
            type="button"
            aria-label={`Expand ${name}`}
            onClick={() => setExpanded(true)}
            className="shrink-0 cursor-zoom-in rounded-sm overflow-hidden shadow-sm border border-border/50"
          >
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img
              src={src}
              alt={name}
              className="block max-w-none"
              style={
                natural.width > 0
                  ? { width: natural.width * scale, height: natural.height * scale }
                  : { opacity: 0, width: 1, height: 1 }
              }
              onLoad={(e) => {
                setNatural({
                  width: e.currentTarget.naturalWidth,
                  height: e.currentTarget.naturalHeight,
                })
              }}
              onError={() => setError("Unable to load image.")}
            />
          </button>
        </div>
      </div>

      {/* Lightbox Dialog */}
      <Dialog open={expanded} onOpenChange={setExpanded}>
        <DialogContent className="max-w-[92vw] max-h-[92vh] w-auto p-2 bg-background/95 backdrop-blur border-border [&>button:last-of-type]:hidden">
          <DialogTitle className="sr-only">{name}</DialogTitle>
          <div className="relative flex flex-col items-center">
            <button
              type="button"
              onClick={() => setExpanded(false)}
              aria-label="Close expanded image"
              className="absolute top-2 right-2 z-10 h-7 w-7 inline-flex items-center justify-center rounded-md bg-background/85 border border-border text-foreground hover:bg-accent"
            >
              <X className="h-4 w-4" />
            </button>
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img
              src={src}
              alt={name}
              className="max-w-[88vw] max-h-[84vh] object-contain rounded"
            />
            <div className="pt-2 text-2xs text-muted-foreground font-mono">
              {name}
              {natural.width > 0 && ` · ${natural.width} × ${natural.height}`}
            </div>
          </div>
        </DialogContent>
      </Dialog>
    </div>
  )
})
