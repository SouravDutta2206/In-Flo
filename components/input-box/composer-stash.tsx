"use client"

import { assistantQuotesForPreview } from "@/lib/assistant-quote"

import * as React from "react"
import { Bookmark, ChevronDown, FileText, X } from "lucide-react"
import { ComposerBanner } from "./composer-surface"
import { cn } from "@/lib/utils"

const STASH_STORAGE_KEY = "inflo:prompt-stash"
const MAX_STASH_ENTRIES = 20

export interface PromptStashEntry {
  id: string
  prompt: string
  createdAt: string
}

export function loadPromptStash(): PromptStashEntry[] {
  if (typeof window === "undefined") return []
  try {
    const raw = window.localStorage.getItem(STASH_STORAGE_KEY)
    if (!raw) return []
    const parsed = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return parsed.filter(
      (item): item is PromptStashEntry =>
        item &&
        typeof item.id === "string" &&
        typeof item.prompt === "string" &&
        typeof item.createdAt === "string"
    )
  } catch {
    return []
  }
}

export function savePromptStash(entries: PromptStashEntry[]) {
  if (typeof window === "undefined") return
  try {
    window.localStorage.setItem(
      STASH_STORAGE_KEY,
      JSON.stringify(entries.slice(0, MAX_STASH_ENTRIES))
    )
  } catch {
    // ignore quota errors
  }
}

function formatRelativeAge(iso: string): string {
  const diffSec = Math.max(0, Math.floor((Date.now() - new Date(iso).getTime()) / 1000))
  if (diffSec < 60) return "just now"
  const diffMin = Math.floor(diffSec / 60)
  if (diffMin < 60) return `${diffMin}m ago`
  const diffHr = Math.floor(diffMin / 60)
  if (diffHr < 24) return `${diffHr}h ago`
  const diffDay = Math.floor(diffHr / 24)
  return `${diffDay}d ago`
}

function formatSnippet(prompt: string): string {
  const compact = prompt.trim().replace(/\s+/g, " ")
  if (compact.length <= 90) return compact
  return `${compact.slice(0, 90).trimEnd()}…`
}

/**
 * T3 Code ComposerStashBadge:
 * Compact shoulder tab docked on the top-right edge of the composer when prompts are stashed.
 */
export function ComposerStashBadge({
  count,
  menuOpen,
  pulseKey,
  onToggleMenu,
}: {
  count: number
  menuOpen: boolean
  pulseKey: number
  onToggleMenu: () => void
}) {
  if (count === 0) return null
  const pulsed = pulseKey > 0

  return (
    <ComposerBanner.Surface
      data-composer-shoulder-tab="true"
      className="ml-auto flex-none px-1 pt-1"
    >
      <button
        type="button"
        data-prompt-stash-badge="true"
        aria-label={`Stashed prompts: ${count}. Open stash.`}
        aria-expanded={menuOpen}
        onPointerDown={(e) => e.preventDefault()}
        onClick={onToggleMenu}
        className={cn(
          "inline-flex h-6 items-center gap-1.5 rounded-xl px-2 text-xs transition-colors duration-200",
          menuOpen
            ? "pointer-events-none text-foreground"
            : "text-muted-foreground hover:bg-foreground/5 hover:text-foreground",
          pulsed &&
            (pulseKey % 2 === 0 ? "animate-stash-pulse-row-alt" : "animate-stash-pulse-row")
        )}
      >
        <Bookmark className="h-3 w-3 shrink-0" aria-hidden="true" />
        <span>Stash</span>
        <span className="font-medium tabular-nums text-muted-foreground">{count}</span>
      </button>
    </ComposerBanner.Surface>
  )
}

/**
 * T3 Code ComposerStashMenu:
 * Attached drawer above the composer listing stashed drafts with keyboard & pointer restore/delete.
 */
