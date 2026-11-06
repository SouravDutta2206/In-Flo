"use client"

import React, { memo, useEffect, useLayoutEffect, useRef, useState } from "react"
import { createPortal } from "react-dom"
import { formatDistanceToNowStrict } from "date-fns"
import {
  Check,
  ChevronDown,
  GitBranch,
  Loader2,
  Pin,
  Undo2,
} from "lucide-react"
import { cn } from "@/lib/utils"
import { resolveModelLogoPath } from "@/lib/model-logos"
import type { Thread } from "@/types/agent"

export interface ContextMenuEntry {
  id: string
  label: string
  icon?: React.ReactNode
  destructive?: boolean
  separatorBefore?: boolean
  disabled?: boolean
  onSelect: () => void
}

interface SidebarContextMenuProps {
  position: { x: number; y: number } | null
  items: ContextMenuEntry[]
  onClose: () => void
}

/**
 * Portal-rendered right-click context menu for sidebar rows and project folders.
 */
export function SidebarContextMenu({ position, items, onClose }: SidebarContextMenuProps) {
  const menuRef = useRef<HTMLDivElement>(null)
  const [coords, setCoords] = useState<{ left: number; top: number } | null>(null)

  useLayoutEffect(() => {
    if (!position) {
      setCoords(null)
      return
    }
    const menu = menuRef.current
    const width = menu?.offsetWidth || 184
    const height = menu?.offsetHeight || 180
    const pad = 8
    const left = Math.max(pad, Math.min(position.x, window.innerWidth - width - pad))
    const top = Math.max(pad, Math.min(position.y, window.innerHeight - height - pad))
    setCoords({ left, top })
  }, [position, items.length])

  useEffect(() => {
    if (!position) return
    const handlePointerDown = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        onClose()
      }
    }
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose()
    }
    const handleClose = () => onClose()

    document.addEventListener("mousedown", handlePointerDown, true)
    document.addEventListener("keydown", handleKeyDown)
    window.addEventListener("blur", handleClose)
    window.addEventListener("resize", handleClose)
    window.addEventListener("scroll", handleClose, true)
    return () => {
      document.removeEventListener("mousedown", handlePointerDown, true)
      document.removeEventListener("keydown", handleKeyDown)
      window.removeEventListener("blur", handleClose)
      window.removeEventListener("resize", handleClose)
      window.removeEventListener("scroll", handleClose, true)
    }
  }, [position, onClose])

  if (!position || typeof document === "undefined") return null

  return createPortal(
    <div
      ref={menuRef}
      role="menu"
      style={{
        position: "fixed",
        left: coords ? coords.left : position.x,
        top: coords ? coords.top : position.y,
        zIndex: 120,
      }}
      className="min-w-[11.5rem] rounded-lg border border-border bg-popover p-1 text-popover-foreground shadow-xl select-none"
      onContextMenu={(e) => e.preventDefault()}
    >
      {items.map((item) => (
        <React.Fragment key={item.id}>
          {item.separatorBefore && <div className="my-1 h-px bg-border/70" />}
          <button
            type="button"
            role="menuitem"
            disabled={item.disabled}
            onClick={() => {
              onClose()
              item.onSelect()
            }}
            className={cn(
              "flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs transition-colors disabled:pointer-events-none disabled:opacity-40",
              item.destructive
                ? "text-error-foreground hover:bg-destructive/12"
                : "text-popover-foreground hover:bg-accent"
            )}
          >
            {item.icon ? (
              <span className="flex h-3.5 w-3.5 shrink-0 items-center justify-center opacity-80">
                {item.icon}
              </span>
            ) : null}
            <span className="truncate">{item.label}</span>
          </button>
        </React.Fragment>
      ))}
    </div>,
    document.body
  )
}

export function formatCompactAge(iso?: string | null): string {
  if (!iso) return ""
  try {
    const raw = formatDistanceToNowStrict(new Date(iso), { addSuffix: false })
    if (/^0 seconds?$/.test(raw)) return "now"
    return raw
      .replace(/ seconds?/, "s")
      .replace(/ minutes?/, "m")
      .replace(/ hours?/, "h")
      .replace(/ days?/, "d")
      .replace(/ months?/, "mo")
      .replace(/ years?/, "y")
  } catch {
    return ""
  }
}

function LastModelLogo({
  model,
  provider,
}: {
  model?: string | null
  provider?: string | null
}) {
  const logoSrc = resolveModelLogoPath(model, provider)
  if (!logoSrc) return null
  return (
    <img
      src={logoSrc}
      alt=""
      aria-hidden="true"
      className="h-3.5 w-3.5 shrink-0 object-contain opacity-65 transition-opacity group-hover/sidebar-row:opacity-90"
    />
  )
}

