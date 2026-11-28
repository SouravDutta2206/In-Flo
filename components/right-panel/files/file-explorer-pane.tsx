"use client"

import { useCallback, useEffect, useRef, useState, type ReactNode } from "react"
import { cn } from "@/lib/utils"

const MIN_WIDTH = 170
const MAX_WIDTH = 520
const FILE_CONTENT_MIN_WIDTH = 240
const DEFAULT_WIDTH = 248
const STORAGE_KEY = "inflo:file-explorer-width"

function readStoredWidth(): number {
  if (typeof window === "undefined") return DEFAULT_WIDTH
  try {
    const raw = Number.parseInt(window.localStorage.getItem(STORAGE_KEY) || "", 10)
    if (Number.isFinite(raw)) return Math.min(Math.max(raw, MIN_WIDTH), MAX_WIDTH)
  } catch {
    // ignore
  }
  return DEFAULT_WIDTH
}

interface FileExplorerPaneProps {
  resizable: boolean
  children: ReactNode
}

export function FileExplorerPane({ resizable, children }: FileExplorerPaneProps) {
  const asideRef = useRef<HTMLElement>(null)
  const handleRef = useRef<HTMLDivElement>(null)
  const [width, setWidth] = useState<number>(DEFAULT_WIDTH)
  const widthRef = useRef<number>(DEFAULT_WIDTH)

  useEffect(() => {
    const stored = readStoredWidth()
    setWidth(stored)
    widthRef.current = stored
  }, [])

  const persistWidth = useCallback((next: number) => {
    const clamped = Math.min(Math.max(Math.round(next), MIN_WIDTH), MAX_WIDTH)
    widthRef.current = clamped
    setWidth(clamped)
    try {
      window.localStorage.setItem(STORAGE_KEY, String(clamped))
    } catch {
      // ignore
    }
  }, [])

  // Clamp width when parent container narrows
  useEffect(() => {
    if (!resizable) return
    const row = asideRef.current?.parentElement
    if (!row) return

    const syncBounds = () => {
      const available = Math.max(MIN_WIDTH, row.clientWidth - FILE_CONTENT_MIN_WIDTH)
      const effectiveMax = Math.min(MAX_WIDTH, available)
      if (widthRef.current > effectiveMax && asideRef.current) {
        asideRef.current.style.width = `${effectiveMax}px`
      } else if (asideRef.current) {
        asideRef.current.style.width = `${Math.min(widthRef.current, effectiveMax)}px`
      }
    }

    syncBounds()
    const ro = new ResizeObserver(syncBounds)
    ro.observe(row)
    return () => ro.disconnect()
  }, [resizable, width])

  const handlePointerDown = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      e.preventDefault()
      const aside = asideRef.current
      const row = aside?.parentElement
      if (!aside || !row) return

      const startX = e.clientX
      const startWidth = aside.getBoundingClientRect().width || widthRef.current
      const maxAllowed = Math.min(
        MAX_WIDTH,
        Math.max(MIN_WIDTH, row.clientWidth - FILE_CONTENT_MIN_WIDTH)
      )
      let latest = startWidth
      let rafId: number | null = null

      document.body.style.cursor = "col-resize"
      document.body.style.userSelect = "none"
      handleRef.current?.setAttribute("data-dragging", "true")

      const onMove = (ev: PointerEvent) => {
        latest = Math.min(Math.max(Math.round(startWidth + (startX - ev.clientX)), MIN_WIDTH), maxAllowed)
        if (rafId === null) {
          rafId = requestAnimationFrame(() => {
            rafId = null
            if (asideRef.current) asideRef.current.style.width = `${latest}px`
          })
        }
      }

      const onUp = () => {
        if (rafId !== null) cancelAnimationFrame(rafId)
        document.body.style.cursor = ""
        document.body.style.userSelect = ""
        handleRef.current?.removeAttribute("data-dragging")
        if (asideRef.current) asideRef.current.style.width = `${latest}px`
        persistWidth(latest)
        window.removeEventListener("pointermove", onMove)
        window.removeEventListener("pointerup", onUp)
        window.removeEventListener("pointercancel", onUp)
      }

      window.addEventListener("pointermove", onMove, { passive: true })
      window.addEventListener("pointerup", onUp)
      window.addEventListener("pointercancel", onUp)
    },
    [persistWidth]
  )

  return (
    <aside
      ref={asideRef}
      aria-label="File explorer"
      style={resizable ? { width: `${width}px` } : undefined}
      className={cn(
        "relative flex min-h-0 min-w-0 shrink-0 flex-col bg-background",
        resizable ? "border-l border-border/60" : "flex-1"
      )}
    >
      {resizable && (
        <div
          ref={handleRef}
          role="separator"
          tabIndex={0}
          aria-orientation="vertical"
          aria-label="Resize file explorer"
          aria-valuenow={width}
          aria-valuemin={MIN_WIDTH}
          aria-valuemax={MAX_WIDTH}
          onPointerDown={handlePointerDown}
          onKeyDown={(e) => {
            if (e.altKey || e.ctrlKey || e.metaKey) return
            let next: number | null = null
            if (e.key === "ArrowLeft") next = widthRef.current + 16
            else if (e.key === "ArrowRight") next = widthRef.current - 16
            else if (e.key === "Home") next = MIN_WIDTH
            else if (e.key === "End") next = MAX_WIDTH
            if (next === null) return
            e.preventDefault()
            e.stopPropagation()
            persistWidth(next)
          }}
          className="absolute inset-y-0 -left-1 w-2 cursor-col-resize z-20 transition-colors hover:bg-primary/35 focus-visible:bg-primary/45 focus-visible:outline-none data-[dragging=true]:bg-primary/60"
        />
      )}
      {children}
    </aside>
  )
}