export function ComposerStashMenu({
  entries,
  onRestore,
  onDelete,
  onClose,
}: {
  entries: ReadonlyArray<PromptStashEntry>
  onRestore: (entry: PromptStashEntry) => void
  onDelete: (entry: PromptStashEntry) => void
  onClose: () => void
}) {
  const [highlightedId, setHighlightedId] = React.useState<string | null>(entries[0]?.id ?? null)
  const drawerRef = React.useRef<HTMLDivElement>(null)
  const highlightedEntry = entries.find((e) => e.id === highlightedId) ?? entries[0]

  React.useEffect(() => {
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as HTMLElement | null
      if (drawerRef.current && target && drawerRef.current.contains(target)) return
      if (target?.closest('[data-prompt-stash-badge="true"]')) return
      onClose()
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault()
        event.stopPropagation()
        onClose()
        return
      }
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        if (entries.length === 0) return
        event.preventDefault()
        event.stopPropagation()
        const idx = entries.findIndex((e) => e.id === highlightedEntry?.id)
        const delta = event.key === "ArrowDown" ? 1 : -1
        const nextIdx = (idx + delta + entries.length) % entries.length
        setHighlightedId(entries[nextIdx]?.id ?? null)
        return
      }
      if (event.key === "Enter" && highlightedEntry && !event.shiftKey && !event.metaKey && !event.ctrlKey) {
        event.preventDefault()
        event.stopPropagation()
        onRestore(highlightedEntry)
        return
      }
      if (event.key === "Backspace" && (event.metaKey || event.ctrlKey) && highlightedEntry) {
        event.preventDefault()
        event.stopPropagation()
        onDelete(highlightedEntry)
      }
    }
    document.addEventListener("pointerdown", onPointerDown, true)
    window.addEventListener("keydown", onKeyDown, true)
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true)
      window.removeEventListener("keydown", onKeyDown, true)
    }
  }, [entries, highlightedEntry, onClose, onDelete, onRestore])

  return (
    <div className="pointer-events-auto absolute inset-x-0 bottom-[calc(100%-1rem-1px)] z-[5] mx-auto w-[calc(100%-2*var(--chat-composer-drawer-inset))]">
      <ComposerBanner.Surface
        ref={drawerRef}
        data-composer-stash-drawer="true"
        className="flex max-h-72 flex-col overflow-hidden px-1 pt-1"
      >
        <button
          type="button"
          onPointerDown={(e) => e.preventDefault()}
          onClick={onClose}
          className="flex h-7 w-full items-center gap-1.5 rounded-xl px-2 text-xs text-muted-foreground transition-colors hover:bg-foreground/5 hover:text-foreground"
        >
          <Bookmark className="h-3 w-3 shrink-0" />
          <span className="flex-1 text-left">Stash</span>
          <span className="font-medium tabular-nums">{entries.length}</span>
          <ChevronDown className="h-3.5 w-3.5 shrink-0" />
        </button>

        <div className="mt-0.5 flex-1 overflow-y-auto px-0.5">
          {entries.length === 0 ? (
            <div className="px-2.5 py-2 text-xs text-muted-foreground">
              Nothing stashed yet. Press Ctrl+Shift+S with a prompt to stash it.
            </div>
          ) : (
            <ul role="list" className="grid gap-0.5">
              {entries.map((entry) => {
                const active = highlightedEntry?.id === entry.id
                return (
                  <li
                    key={entry.id}
                    onMouseMove={() => {
                      if (highlightedId !== entry.id) setHighlightedId(entry.id)
                    }}
                    className={cn(
                      "flex items-center gap-2 rounded-lg px-2 py-1.5 text-xs transition-colors",
                      active ? "bg-accent text-accent-foreground" : "text-foreground/85"
                    )}
                  >
                    <FileText className="h-3 w-3 shrink-0 text-muted-foreground" />
                    <button
                      type="button"
                      onPointerDown={(e) => e.preventDefault()}
                      onClick={() => onRestore(entry)}
                      className="min-w-0 flex-1 truncate text-left outline-none"
                    >
                      {formatSnippet(assistantQuotesForPreview(entry.prompt))}
                    </button>
                    <span className="hidden shrink-0 tabular-nums text-2xs text-muted-foreground sm:inline">
                      {formatRelativeAge(entry.createdAt)}
                    </span>
                    <button
                      type="button"
                      aria-label="Delete stashed prompt"
                      onPointerDown={(e) => e.preventDefault()}
                      onClick={(e) => {
                        e.stopPropagation()
                        onDelete(entry)
                      }}
                      className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-foreground/10 hover:text-foreground"
                    >
                      <X className="h-3 w-3" />
                    </button>
                  </li>
                )
              })}
            </ul>
          )}
        </div>
      </ComposerBanner.Surface>
    </div>
  )
}
