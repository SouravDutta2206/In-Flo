"use client"

import * as React from "react"
import {
  Bookmark,
  Eraser,
  FileDiff,
  Files,
  Globe,
  Library,
  Loader2,
  PlusSquare,
  ShieldCheck,
  Telescope,
  type LucideIcon,
} from "lucide-react"
import { FileEntryIcon } from "@/components/right-panel/files/file-entry-icon"
import { ComposerBanner } from "./composer-surface"
import { cn } from "@/lib/utils"
import type { WorkspaceSpace } from "@/types/agent"

export type ComposerTriggerKind = "path" | "slash-command"

export interface ComposerTrigger {
  kind: ComposerTriggerKind
  query: string
  rangeStart: number
  rangeEnd: number
}

export type ComposerSlashCommandId =
  | "new"
  | "stash"
  | "clear"
  | "files"
  | "diff"
  | "permissions"
  | "search"
  | "research"
  | "banks"

export type ComposerCommandItem =
  | {
      id: string
      type: "path"
      path: string
      pathKind: "file" | "dir"
      label: string
      description: string
    }
  | {
      id: string
      type: "slash-command"
      command: ComposerSlashCommandId
      label: string
      description: string
      icon: LucideIcon
      active?: boolean
    }

/**
 * Detects an active `@path` mention (Code space) or leading `/command` trigger at the caret.
 */
export function detectComposerTrigger(
  text: string,
  cursor: number,
  space: WorkspaceSpace
): ComposerTrigger | null {
  const safeCursor = Math.max(0, Math.min(cursor, text.length))
  const before = text.slice(0, safeCursor)

  // Leading slash command (only at start of input, no spaces yet)
  const slashMatch = /^\/([a-zA-Z0-9_-]*)$/.exec(before)
  if (slashMatch) {
    return {
      kind: "slash-command",
      query: slashMatch[1] ?? "",
      rangeStart: 0,
      rangeEnd: safeCursor,
    }
  }

  // @ file/folder mention (Code space only)
  if (space === "code") {
    const atMatch = /(?:^|\s)@([^\s@]*)$/.exec(before)
    if (atMatch) {
      const token = atMatch[1] ?? ""
      const atIdx = before.lastIndexOf("@")
      return {
        kind: "path",
        query: token,
        rangeStart: atIdx,
        rangeEnd: safeCursor,
      }
    }
  }

  return null
}

export function buildSlashCommandItems(opts: {
  space: WorkspaceSpace
  query: string
  webSearch: boolean
  deepResearch: boolean
}): ComposerCommandItem[] {
  const all: Array<Extract<ComposerCommandItem, { type: "slash-command" }>> = [
    {
      id: "cmd:new",
      type: "slash-command",
      command: "new",
      label: "/new",
      description: "Start a new conversation thread",
      icon: PlusSquare,
    },
    {
      id: "cmd:stash",
      type: "slash-command",
      command: "stash",
      label: "/stash",
      description: "Stash current draft prompt for later (Ctrl+Shift+S)",
      icon: Bookmark,
    },
    {
      id: "cmd:clear",
      type: "slash-command",
      command: "clear",
      label: "/clear",
      description: "Clear the current composer draft",
      icon: Eraser,
    },
  ]

  if (opts.space === "code") {
    all.push(
      {
        id: "cmd:files",
        type: "slash-command",
        command: "files",
        label: "/files",
        description: "Open Workspace Files Explorer",
        icon: Files,
      },
      {
        id: "cmd:diff",
        type: "slash-command",
        command: "diff",
        label: "/diff",
        description: "Open Working Tree Diff panel",
        icon: FileDiff,
      },
      {
        id: "cmd:permissions",
        type: "slash-command",
        command: "permissions",
        label: "/permissions",
        description: "Change agent permission level",
        icon: ShieldCheck,
      }
    )
  } else {
    all.push(
      {
        id: "cmd:search",
        type: "slash-command",
        command: "search",
        label: "/search",
        description: opts.webSearch ? "Turn off Web Search" : "Turn on Web Search",
        icon: Globe,
        active: opts.webSearch,
      },
      {
        id: "cmd:research",
        type: "slash-command",
        command: "research",
        label: "/research",
        description: opts.deepResearch ? "Turn off Deep Research" : "Arm 4-phase Deep Research",
        icon: Telescope,
        active: opts.deepResearch,
      },
      {
        id: "cmd:banks",
        type: "slash-command",
        command: "banks",
        label: "/banks",
        description: "Open Document Banks panel",
        icon: Library,
      }
    )
  }

  const q = opts.query.trim().toLowerCase()
  if (!q) return all
  return all.filter(
    (item) =>
      item.command.includes(q) ||
      item.label.toLowerCase().includes(q) ||
      item.description.toLowerCase().includes(q)
  )
}

