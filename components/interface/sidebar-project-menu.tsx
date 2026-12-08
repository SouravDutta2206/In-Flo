"use client"

import React, { useEffect, useMemo, useRef, useState } from "react"
import {
  Folder,
  FolderPlus,
  MessageSquareDashed,
  Plus,
  Search,
} from "lucide-react"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { FolderBrowser } from "@/components/interface/folder-browser"
import { cn } from "@/lib/utils"
import type { Project } from "@/types/agent"

interface SidebarProjectMenuProps {
  projects: Project[]
  currentProjectId: string | null
  defaultWorkspace?: string
  onSelectProject: (projectId: string) => Promise<void> | void
  onSelectNoProject: () => void
  onAddProject: (
    rootPath: string,
    name?: string,
    options?: { createIfMissing?: boolean }
  ) => Promise<Project | null>
}

type MenuItemEntry =
  | { kind: "add-project"; id: "add-project" }
  | { kind: "no-project"; id: "no-project" }
  | { kind: "project"; id: string; project: Project }

/**
 * T3 Code-style "New thread in project" side popover (triggered by the `+` button beside Search).
 * Contains Search projects, Add project (T3 Code-style live folder browser), No project (incognito
 * ephemeral thread), and all existing projects.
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

  const currentProjectRoot = useMemo(
    () => projects.find((p) => p.id === currentProjectId)?.rootPath ?? null,
    [projects, currentProjectId]
  )

  useEffect(() => {
    if (open) {
      setMode("list")
      setQuery("")
      setHighlightIdx(0)
      requestAnimationFrame(() => searchRef.current?.focus())
    }
  }, [open])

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

  const handleCommitAddProject = async (
    resolvedPath: string,
    meta: { createIfMissing: boolean }
  ) => {
    const created = await onAddProject(resolvedPath, undefined, {
      createIfMissing: meta.createIfMissing,
    })
    if (created) {
      setOpen(false)
      await onSelectProject(created.id)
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
        className={cn(
          "p-0 bg-popover border border-border rounded-xl shadow-xl overflow-hidden transition-[width] duration-150",
          mode === "add" ? "w-[28rem] max-w-[calc(100vw-2rem)]" : "w-[19rem]"
        )}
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
                  const showDividerBefore =
                    item.kind === "project" && prevKind !== null && prevKind !== "project"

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
          <FolderBrowser
            initialPath={defaultWorkspace || currentProjectRoot}
            currentCwd={currentProjectRoot}
            allowCreate
            submitLabel="Add"
            createLabel="Create & Add"
            placeholder="Enter project path (e.g. ~/projects/my-app)"
            onBack={() => {
              setMode("list")
              requestAnimationFrame(() => searchRef.current?.focus())
            }}
            onClose={() => setOpen(false)}
            onSubmit={handleCommitAddProject}
          />
        )}
      </PopoverContent>
    </Popover>
  )
}
