"use client"

import { useState, useEffect, useMemo, useRef } from "react"
import { useSettingsModalStore } from "@/features/settings/settings-modal-store"
import {
  Search,
  MessageSquare,
  Code2,
  Plus,
  Files,
  FolderPlus,
  FolderSearch,
  FileDiff,
  Library,
  Settings,
  Loader2,
  CornerDownLeft,
} from "lucide-react"
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog"
import { FolderBrowser } from "@/features/workspace/browsing/folder-browser"
import { useChat } from "@/features/chat/use-chat"
import { useActiveWorkspace } from "@/features/workspace/use-active-workspace"
import { getThreadPanelKey, useRightPanelStore } from "@/features/workspace/panel/right-panel-store"
import { cn } from "@/lib/utils"
import type { ThreadSearchResult } from "@/shared/contracts/threads"

interface PaletteItem {
  id: string
  group: "Actions" | "Search Results" | "Recent Threads"
  label: string
  description?: string
  badge?: string
  icon: React.ComponentType<{ className?: string }>
  onSelect: () => void
}

interface CommandPaletteProps {
  open: boolean
  onOpenChange: (open: boolean) => void
}

export function CommandPalette({ open, onOpenChange }: CommandPaletteProps) {
  const {
    activeSpace,
    setActiveSpace,
    addProject,
    settings,
    threads,
    currentThreadId,
    selectThread,
    createNewThread,
  } = useChat((state) => ({
    activeSpace: state.activeSpace,
    setActiveSpace: state.setActiveSpace,
    addProject: state.addProject,
    settings: state.settings,
    threads: state.threads,
    currentThreadId: state.currentThread?.id,
    selectThread: state.selectThread,
    createNewThread: state.createNewThread,
  }))
  const { workspaceRoot: currentProjectRoot } = useActiveWorkspace({
    includeOutsideCodeSpace: true,
  })

  const threadKey = getThreadPanelKey(currentThreadId, activeSpace)
  const openSurface = useRightPanelStore((s) => s.openSurface)

  const [mode, setMode] = useState<"search" | "add-project">("search")
  const [query, setQuery] = useState("")
  const [searchResults, setSearchResults] = useState<ThreadSearchResult[]>([])
  const [searching, setSearching] = useState(false)
  const [selectedIndex, setSelectedIndex] = useState(0)
  const inputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    if (open) {
      setMode("search")
      setQuery("")
      setSearchResults([])
      setSelectedIndex(0)
      requestAnimationFrame(() => inputRef.current?.focus())
    }
  }, [open])

  // Debounced FTS5 search
  useEffect(() => {
    const trimmed = query.trim()
    if (!open || mode !== "search" || !trimmed) {
      setSearchResults([])
      setSearching(false)
      return
    }
    setSearching(true)
    const controller = new AbortController()
    const search = async () => {
      try {
        const res = await fetch(`/api/threads/search?q=${encodeURIComponent(trimmed)}&limit=12`, {
          signal: controller.signal,
        })
        if (res.ok) {
          const data = (await res.json()) as { results?: ThreadSearchResult[] }
          if (!controller.signal.aborted) setSearchResults(data.results || [])
        }
      } catch {
        // ignore abort
      } finally {
        if (!controller.signal.aborted) setSearching(false)
      }
    }
    const timer = setTimeout(() => void search(), 150)

    return () => {
      clearTimeout(timer)
      controller.abort()
    }
  }, [open, mode, query])

  const items = useMemo<PaletteItem[]>(() => {
    const close = () => onOpenChange(false)
    const q = query.trim().toLowerCase()

    const allActions: PaletteItem[] = [
      {
        id: "act:new-chat",
        group: "Actions",
        label: "New Chat",
        description: "Start a clean conversation in Chat space",
        icon: Plus,
        onSelect: () => {
          close()
          void createNewThread({ space: "chat" })
        },
      },
      {
        id: "act:new-code",
        group: "Actions",
        label: "New Code Thread",
        description: "Start a coding thread in Code space",
        icon: Code2,
        onSelect: () => {
          close()
          void createNewThread({ space: "code" })
        },
      },
      {
        id: "act:add-project",
        group: "Actions",
        label: "Add Project",
        description: "Browse and add a local folder as a project",
        icon: FolderPlus,
        onSelect: () => {
          setMode("add-project")
        },
      },
      {
        id: "act:switch-space",
        group: "Actions",
        label: activeSpace === "chat" ? "Switch to Code Space" : "Switch to Chat Space",
        icon: activeSpace === "chat" ? Code2 : MessageSquare,
        onSelect: () => {
          close()
          setActiveSpace(activeSpace === "chat" ? "code" : "chat")
        },
      },
      ...(activeSpace === "code"
        ? [
            {
              id: "act:files",
              group: "Actions" as const,
              label: "Open Files Explorer",
              badge: "Ctrl+Shift+E",
              icon: Files,
              onSelect: () => {
                close()
                openSurface(threadKey, { id: "files", kind: "files" })
              },
            },
            {
              id: "act:quick-open-file",
              group: "Actions" as const,
              label: "Quick Open File…",
              description: "Fuzzy search and open any file in the active workspace",
              badge: "Ctrl+P",
              icon: FolderSearch,
              onSelect: () => {
                close()
                window.dispatchEvent(new CustomEvent("inflo:open-file-picker"))
              },
            },
            {
              id: "act:diff",
              group: "Actions" as const,
              label: "Open Working Tree Diff",
              badge: "Ctrl+Shift+D",
              icon: FileDiff,
              onSelect: () => {
                close()
                openSurface(threadKey, { id: "diff", kind: "diff" })
              },
            },
          ]
        : []),
      {
        id: "act:banks",
        group: "Actions",
        label: "Open Document Banks",
        badge: "Ctrl+Shift+B",
        icon: Library,
        onSelect: () => {
          close()
          openSurface(threadKey, { id: "document-banks", kind: "document-banks" })
        },
      },
      {
        id: "act:settings",
        group: "Actions",
        label: "Open Settings",
        badge: "Ctrl+,",
        icon: Settings,
        onSelect: () => {
          close()
          useSettingsModalStore.getState().openSettings()
        },
      },
    ]

    const out: PaletteItem[] = []

    if (q) {
      for (const hit of searchResults) {
        out.push({
          id: `hit:${hit.threadId}`,
          group: "Search Results",
          label: hit.threadTitle,
          description: hit.snippet || undefined,
          badge: hit.space === "code" ? "Code" : "Chat",
          icon: hit.space === "code" ? Code2 : MessageSquare,
          onSelect: () => {
            close()
            void selectThread(hit.threadId)
          },
        })
      }
      for (const act of allActions) {
        if (
          act.label.toLowerCase().includes(q) ||
          (act.description && act.description.toLowerCase().includes(q))
        ) {
          out.push(act)
        }
      }
    } else {
      out.push(...allActions)
      for (const t of threads.slice(0, 8)) {
        out.push({
          id: `recent:${t.id}`,
          group: "Recent Threads",
          label: t.title,
          badge: t.space === "code" ? "Code" : "Chat",
          icon: t.space === "code" ? Code2 : MessageSquare,
          onSelect: () => {
            close()
            void selectThread(t.id)
          },
        })
      }
    }

    return out
  }, [
    activeSpace,
    createNewThread,
    onOpenChange,
    openSurface,
    query,
    searchResults,
    selectThread,
    setActiveSpace,
    threadKey,
    threads,
  ])

  useEffect(() => {
    setSelectedIndex(0)
  }, [items.length, query])

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "ArrowDown") {
      e.preventDefault()
      setSelectedIndex((i) => (items.length ? (i + 1) % items.length : 0))
    } else if (e.key === "ArrowUp") {
      e.preventDefault()
      setSelectedIndex((i) => (items.length ? (i - 1 + items.length) % items.length : 0))
    } else if (e.key === "Enter" && items[selectedIndex]) {
      e.preventDefault()
      items[selectedIndex].onSelect()
    }
  }

  let lastGroup: string | null = null

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-lg p-0 gap-0 bg-popover border-border rounded-xl shadow-2xl overflow-hidden [&>button:last-of-type]:hidden">
        <DialogTitle className="sr-only">Command Palette & Thread Search</DialogTitle>

        {mode === "add-project" ? (
          <FolderBrowser
            initialPath={settings.defaultWorkspace || currentProjectRoot}
            currentCwd={currentProjectRoot}
            allowCreate
            submitLabel="Add"
            createLabel="Create & Add"
            placeholder="Enter project path (e.g. ~/projects/my-app)"
            listClassName="max-h-[55vh]"
            onBack={() => {
              setMode("search")
              requestAnimationFrame(() => inputRef.current?.focus())
            }}
            onClose={() => onOpenChange(false)}
            onSubmit={async (resolvedPath, meta) => {
              const created = await addProject(resolvedPath, undefined, {
                createIfMissing: meta.createIfMissing,
              })
              if (created) {
                onOpenChange(false)
                setActiveSpace("code")
                await createNewThread({ space: "code", projectId: created.id })
              }
            }}
          />
        ) : (
          <>
            {/* Search input */}
            <div className="flex items-center gap-2 px-3.5 h-11 border-b border-border/80">
              {searching ? (
                <Loader2 className="h-4 w-4 animate-spin text-muted-foreground shrink-0" />
              ) : (
                <Search className="h-4 w-4 text-muted-foreground shrink-0" />
              )}
              <input
                ref={inputRef}
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                onKeyDown={handleKeyDown}
                placeholder="Search all threads & messages, or run a command..."
                className="flex-1 bg-transparent text-sm text-foreground placeholder:text-muted-foreground outline-none"
              />
              <kbd className="px-1.5 py-0.5 rounded bg-muted text-3xs font-mono text-muted-foreground border border-border/60">
                ESC
              </kbd>
            </div>

            {/* Results list */}
            <div className="max-h-[60vh] overflow-y-auto p-1.5">
              {items.length === 0 ? (
                <div className="py-10 text-center text-xs text-muted-foreground">
                  {searching ? "Searching..." : "No matching threads or commands."}
                </div>
              ) : (
                items.map((item, idx) => {
                  const Icon = item.icon
                  const showGroup = item.group !== lastGroup
                  lastGroup = item.group
                  const selected = idx === selectedIndex

                  return (
                    <div key={item.id}>
                      {showGroup && (
                        <div className="px-2.5 pt-2 pb-1 text-3xs font-medium uppercase tracking-wider text-muted-foreground">
                          {item.group}
                        </div>
                      )}
                      <button
                        type="button"
                        onMouseEnter={() => setSelectedIndex(idx)}
                        onClick={item.onSelect}
                        className={cn(
                          "w-full flex items-center justify-between gap-2.5 px-2.5 py-2 rounded-lg text-left transition-colors",
                          selected ? "bg-accent text-foreground" : "text-foreground/85 hover:bg-accent/50"
                        )}
                      >
                        <div className="flex items-start gap-2.5 min-w-0 flex-1">
                          <Icon className="h-4 w-4 text-muted-foreground shrink-0 mt-0.5" />
                          <div className="min-w-0 flex-1">
                            <div className="text-xs font-medium truncate">{item.label}</div>
                            {item.description && (
                              <div className="text-2xs text-muted-foreground truncate mt-0.5">
                                {item.description}
                              </div>
                            )}
                          </div>
                        </div>

                        <div className="flex items-center gap-1.5 shrink-0">
                          {item.badge && (
                            <span className="px-1.5 py-0.5 rounded bg-muted text-3xs font-mono text-muted-foreground">
                              {item.badge}
                            </span>
                          )}
                          {selected && <CornerDownLeft className="h-3 w-3 text-muted-foreground" />}
                        </div>
                      </button>
                    </div>
                  )
                })
              )}
            </div>
          </>
        )}
      </DialogContent>
    </Dialog>
  )
}