/**
 * T3 Code ComposerCommandMenu:
 * Tucked floating command/mention drawer anchored cleanly above the composer body.
 */
export function ComposerCommandMenu({
  items,
  isLoading,
  triggerKind,
  activeItemId,
  onHighlightedItemChange,
  onSelect,
}: {
  items: ComposerCommandItem[]
  isLoading: boolean
  triggerKind: ComposerTriggerKind
  activeItemId: string | null
  onHighlightedItemChange: (itemId: string) => void
  onSelect: (item: ComposerCommandItem) => void
}) {
  const listRef = React.useRef<HTMLDivElement>(null)

  React.useLayoutEffect(() => {
    if (!activeItemId || !listRef.current) return
    const el = listRef.current.querySelector<HTMLElement>(
      `[data-composer-item-id="${CSS.escape(activeItemId)}"]`
    )
    el?.scrollIntoView({ block: "nearest" })
  }, [activeItemId])

  return (
    <div className="pointer-events-auto absolute inset-x-0 bottom-[calc(100%-1rem-1px)] z-[5] mx-auto w-[calc(100%-2*var(--chat-composer-drawer-inset))]">
      <ComposerBanner.Surface
        ref={listRef}
        data-composer-command-drawer="true"
        className="flex max-h-72 flex-col overflow-hidden"
      >
        {items.length > 0 ? (
          <div
            role="listbox"
            aria-label={triggerKind === "path" ? "Files and folders" : "Commands"}
            className="flex-1 overflow-y-auto p-1.5"
          >
            {items.map((item) => {
              const isActive = item.id === activeItemId
              return (
                <div
                  key={item.id}
                  role="option"
                  aria-selected={isActive}
                  data-composer-item-id={item.id}
                  onMouseMove={() => {
                    if (!isActive) onHighlightedItemChange(item.id)
                  }}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => onSelect(item)}
                  className={cn(
                    "flex cursor-pointer items-center gap-2 rounded-lg px-2.5 py-1.5 text-xs transition-colors",
                    isActive
                      ? "bg-accent text-accent-foreground"
                      : "text-foreground/90 hover:bg-accent/60"
                  )}
                >
                  {item.type === "path" ? (
                    <FileEntryIcon
                      pathValue={item.path}
                      kind={item.pathKind}
                      className="h-3.5 w-3.5 shrink-0"
                    />
                  ) : (
                    <item.icon
                      aria-hidden="true"
                      className={cn(
                        "h-3.5 w-3.5 shrink-0",
                        item.active ? "text-primary" : "text-secondary-label"
                      )}
                    />
                  )}

                  <span className="flex min-w-0 flex-1 items-center gap-2">
                    <span className="max-w-[45%] shrink-0 truncate font-medium">
                      {item.label}
                    </span>
                    <span className="min-w-0 flex-1 truncate text-left text-secondary-label">
                      {item.description}
                    </span>
                  </span>
                </div>
              )
            })}
          </div>
        ) : (
          <div className="flex items-center gap-2 px-4 py-3 text-xs text-secondary-label">
            {isLoading ? (
              <>
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                <span>Searching workspace files…</span>
              </>
            ) : (
              <span>
                {triggerKind === "path"
                  ? "No matching files or folders."
                  : "No matching command."}
              </span>
            )}
          </div>
        )}
      </ComposerBanner.Surface>
    </div>
  )
}