export interface SidebarThreadRowProps {
  thread: Thread
  isSelected: boolean
  isRunning: boolean
  isWaiting: boolean
  queuedCount?: number
  variant: "chat" | "code"
  isSettled?: boolean
  /** Shown at top-left on settled/archived rows */
  projectName?: string | null
  /** Fallback git branch for older threads that don't have lastEditedBranch recorded yet */
  fallbackBranch?: string | null
  isRenaming: boolean
  onSelect: () => void
  onStartRename: () => void
  onCommitRename: (title: string) => void
  onCancelRename: () => void
  onSettle: () => void
  onUnsettle: () => void
  onContextMenu: (e: React.MouseEvent) => void
}

/**
 * T3 Code-parity sidebar thread row:
 * - No hover cards
 * - No diff change numbers
 * - No hover delete/pin/rename buttons (all moved to right-click menu)
 * - Shows last model used logo (like T3 Code's agent logo)
 * - Shows last edited branch per thread (Code space)
 * - Hover reveals only the subtle T3 Code Settle (✓) or Un-settle (↩) button
 * - Settled rows show top-left project text and muted resting ink
 */
export const SidebarThreadRow = memo(function SidebarThreadRow({
  thread,
  isSelected,
  isRunning,
  isWaiting,
  queuedCount = 0,
  variant,
  isSettled = false,
  projectName,
  fallbackBranch,
  isRenaming,
  onSelect,
  onStartRename,
  onCommitRename,
  onCancelRename,
  onSettle,
  onUnsettle,
  onContextMenu,
}: SidebarThreadRowProps) {
  const [draft, setDraft] = useState(thread.title)

  useEffect(() => {
    if (isRenaming) {
      setDraft(thread.title)
    }
  }, [isRenaming, thread.title])

  const commit = () => {
    const trimmed = draft.trim()
    if (trimmed && trimmed !== thread.title) {
      onCommitRename(trimmed)
    } else {
      onCancelRename()
    }
  }

  const branch =
    variant === "code"
      ? thread.lastEditedBranch?.trim() || fallbackBranch?.trim() || null
      : null
  const logoSrc = resolveModelLogoPath(thread.model, thread.provider)
  const timestamp = thread.lastMessageAt || thread.updatedAt
  const ageLabel = formatCompactAge(timestamp)

  const showSecondLine = !isRenaming && variant === "code" && Boolean(branch || logoSrc)

  return (
    <div
      role="button"
      tabIndex={0}
      onClick={() => {
        if (!isRenaming) onSelect()
      }}
      onDoubleClick={(e) => {
        if ((e.target as HTMLElement).closest("button, input")) return
        onStartRename()
      }}
      onKeyDown={(e) => {
        if (e.target !== e.currentTarget) return
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault()
          onSelect()
        } else if (e.key === "F2" && !isRenaming) {
          e.preventDefault()
          onStartRename()
        }
      }}
      onContextMenu={(e) => {
        e.preventDefault()
        e.stopPropagation()
        onContextMenu(e)
      }}
      className={cn(
        "group/sidebar-row relative flex w-full cursor-pointer flex-col rounded-md px-2 py-1.5 text-left outline-none select-none transition-colors focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
        isSelected
          ? "bg-sidebar-row-active text-sidebar-foreground font-medium shadow-[0_0_0_1px_hsl(var(--sidebar-border)/0.75)]"
          : isSettled
            ? "text-secondary-label hover:bg-sidebar-row-hover hover:text-sidebar-foreground"
            : "text-sidebar-foreground/85 hover:bg-sidebar-row-hover hover:text-sidebar-foreground"
      )}
    >
      {/* Settled / Archive rows show top-left project text */}
      {isSettled && projectName && (
        <div className="mb-0.5 flex items-center gap-1 min-w-0">
          <span className="truncate text-3xs font-medium text-sidebar-muted-foreground">
            {projectName}
          </span>
        </div>
      )}

      {/* Primary line: status/pin + title + right time/settle slot */}
      <div className="flex min-h-5 w-full min-w-0 items-center gap-1.5">
        {isRunning ? (
          isWaiting ? (
            <span className="h-2 w-2 rounded-full bg-warning shrink-0 animate-pulse" />
          ) : (
            <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-info" />
          )
        ) : thread.pinned && !isSettled ? (
          <Pin className="h-3 w-3 shrink-0 text-sidebar-muted-foreground/75" />
        ) : null}

        <div className="min-w-0 flex-1">
          {isRenaming ? (
            <input
              autoFocus
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              onClick={(e) => e.stopPropagation()}
              onBlur={commit}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault()
                  commit()
                } else if (e.key === "Escape") {
                  e.preventDefault()
                  onCancelRename()
                }
              }}
              className="w-full rounded bg-background px-1.5 py-0.5 text-xs text-foreground outline-none ring-1 ring-ring"
            />
          ) : (
            <span
              className={cn(
                "block truncate text-[13px] leading-snug",
                isSelected && "text-sidebar-foreground"
              )}
            >
              {thread.title}
            </span>
          )}
        </div>

        {/* Queued follow-up count badge */}
        {!isRenaming && queuedCount > 0 && (
          <span
            title={`${queuedCount} queued message${queuedCount > 1 ? "s" : ""}`}
            className="inline-flex h-4 min-w-4 shrink-0 items-center justify-center rounded-full bg-muted px-1 text-[10px] font-medium tabular-nums text-muted-foreground"
          >
            {queuedCount}
          </span>
        )}

        {/* Inline model logo on single-line Chat rows */}
        {!isRenaming && variant === "chat" && logoSrc && (
          <span className="inline-flex shrink-0 items-center">
            <LastModelLogo model={thread.model} provider={thread.provider} />
          </span>
        )}

        {/* Right slot: relative time swaps on hover to T3 Code's single Settle / Un-settle button */}
        {!isRenaming && (
          <div className="relative ml-auto flex h-5 min-w-[1.75rem] shrink-0 items-center justify-end">
            <span className="text-2xs tabular-nums text-sidebar-muted-foreground/80 transition-opacity group-hover/sidebar-row:opacity-0">
              {ageLabel}
            </span>

            {isSettled ? (
              <button
                type="button"
                aria-label="Un-settle thread"
                onClick={(e) => {
                  e.stopPropagation()
                  onUnsettle()
                }}
                className="pointer-events-none absolute inset-y-0 right-0 inline-flex items-center justify-center rounded px-1 text-sidebar-muted-foreground opacity-0 transition-opacity hover:text-sidebar-foreground focus-visible:pointer-events-auto focus-visible:opacity-100 group-hover/sidebar-row:pointer-events-auto group-hover/sidebar-row:opacity-100"
              >
                <Undo2 className="h-3.5 w-3.5" />
              </button>
            ) : (
              <button
                type="button"
                aria-label="Settle thread"
                onClick={(e) => {
                  e.stopPropagation()
                  onSettle()
                }}
                className="pointer-events-none absolute inset-y-0 right-0 inline-flex items-center justify-center rounded px-1 text-sidebar-muted-foreground opacity-0 transition-opacity hover:text-sidebar-foreground focus-visible:pointer-events-auto focus-visible:opacity-100 group-hover/sidebar-row:pointer-events-auto group-hover/sidebar-row:opacity-100"
              >
                <Check className="h-3.5 w-3.5" />
              </button>
            )}
          </div>
        )}
      </div>

      {/* Second metadata line (Code space): last edited branch (left) + last model logo (right) */}
      {showSecondLine && (
        <div className="mt-0.5 flex min-h-4 min-w-0 items-center gap-1.5 text-2xs text-secondary-label">
          {branch ? (
            <span className="inline-flex min-w-0 flex-1 items-center gap-1 truncate font-mono text-3xs text-secondary-label">
              <GitBranch className="h-2.5 w-2.5 shrink-0 text-icon-muted" />
              <span className="truncate">{branch}</span>
            </span>
          ) : (
            <span className="flex-1" />
          )}

          {logoSrc && <LastModelLogo model={thread.model} provider={thread.provider} />}
        </div>
      )}
    </div>
  )
})

interface SettledSectionHeaderProps {
  count: number
  expanded: boolean
  onToggle: () => void
}

/**
 * Exact T3 Code CollapsibleSectionHeader for the Settled / Archive shelf.
 */
export function SettledSectionHeader({
  count,
  expanded,
  onToggle,
}: SettledSectionHeaderProps) {
  return (
    <button
      type="button"
      aria-expanded={expanded}
      onClick={onToggle}
      className="flex h-8 w-full cursor-pointer items-center gap-2 rounded-md px-2 text-left text-xs font-medium text-sidebar-muted-foreground transition-colors hover:bg-sidebar-row-hover hover:text-sidebar-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70"
    >
      <span className="min-w-0 truncate">Settled</span>
      <span aria-hidden="true" className="h-px min-w-2 flex-1 invisible" />
      <span className="font-normal tabular-nums">{count}</span>
      <ChevronDown
        aria-hidden="true"
        className={cn(
          "h-3 w-3 shrink-0 transition-transform duration-150",
          !expanded && "-rotate-90"
        )}
      />
    </button>
  )
}
