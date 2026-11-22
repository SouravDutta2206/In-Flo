"use client"

import React, { useLayoutEffect, useRef } from "react"
import { cn } from "@/lib/utils"

interface WorkLogBlockProps {
  children: React.ReactNode
  layout?: "standalone" | "group-header" | "group-content"
  continues?: boolean
  className?: string
}

/**
 * Spacing container for T3 Code-style work log sections.
 * Mirrors apps/web/src/components/chat/WorkLog.tsx.
 */
export function WorkLogBlock({
  children,
  layout = "standalone",
  continues = false,
  className,
}: WorkLogBlockProps) {
  return (
    <div
      className={cn(
        layout === "group-content"
          ? "pt-1.5 pb-1.5"
          : layout === "group-header"
            ? continues
              ? "pt-1"
              : "pt-1.5"
            : continues
              ? "pt-1 pb-2"
              : "py-1.5",
        className
      )}
    >
      {children}
    </div>
  )
}

export function WorkLogList({
  children,
  className,
}: {
  children: React.ReactNode
  className?: string
}) {
  return <div className={cn("space-y-1", className)}>{children}</div>
}

interface WorkLogRowProps {
  icon: React.ReactNode
  label: React.ReactNode
  trailing?: React.ReactNode
  onClick?: () => void
  expanded?: boolean
  children?: React.ReactNode
  className?: string
  "data-work-entry-id"?: string
}

export function WorkLogRow({
  icon,
  label,
  trailing,
  onClick,
  expanded,
  children,
  className,
  "data-work-entry-id": dataWorkEntryId,
}: WorkLogRowProps) {
  const interactive = typeof onClick === "function"

  const headerContent = (
    <>
      <span className="mt-[3px] flex h-4 w-4 shrink-0 items-center justify-center text-icon-muted">
        {icon}
      </span>
      <div className="min-w-0 flex-1 overflow-hidden">{label}</div>
      {trailing ? (
        <div className="ms-auto flex shrink-0 items-center gap-1.5">{trailing}</div>
      ) : null}
    </>
  )

  return (
    <div data-work-entry-id={dataWorkEntryId} className={cn("group/work-row", className)}>
      {interactive ? (
        <div
          role="button"
          tabIndex={0}
          aria-expanded={expanded}
          onClick={onClick}
          onKeyDown={(e) => {
            if (e.target === e.currentTarget && (e.key === "Enter" || e.key === " ")) {
              e.preventDefault()
              onClick()
            }
          }}
          className="flex min-h-6 w-full cursor-pointer select-none items-start gap-2 rounded-md px-1 py-0.5 text-left transition-colors hover:bg-muted/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70"
        >
          {headerContent}
        </div>
      ) : (
        <div className="flex min-h-6 w-full items-start gap-2 px-1 py-0.5">{headerContent}</div>
      )}
      {children}
    </div>
  )
}

interface WorkLogDetailsProps {
  children: React.ReactNode
  kind?: "prose" | "panel" | "compact-panel"
  followLive?: boolean
  className?: string
}

export function WorkLogDetails({
  children,
  kind = "prose",
  followLive = false,
  className,
}: WorkLogDetailsProps) {
  const scrollRef = useRef<HTMLDivElement>(null)
  const followRef = useRef(true)

  useLayoutEffect(() => {
    if (!followLive) return
    const el = scrollRef.current
    if (el && followRef.current) {
      el.scrollTop = el.scrollHeight
    }
  })

  const handleScroll = (e: React.UIEvent<HTMLDivElement>) => {
    const el = e.currentTarget
    followRef.current = el.scrollHeight - el.scrollTop - el.clientHeight <= 10
  }

  if (kind === "prose") {
    return (
      <div
        ref={scrollRef}
        onScroll={followLive ? handleScroll : undefined}
        className={cn(
          "ms-[1.375rem] mt-1 mb-1.5 border-l border-border/70 pl-3 py-0.5 text-sm text-foreground/85",
          followLive && "max-h-72 overflow-y-auto",
          className
        )}
      >
        {children}
      </div>
    )
  }

  return (
    <div
      ref={scrollRef}
      onScroll={followLive ? handleScroll : undefined}
      className={cn(
        "ms-[1.375rem] mt-1 mb-1.5 overflow-hidden rounded-lg border border-border/70 bg-secondary/50 dark:bg-code",
        kind === "compact-panel" ? "p-0" : "px-3 py-2",
        className
      )}
    >
      {children}
    </div>
  )
}

/**
 * T3 Code ActivityShimmerOverlay: sweeps a foreground brightness band across
 * a muted live activity row without re-layout.
 */
export function ActivityShimmerOverlay({ children }: { children: React.ReactNode }) {
  return (
    <span
      aria-hidden="true"
      className="pointer-events-none absolute inset-y-0 overflow-hidden live-activity-focus"
    >
      <span className="block live-activity-focus-counter">
        <span className="block text-foreground live-activity-focus-aligned">{children}</span>
      </span>
    </span>
  )
}
