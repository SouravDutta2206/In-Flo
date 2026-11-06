"use client"

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react"
import {
  ArrowLeft,
  ArrowUp,
  Check,
  Folder,
  FolderPlus,
  Loader2,
  MessageSquareDashed,
  Plus,
  Search,
} from "lucide-react"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { cn } from "@/lib/utils"
import type { Project } from "@/types/agent"

interface SidebarProjectMenuProps {
  projects: Project[]
  currentProjectId: string | null
  defaultWorkspace?: string
  onSelectProject: (projectId: string) => Promise<void> | void
  onSelectNoProject: () => void
  onAddProject: (rootPath: string) => Promise<Project | null>
}

type MenuItemEntry =
  | { kind: "add-project"; id: "add-project" }
  | { kind: "no-project"; id: "no-project" }
  | { kind: "project"; id: string; project: Project }

/**
 * T3 Code-style "New thread in project" side popover (triggered by the `+` button beside Search).
 * Contains Search projects, Add project (inline browser), No project (incognito ephemeral thread),
 * and all existing projects. No keyboard shortcut is bound to this menu.
 */
export function SidebarProjectMenu({
  projects,
  currentProjectId,
  defaultWorkspace,
  onSelectProject,
  onSelectNoProject,
  onAddProject,
}: SidebarProjectMenuProps) {
  const [open, setOpen] = useState(false)
  const [mode, setMode] = useState<"list" | "add">("list")
  const [query, setQuery] = useState("")
  const [highlightIdx, setHighlightIdx] = useState(0)
  const searchRef = useRef<HTMLInputElement>(null)

  // Inline Add Project browser state
  const [browsePath, setBrowsePath] = useState("")
  const [pathInput, setPathInput] = useState("")
  const [parentPath, setParentPath] = useState<string | null>(null)
  const [dirs, setDirs] = useState<Array<{ name: string; path: string }>>([])
  const [browsing, setBrowsing] = useState(false)
  const [adding, setAdding] = useState(false)

  const browse = useCallback(async (targetPath: string) => {
    setBrowsing(true)
    try {
      const qs = targetPath ? `?path=${encodeURIComponent(targetPath)}` : ""
      const res = await fetch(`/api/workspace${qs}`)
      if (!res.ok) return
      const data = (await res.json()) as {
        current: string
        parent: string | null
        directories: Array<{ name: string; path: string }>
      }
      setBrowsePath(data.current)
      setPathInput(data.current)
      setParentPath(data.parent)
      setDirs(data.directories || [])
    } finally {
      setBrowsing(false)
    }
  }, [])

  useEffect(() => {
    if (open) {
      setMode("list")
      setQuery("")
      setHighlightIdx(0)
      requestAnimationFrame(() => searchRef.current?.focus())
    }
  }, [open])

  useEffect(() => {
    if (open && mode === "add") {
      void browse(defaultWorkspace || "")
    }
  }, [open, mode, defaultWorkspace, browse])

  const items = useMemo<MenuItemEntry[]>(() => {
    const q = query.trim().toLowerCase()
    const list: MenuItemEntry[] = []

    const addMatches = !q || "add project folder directory".includes(q)
    const noProjectMatches = !q || "no project incognito scratch ephemeral none without".includes(q)

    if (addMatches) list.push({ kind: "add-project", id: "add-project" })
    if (noProjectMatches) list.push({ kind: "no-project", id: "no-project" })

    const filteredProjects = projects.filter((p) => {
      if (!q) return true
      return (
        p.name.toLowerCase().includes(q) ||
        p.rootPath.toLowerCase().includes(q)
      )
    })

    for (const p of filteredProjects) {
      list.push({ kind: "project", id: p.id, project: p })
    }

    return list
  }, [projects, query])

  useEffect(() => {
    setHighlightIdx(0)
  }, [query])

  const activateItem = async (item: MenuItemEntry) => {
    if (item.kind === "add-project") {
      if (typeof window !== "undefined" && window.infloDesktop?.pickDirectory) {
        const picked = await window.infloDesktop.pickDirectory(defaultWorkspace || undefined)
        if (picked) {
          await handleCommitAddProject(picked)
        }
        return
      }
      setMode("add")
      return
    }
    if (item.kind === "no-project") {
      setOpen(false)
      onSelectNoProject()
      return
    }
    setOpen(false)
    await onSelectProject(item.project.id)
  }

  const handleCommitAddProject = async (candidate: string) => {
    const trimmed = candidate.trim()
    if (!trimmed || adding) return
    setAdding(true)
    try {
      const created = await onAddProject(trimmed)
      if (created) {
        setOpen(false)
        await onSelectProject(created.id)
      }
    } finally {
      setAdding(false)
    }
  }

  const handleSearchKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "ArrowDown") {
      e.preventDefault()
      if (items.length > 0) setHighlightIdx((i) => (i + 1) % items.length)
    } else if (e.key === "ArrowUp") {
      e.preventDefault()
      if (items.length > 0) setHighlightIdx((i) => (i - 1 + items.length) % items.length)
    } else if (e.key === "Enter") {
      e.preventDefault()
      const target = items[highlightIdx]
      if (target) void activateItem(target)
    } else if (e.key === "Escape") {
      e.preventDefault()
      setOpen(false)
    }
  }

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          title="New thread"
          aria-label="New thread"
          className={cn(
            "inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-md text-sidebar-muted-foreground transition-colors hover:bg-sidebar-row-hover hover:text-sidebar-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
            open && "bg-sidebar-row-hover text-sidebar-foreground"
          )}
        >
          <Plus className="h-4 w-4" />
        </button>
      </PopoverTrigger>

      <PopoverContent
        side="right"
        align="start"
        sideOffset={8}
        className="w-[19rem] p-0 bg-popover border border-border rounded-xl shadow-xl overflow-hidden"
      >
        {mode === "list" ? (
          <div className="flex flex-col">
            {/* Search input */}
            <div className="flex items-center gap-2 border-b border-border/70 px-3 py-2">
              <Search className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
              <input
                ref={searchRef}
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                onKeyDown={handleSearchKeyDown}
                placeholder="Search projects..."
                aria-label="Search projects"
                className="w-full bg-transparent text-xs text-foreground placeholder:text-muted-foreground focus:outline-none"
              />
            </div>

            {/* Menu items */}
            <div className="max-h-80 overflow-y-auto p-1.5 space-y-0.5">
              {items.length === 0 ? (
                <div className="py-6 text-center text-xs text-muted-foreground">
                  No matching projects.
                </div>
              ) : (
                items.map((item, idx) => {
                  const isHighlighted = idx === highlightIdx
                  const prevKind = idx > 0 ? items[idx - 1].kind : null
                  const showDividerBefore = item.kind === "project" && prevKind !== null && prevKind !== "project"

                  if (item.kind === "add-project") {
                    return (
                      <button
                        key={item.id}
                        type="button"
                        onMouseEnter={() => setHighlightIdx(idx)}
                        onClick={() => void activateItem(item)}
                        className={cn(
                          "flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left text-xs transition-colors",
                          isHighlighted
                            ? "bg-accent text-accent-foreground"
                            : "text-foreground/90 hover:bg-accent/70"
                        )}
                      >
                        <FolderPlus className="h-4 w-4 shrink-0 text-muted-foreground" />
                        <span className="min-w-0 flex-1 truncate font-medium">Add project</span>
                      </button>
                    )
                  }

                  if (item.kind === "no-project") {
                    return (
                      <button
                        key={item.id}
                        type="button"
                        onMouseEnter={() => setHighlightIdx(idx)}
                        onClick={() => void activateItem(item)}
                        className={cn(
                          "flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left text-xs transition-colors",
                          isHighlighted
                            ? "bg-accent text-accent-foreground"
                            : "text-foreground/90 hover:bg-accent/70"
                        )}
                      >
                        <MessageSquareDashed className="h-4 w-4 shrink-0 text-muted-foreground" />
                        <div className="min-w-0 flex-1">
                          <div className="font-medium truncate">No project</div>
                          <div className="text-3xs text-muted-foreground truncate">
                            Incognito · not saved
                          </div>
                        </div>
                      </button>
                    )
                  }

                  const isCurrent = currentProjectId === item.project.id
                  return (
                    <React.Fragment key={item.id}>
                      {showDividerBefore && (
                        <div className="my-1.5 border-t border-border/60" />
                      )}
                      <button
                        type="button"
                        onMouseEnter={() => setHighlightIdx(idx)}
                        onClick={() => void activateItem(item)}
                        className={cn(
                          "flex w-full items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left text-xs transition-colors",
                          isHighlighted
                            ? "bg-accent text-accent-foreground"
                            : "text-foreground/90 hover:bg-accent/70"
                        )}
                      >
                        <Folder className="h-4 w-4 shrink-0 text-muted-foreground" />
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-1.5 min-w-0">
                            <span className="truncate font-medium">{item.project.name}</span>
                            {isCurrent && (
                              <span className="shrink-0 text-3xs text-muted-foreground">
                                Current
                              </span>
                            )}
                          </div>
                          <div className="truncate font-mono text-3xs text-muted-foreground">
                            {item.project.rootPath}
                          </div>
                        </div>
                      </button>
                    </React.Fragment>
                  )
                })
              )}
            </div>
          </div>
        ) : (
          /* Inline Add Project Directory Browser */
          <div className="p-3 space-y-2.5">
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={() => setMode("list")}
                className="inline-flex h-6 w-6 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground transition-colors"
                title="Back"
              >
                <ArrowLeft className="h-3.5 w-3.5" />
              </button>
              <div className="min-w-0">
                <div className="text-xs font-semibold text-foreground">Add Project</div>
                <p className="text-3xs text-muted-foreground">
                  Choose a local folder to start a thread in.
                </p>
              </div>
            </div>

            <div className="flex gap-1.5">
              <Input
                value={pathInput}
                onChange={(e) => setPathInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") void handleCommitAddProject(pathInput)
                }}
                placeholder="D:\Projects\..."
                className="h-7 text-xs font-mono rounded-md bg-background"
              />
              <Button
                type="button"
                size="sm"
                disabled={adding || !pathInput.trim()}
                onClick={() => void handleCommitAddProject(pathInput)}
                className="h-7 px-2.5 rounded-md text-xs shrink-0"
              >
                {adding ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <>
                    <Check className="h-3.5 w-3.5 mr-1" />
                    Add
                  </>
                )}
              </Button>
            </div>

            <div className="border border-border rounded-md overflow-hidden">
              <div className="flex items-center justify-between px-2 py-1 bg-muted/50 border-b border-border text-3xs">
                <span className="font-mono text-muted-foreground truncate">{browsePath}</span>
                {parentPath && (
                  <button
                    type="button"
                    onClick={() => void browse(parentPath)}
                    className="flex items-center gap-0.5 text-primary hover:underline shrink-0 ml-2"
                  >
                    <ArrowUp className="h-3 w-3" />
                    Up
                  </button>
                )}
              </div>
              <div className="max-h-48 overflow-y-auto divide-y divide-border/40">
                {browsing ? (
                  <div className="flex items-center justify-center py-5">
                    <Loader2 className="h-3.5 w-3.5 animate-spin text-muted-foreground" />
                  </div>
                ) : dirs.length === 0 ? (
                  <div className="py-4 text-center text-2xs text-muted-foreground">
                    No subdirectories
                  </div>
                ) : (
                  dirs.map((d) => (
                    <button
                      key={d.path}
                      type="button"
                      onClick={() => void browse(d.path)}
                      onDoubleClick={() => void handleCommitAddProject(d.path)}
                      className="w-full flex items-center gap-2 px-2 py-1.5 text-xs text-left hover:bg-accent transition-colors"
                    >
                      <Folder className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
                      <span className="truncate">{d.name}</span>
                    </button>
                  ))
                )}
              </div>
            </div>
          </div>
        )}
      </PopoverContent>
    </Popover>
  )
}
