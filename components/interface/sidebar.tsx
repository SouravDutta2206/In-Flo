"use client"

import React, { useState, useEffect, useMemo, useRef, useCallback } from "react"
import { useTheme } from "next-themes"
import { useSettingsModalStore } from "@/lib/settings-modal-store"
import {
  CheckCircle2,
  ChevronDown,
  Code2,
  Copy,
  Folder,
  FolderOpen,
  MessageSquare,
  Moon,
  Pencil,
  Pin,
  PinOff,
  Plus,
  Search,
  Settings,
  Sun,
  Trash2,
  Undo2,
  X,
} from "lucide-react"
import { useChat } from "@/context/chat-context"
import { Button } from "@/components/ui/button"
import { useMobile } from "@/hooks/use-mobile"
import { cn } from "@/lib/utils"
import type { Project, Thread } from "@/types/agent"
import { SidebarProjectMenu } from "@/components/interface/sidebar-project-menu"
import {
  SettledSectionHeader,
  SidebarContextMenu,
  SidebarThreadRow,
  type ContextMenuEntry,
} from "@/components/interface/sidebar-thread-row"

interface SidebarProps {
  onClose: () => void
}

const COLLAPSED_PROJECTS_STORAGE_KEY = "inflo:sidebar:collapsed-projects"
const SETTLED_EXPANDED_STORAGE_KEY = "inflo:sidebar:settled-expanded"
const SETTLED_INITIAL_COUNT = 5
const SETTLED_PAGE_COUNT = 10

function threadActivityMs(thread: Thread): number {
  const ts = thread.lastMessageAt || thread.updatedAt || thread.createdAt
  const parsed = Date.parse(ts)
  return Number.isFinite(parsed) ? parsed : 0
}

function threadMessageSentMs(thread: Thread): number {
  const ts = thread.lastMessageAt || thread.createdAt
  const parsed = Date.parse(ts)
  return Number.isFinite(parsed) ? parsed : 0
}

interface ProjectFolderGroup {
  project: Project
  threads: Thread[]
  latestMessageMs: number
}

interface ProjectFolderHeaderProps {
  project: Project
  collapsed: boolean
  threadCount: number
  onToggle: () => void
  onNewThread: () => void
  onContextMenu: (e: React.MouseEvent) => void
}

function ProjectFolderHeader({
  project,
  collapsed,
  threadCount,
  onToggle,
  onNewThread,
  onContextMenu,
}: ProjectFolderHeaderProps) {
  return (
    <div
      className="group/project-folder relative flex items-center"
      onContextMenu={(e) => {
        e.preventDefault()
        e.stopPropagation()
        onContextMenu(e)
      }}
    >
      <button
        type="button"
        aria-expanded={!collapsed}
        onClick={onToggle}
        className="flex h-8 w-full cursor-pointer items-center gap-2 rounded-md px-2 text-left outline-none transition-colors hover:bg-sidebar-row-hover focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
      >
        {collapsed ? (
          <Folder className="h-3.5 w-3.5 shrink-0 text-sidebar-muted-foreground" />
        ) : (
          <FolderOpen className="h-3.5 w-3.5 shrink-0 text-sidebar-muted-foreground" />
        )}
        <span className="min-w-0 flex-1 truncate text-[13px] font-medium text-sidebar-foreground/90">
          {project.name}
        </span>

        {/* Trailing count (shown when collapsed, hidden on hover when + appears) */}
        <span className="flex min-w-4 shrink-0 justify-end">
          {collapsed && threadCount > 0 ? (
            <span className="text-xs tabular-nums text-sidebar-muted-foreground group-hover/project-folder:invisible">
              {threadCount}
            </span>
          ) : null}
        </span>

        <ChevronDown
          aria-hidden="true"
          className={cn(
            "h-3 w-3 shrink-0 text-sidebar-muted-foreground transition-transform duration-150",
            collapsed && "-rotate-90"
          )}
        />
      </button>

      {/* Subtle hover '+' button positioned over count slot, left of chevron (mirrors T3 Code) */}
      <span className="pointer-events-none absolute inset-y-0 right-6 flex items-center opacity-0 transition-opacity focus-within:pointer-events-auto focus-within:opacity-100 group-hover/project-folder:pointer-events-auto group-hover/project-folder:opacity-100">
        <button
          type="button"
          aria-label={`New thread in ${project.name}`}
          onClick={(e) => {
            e.stopPropagation()
            onNewThread()
          }}
          className="inline-flex h-5 w-5 items-center justify-center rounded text-sidebar-muted-foreground transition-colors hover:bg-accent hover:text-sidebar-foreground"
        >
          <Plus className="h-3.5 w-3.5" />
        </button>
      </span>
    </div>
  )
}

export function Sidebar({ onClose }: SidebarProps) {
  const {
    activeSpace,
    setActiveSpace,
    projects,
    addProject,
    deleteProjectById,
    threads,
    currentThread,
    threadRuns,
    activeRunThreadId,
    isGenerating,
    isWaitingForUser,
    settings,
    createNewThread,
    createEphemeralThread,
    selectThread,
    renameThreadById,
    togglePinThreadById,
    settleThreadById,
    unsettleThreadById,
    deleteThreadById,
  } = useChat()

  const isMobile = useMobile()
  const { resolvedTheme, setTheme } = useTheme()
  const [mounted, setMounted] = useState(false)
  const [searchQuery, setSearchQuery] = useState("")
  const [renamingThreadId, setRenamingThreadId] = useState<string | null>(null)
  const [collapsedProjects, setCollapsedProjects] = useState<Record<string, boolean>>({})
  const [settledExpanded, setSettledExpanded] = useState(false)
  const [settledVisibleCount, setSettledVisibleCount] = useState(SETTLED_INITIAL_COUNT)
  const [contextMenu, setContextMenu] = useState<{
    position: { x: number; y: number }
    items: ContextMenuEntry[]
  } | null>(null)
  const searchInputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    setMounted(true)
    try {
      const savedCollapsed = window.localStorage.getItem(COLLAPSED_PROJECTS_STORAGE_KEY)
      if (savedCollapsed) {
        const parsed = JSON.parse(savedCollapsed)
        if (parsed && typeof parsed === "object") {
          setCollapsedProjects(parsed as Record<string, boolean>)
        }
      }
      const savedSettled = window.localStorage.getItem(SETTLED_EXPANDED_STORAGE_KEY)
      if (savedSettled === "true") {
        setSettledExpanded(true)
      }
    } catch {
      // ignore localStorage errors
    }
  }, [])

  const toggleProjectCollapsed = useCallback((projectId: string) => {
    setCollapsedProjects((prev) => {
      const next = { ...prev, [projectId]: !prev[projectId] }
      try {
        window.localStorage.setItem(COLLAPSED_PROJECTS_STORAGE_KEY, JSON.stringify(next))
      } catch {
        // ignore
      }
      return next
    })
  }, [])

  const toggleSettledExpanded = useCallback(() => {
    setSettledExpanded((prev) => {
      const next = !prev
      try {
        window.localStorage.setItem(SETTLED_EXPANDED_STORAGE_KEY, String(next))
      } catch {
        // ignore
      }
      return next
    })
  }, [])

  const projectsById = useMemo(
    () => new Map(projects.map((p) => [p.id, p])),
    [projects]
  )

  const resolveProjectForThread = useCallback(
    (t: Thread): Project | null => {
      if (t.projectId && projectsById.has(t.projectId)) {
        return projectsById.get(t.projectId)!
      }
      if (t.workspacePath) {
        const lower = t.workspacePath.toLowerCase()
        const match = projects.find((p) => p.rootPath.toLowerCase() === lower)
        if (match) return match
      }
      return null
    },
    [projects, projectsById]
  )

  // Partition current-space threads into Active vs Settled, filtered by Search
  const { activeThreads, settledThreads } = useMemo(() => {
    const q = searchQuery.trim().toLowerCase()
    const active: Thread[] = []
    const settled: Thread[] = []

    for (const t of threads) {
      if (t.space !== activeSpace) continue
      if (q) {
        const proj = activeSpace === "code" ? resolveProjectForThread(t) : null
        const matchesTitle = t.title.toLowerCase().includes(q)
        const matchesBranch = (t.lastEditedBranch || "").toLowerCase().includes(q)
        const matchesProject = (proj?.name || "").toLowerCase().includes(q)
        if (!matchesTitle && !matchesBranch && !matchesProject) continue
      }
      if (t.archived) settled.push(t)
      else active.push(t)
    }

    active.sort((a, b) => {
      if (a.pinned !== b.pinned) return Number(b.pinned) - Number(a.pinned)
      return threadActivityMs(b) - threadActivityMs(a)
    })

    settled.sort((a, b) => threadActivityMs(b) - threadActivityMs(a))

    return { activeThreads: active, settledThreads: settled }
  }, [threads, activeSpace, searchQuery, resolveProjectForThread])

  // Group active Code threads by project, ordered by most recent message sent time,
  // and split into Expanded (top) and Minimized (bottom, sitting above Settled).
  const codeFolderPartitions = useMemo(() => {
    if (activeSpace !== "code") {
      return {
        expandedFolders: [] as ProjectFolderGroup[],
        minimizedFolders: [] as ProjectFolderGroup[],
        unassigned: [] as Thread[],
      }
    }

    const byProject = new Map<string, Thread[]>()
    const unassigned: Thread[] = []

    for (const p of projects) {
      byProject.set(p.id, [])
    }

    for (const t of activeThreads) {
      const proj = resolveProjectForThread(t)
      if (proj && byProject.has(proj.id)) {
        byProject.get(proj.id)!.push(t)
      } else {
        unassigned.push(t)
      }
    }

    const allGroups: ProjectFolderGroup[] = projects.map((project) => {
      const projThreads = byProject.get(project.id) || []
      let latestMessageMs = 0
      for (const t of projThreads) {
        const ms = threadMessageSentMs(t)
        if (ms > latestMessageMs) latestMessageMs = ms
      }
      if (latestMessageMs === 0) {
        const projFallback = Date.parse(project.updatedAt || project.createdAt)
        latestMessageMs = Number.isFinite(projFallback) ? projFallback : 0
      }
      return {
        project,
        threads: projThreads,
        latestMessageMs,
      }
    })

    // Sort strictly by most recent message sent time (descending)
    allGroups.sort((a, b) => b.latestMessageMs - a.latestMessageMs)

    const isSearching = searchQuery.trim().length > 0
    const expandedFolders: ProjectFolderGroup[] = []
    const minimizedFolders: ProjectFolderGroup[] = []

    for (const group of allGroups) {
      // While searching, show folders that have matching threads expanded so results are visible
      if (isSearching) {
        if (group.threads.length > 0) expandedFolders.push(group)
        continue
      }
      if (collapsedProjects[group.project.id]) {
        minimizedFolders.push(group)
      } else {
        expandedFolders.push(group)
      }
    }

    return { expandedFolders, minimizedFolders, unassigned }
  }, [activeSpace, projects, activeThreads, collapsedProjects, resolveProjectForThread, searchQuery])

  // Settled shelf rendering list (mirrors T3 Code: collapsed shelf still keeps currently open settled thread visible)
  const { visibleSettledThreads, hiddenSettledCount } = useMemo(() => {
    if (settledThreads.length === 0) {
      return { visibleSettledThreads: [] as Thread[], hiddenSettledCount: 0 }
    }
    if (settledExpanded || searchQuery.trim().length > 0) {
      const visible = settledThreads.slice(0, settledVisibleCount)
      const hidden = Math.max(0, settledThreads.length - visible.length)
      return { visibleSettledThreads: visible, hiddenSettledCount: hidden }
    }
    const activeSettled = currentThread
      ? settledThreads.find((t) => t.id === currentThread.id)
      : undefined
    return {
      visibleSettledThreads: activeSettled ? [activeSettled] : [],
      hiddenSettledCount: 0,
    }
  }, [settledThreads, settledExpanded, settledVisibleCount, currentThread, searchQuery])

  const handleNewThreadInProject = async (projectId: string) => {
    await createNewThread({ space: "code", projectId })
    // Auto-expand the project folder so the new thread is immediately visible
    setCollapsedProjects((prev) => {
      if (!prev[projectId]) return prev
      const next = { ...prev, [projectId]: false }
      try {
        window.localStorage.setItem(COLLAPSED_PROJECTS_STORAGE_KEY, JSON.stringify(next))
      } catch {
        // ignore
      }
      return next
    })
    if (isMobile) onClose()
  }

  const handleNewChat = async () => {
    await createNewThread({ space: "chat", projectId: null })
    if (isMobile) onClose()
  }

  const handleOpenIncognito = () => {
    createEphemeralThread()
    if (isMobile) onClose()
  }

  const handleSelectThread = async (id: string) => {
    await selectThread(id)
    if (isMobile) onClose()
  }

  const openThreadContextMenu = useCallback(
    (e: React.MouseEvent, thread: Thread) => {
      const isSettled = Boolean(thread.archived)
      const items: ContextMenuEntry[] = [
        ...(!isSettled
          ? [
              {
                id: thread.pinned ? "unpin" : "pin",
                label: thread.pinned ? "Unpin thread" : "Pin thread",
                icon: thread.pinned ? <PinOff className="h-3.5 w-3.5" /> : <Pin className="h-3.5 w-3.5" />,
                onSelect: () => void togglePinThreadById(thread.id),
              },
            ]
          : []),
        {
          id: isSettled ? "unsettle" : "settle",
          label: isSettled ? "Un-settle thread" : "Settle thread",
          icon: isSettled ? (
            <Undo2 className="h-3.5 w-3.5" />
          ) : (
            <CheckCircle2 className="h-3.5 w-3.5" />
          ),
          onSelect: () => {
            if (isSettled) void unsettleThreadById(thread.id)
            else void settleThreadById(thread.id)
          },
        },
        {
          id: "rename",
          label: "Rename thread",
          icon: <Pencil className="h-3.5 w-3.5" />,
          separatorBefore: true,
          onSelect: () => setRenamingThreadId(thread.id),
        },
        ...(thread.workspacePath
          ? [
              {
                id: "copy-path",
                label: "Copy workspace path",
                icon: <Copy className="h-3.5 w-3.5" />,
                onSelect: () => {
                  if (navigator.clipboard && thread.workspacePath) {
                    void navigator.clipboard.writeText(thread.workspacePath)
                  }
                },
              },
            ]
          : []),
        {
          id: "copy-id",
          label: "Copy thread ID",
          icon: <Copy className="h-3.5 w-3.5" />,
          onSelect: () => {
            if (navigator.clipboard) {
              void navigator.clipboard.writeText(thread.id)
            }
          },
        },
        {
          id: "delete",
          label: "Delete",
          icon: <Trash2 className="h-3.5 w-3.5" />,
          destructive: true,
          separatorBefore: true,
          onSelect: () => void deleteThreadById(thread.id),
        },
      ]
      setContextMenu({ position: { x: e.clientX, y: e.clientY }, items })
    },
    [deleteThreadById, settleThreadById, togglePinThreadById, unsettleThreadById]
  )

  const openProjectContextMenu = useCallback(
    (e: React.MouseEvent, project: Project) => {
      const items: ContextMenuEntry[] = [
        {
          id: "new-thread",
          label: "New thread",
          icon: <Plus className="h-3.5 w-3.5" />,
          onSelect: () => void handleNewThreadInProject(project.id),
        },
        {
          id: "copy-path",
          label: "Copy path",
          icon: <Copy className="h-3.5 w-3.5" />,
          onSelect: () => {
            if (navigator.clipboard) {
              void navigator.clipboard.writeText(project.rootPath)
            }
          },
        },
        ...(projects.length > 1
          ? [
              {
                id: "remove-project",
                label: "Remove project",
                icon: <Trash2 className="h-3.5 w-3.5" />,
                destructive: true,
                separatorBefore: true,
                onSelect: () => void deleteProjectById(project.id),
              },
            ]
          : []),
      ]
      setContextMenu({ position: { x: e.clientX, y: e.clientY }, items })
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [projects.length, deleteProjectById]
  )

  const renderThreadRow = (thread: Thread, opts?: { settled?: boolean }) => {
    const isSettled = Boolean(opts?.settled)
    const proj = activeSpace === "code" ? resolveProjectForThread(thread) : null
    const runInfo = threadRuns[thread.id]
    const rowRunning = Boolean(
      (runInfo &&
        (runInfo.status === "starting" ||
          runInfo.status === "running" ||
          runInfo.status === "waiting_input")) ||
        (isGenerating && activeRunThreadId === thread.id)
    )
    const rowWaiting = Boolean(
      runInfo?.waitingForUser ||
        (isGenerating && activeRunThreadId === thread.id && isWaitingForUser)
    )
    const rowQueued = runInfo?.queuedCount ?? 0
    return (
      <SidebarThreadRow
        key={thread.id}
        thread={thread}
        variant={activeSpace}
        isSettled={isSettled}
        projectName={isSettled ? proj?.name ?? null : null}
        fallbackBranch={proj?.git?.branch ?? null}
        isSelected={currentThread?.id === thread.id}
        isRunning={rowRunning}
        isWaiting={rowWaiting}
        queuedCount={rowQueued}
        isRenaming={renamingThreadId === thread.id}
        onSelect={() => void handleSelectThread(thread.id)}
        onStartRename={() => setRenamingThreadId(thread.id)}
        onCommitRename={(title) => {
          setRenamingThreadId(null)
          void renameThreadById(thread.id, title)
        }}
        onCancelRename={() => setRenamingThreadId(null)}
        onSettle={() => void settleThreadById(thread.id)}
        onUnsettle={() => void unsettleThreadById(thread.id)}
        onContextMenu={(e) => openThreadContextMenu(e, thread)}
      />
    )
  }

  if (!mounted) {
    return <div className="flex flex-col h-full bg-sidebar" />
  }

  const hasBottomSection =
    (activeSpace === "code" && codeFolderPartitions.minimizedFolders.length > 0) ||
    settledThreads.length > 0

  return (
    <aside
      data-app-sidebar
      className="flex flex-col h-full bg-sidebar text-sidebar-foreground select-none"
    >
      {/* Top Bar: Brand (+ Mobile Close) */}
      <div className="flex items-center justify-between gap-1.5 px-3 h-12 shrink-0 border-b border-sidebar-border/70">
        <div className="flex items-center gap-2 min-w-0">
          <div className="h-5 w-5 rounded-md bg-foreground text-background flex items-center justify-center text-2xs font-bold tracking-tight shrink-0">
            IF
          </div>
          <span className="text-sm font-semibold tracking-tight truncate">In-Flo</span>
        </div>

        {isMobile && (
          <Button
            variant="ghost"
            size="icon"
            onClick={onClose}
            className="h-7 w-7 rounded-md text-sidebar-muted-foreground hover:text-sidebar-foreground"
          >
            <X className="h-4 w-4" />
          </Button>
        )}
      </div>

      {/* Workspace Tabs (Chat | Code) + Search & '+' Project Menu below */}
      <div className="px-2.5 pt-2.5 pb-1.5 shrink-0 space-y-2">
        <div
          role="tablist"
          aria-label="Workspace space"
          className="grid grid-cols-2 gap-0.5 p-0.5 rounded-lg bg-muted/80 border border-sidebar-border"
        >
          <button
            type="button"
            role="tab"
            aria-selected={activeSpace === "chat"}
            onClick={() => setActiveSpace("chat")}
            className={cn(
              "flex items-center justify-center gap-1.5 h-7 rounded-md text-xs font-medium transition-all",
              activeSpace === "chat"
                ? "bg-sidebar-row-active text-sidebar-foreground shadow-sm"
                : "text-sidebar-muted-foreground hover:text-sidebar-foreground"
            )}
          >
            <MessageSquare className="h-3.5 w-3.5" />
            <span>Chat</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeSpace === "code"}
            onClick={() => setActiveSpace("code")}
            className={cn(
              "flex items-center justify-center gap-1.5 h-7 rounded-md text-xs font-medium transition-all",
              activeSpace === "code"
                ? "bg-sidebar-row-active text-sidebar-foreground shadow-sm"
                : "text-sidebar-muted-foreground hover:text-sidebar-foreground"
            )}
          >
            <Code2 className="h-3.5 w-3.5" />
            <span>Code</span>
          </button>
        </div>

        {/* T3 Code-style Search bar + '+' Project Search Menu below workspace tabs */}
        <div className="flex items-center gap-1">
          <div className="flex h-8 min-w-0 flex-1 items-center gap-2 rounded-md px-2 text-xs text-sidebar-muted-foreground transition-colors hover:bg-sidebar-row-hover hover:text-sidebar-foreground focus-within:bg-sidebar-row-hover focus-within:text-sidebar-foreground focus-within:ring-1 focus-within:ring-inset focus-within:ring-ring/70">
            <Search className="h-3.5 w-3.5 shrink-0 opacity-75" />
            <input
              ref={searchInputRef}
              type="search"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Escape" && searchQuery) {
                  e.preventDefault()
                  setSearchQuery("")
                }
              }}
              placeholder="Search"
              aria-label="Search threads"
              className="min-w-0 flex-1 bg-transparent text-xs text-sidebar-foreground placeholder:text-sidebar-muted-foreground focus:outline-none [&::-webkit-search-cancel-button]:hidden"
            />
            {searchQuery && (
              <button
                type="button"
                aria-label="Clear search"
                onClick={() => {
                  setSearchQuery("")
                  searchInputRef.current?.focus()
                }}
                className="shrink-0 rounded p-0.5 text-sidebar-muted-foreground hover:text-sidebar-foreground"
              >
                <X className="h-3 w-3" />
              </button>
            )}
          </div>

          <SidebarProjectMenu
            projects={projects}
            currentProjectId={currentThread?.projectId ?? null}
            defaultWorkspace={settings.defaultWorkspace}
            onSelectProject={handleNewThreadInProject}
            onSelectNoProject={handleOpenIncognito}
            onAddProject={addProject}
          />
        </div>
      </div>

      {/* Scrollable Thread List: Expanded Folders / Chat List at top, Minimized Folders + Settled at bottom */}
      <div className="flex-1 overflow-y-auto px-2 py-1 flex flex-col">
        {activeSpace === "chat" ? (
          <div className="space-y-1">
            <div className="flex items-center justify-between px-2 py-1">
              <span className="text-2xs font-medium uppercase tracking-wider text-sidebar-muted-foreground">
                Chat
              </span>
              <button
                type="button"
                onClick={() => void handleNewChat()}
                title="New Chat"
                className="p-0.5 rounded text-sidebar-muted-foreground hover:text-sidebar-foreground hover:bg-sidebar-row-hover transition-colors"
              >
                <Plus className="h-3.5 w-3.5" />
              </button>
            </div>

            {activeThreads.length === 0 ? (
              <div className="px-2 py-6 text-center text-xs text-sidebar-muted-foreground">
                {searchQuery ? "No matching chats" : "No chats yet"}
              </div>
            ) : (
              <div className="space-y-0.5">
                {activeThreads.map((thread) => renderThreadRow(thread))}
              </div>
            )}
          </div>
        ) : (
          /* Code Space: Expanded project folders sorted by most recent message sent time */
          <div className="space-y-2">
            {codeFolderPartitions.expandedFolders.map(({ project, threads: projectThreads }) => (
              <div key={project.id} className="space-y-0.5">
                <ProjectFolderHeader
                  project={project}
                  collapsed={false}
                  threadCount={projectThreads.length}
                  onToggle={() => toggleProjectCollapsed(project.id)}
                  onNewThread={() => void handleNewThreadInProject(project.id)}
                  onContextMenu={(e) => openProjectContextMenu(e, project)}
                />

                <div className="pl-3 space-y-0.5">
                  {projectThreads.length === 0 ? (
                    <button
                      type="button"
                      onClick={() => void handleNewThreadInProject(project.id)}
                      className="w-full text-left px-2 py-1 text-2xs text-sidebar-muted-foreground/75 hover:text-sidebar-foreground rounded-md hover:bg-sidebar-row-hover transition-colors"
                    >
                      + Start a thread...
                    </button>
                  ) : (
                    projectThreads.map((thread) => renderThreadRow(thread))
                  )}
                </div>
              </div>
            ))}

            {codeFolderPartitions.unassigned.length > 0 && (
              <div className="space-y-0.5">
                <div className="px-2 py-1 text-2xs font-medium uppercase tracking-wider text-sidebar-muted-foreground">
                  Other
                </div>
                <div className="space-y-0.5">
                  {codeFolderPartitions.unassigned.map((thread) => renderThreadRow(thread))}
                </div>
              </div>
            )}

            {codeFolderPartitions.expandedFolders.length === 0 &&
              codeFolderPartitions.unassigned.length === 0 &&
              searchQuery.trim().length > 0 && (
                <div className="px-2 py-6 text-center text-xs text-sidebar-muted-foreground">
                  No matching threads
                </div>
              )}
          </div>
        )}

        {/* Bottom Dock inside scroll viewport: Minimized Project Folders (above) + Settled / Archive Shelf (below) */}
        {hasBottomSection && (
          <div className="mt-auto pt-3 space-y-1">
            {/* Minimized project folders sit directly above the Settled / Archive section,
                also ordered by most recent message sent time */}
            {activeSpace === "code" && codeFolderPartitions.minimizedFolders.length > 0 && (
              <div className="space-y-0.5 border-t border-sidebar-border/50 pt-2">
                {codeFolderPartitions.minimizedFolders.map(({ project, threads: projectThreads }) => (
                  <ProjectFolderHeader
                    key={project.id}
                    project={project}
                    collapsed={true}
                    threadCount={projectThreads.length}
                    onToggle={() => toggleProjectCollapsed(project.id)}
                    onNewThread={() => void handleNewThreadInProject(project.id)}
                    onContextMenu={(e) => openProjectContextMenu(e, project)}
                  />
                ))}
              </div>
            )}

            {/* T3 Code Settled / Archive Shelf */}
            {settledThreads.length > 0 && (
              <div className="space-y-0.5 border-t border-sidebar-border/50 pt-1">
                <SettledSectionHeader
                  count={settledThreads.length}
                  expanded={settledExpanded || searchQuery.trim().length > 0}
                  onToggle={toggleSettledExpanded}
                />

                {visibleSettledThreads.length > 0 && (
                  <div className="space-y-0.5 pb-1">
                    {visibleSettledThreads.map((thread) =>
                      renderThreadRow(thread, { settled: true })
                    )}

                    {hiddenSettledCount > 0 && (
                      <button
                        type="button"
                        onClick={() =>
                          setSettledVisibleCount((c) => c + SETTLED_PAGE_COUNT)
                        }
                        className="flex h-8 w-full cursor-pointer items-center gap-2 rounded-md px-2 text-left text-xs text-sidebar-muted-foreground transition-colors hover:bg-sidebar-row-hover hover:text-sidebar-foreground"
                      >
                        <ChevronDown className="h-3.5 w-3.5 shrink-0" />
                        <span>
                          Show {Math.min(hiddenSettledCount, SETTLED_PAGE_COUNT)} more
                        </span>
                      </button>
                    )}
                  </div>
                )}
              </div>
            )}
          </div>
        )}
      </div>

      {/* Footer: Settings + Theme Toggle */}
      <div className="mt-auto px-2 py-2 border-t border-sidebar-border/70 flex items-center justify-between gap-1 shrink-0">
        <button
          type="button"
          onClick={() => {
            useSettingsModalStore.getState().openSettings()
            if (isMobile) onClose()
          }}
          className="flex items-center gap-2 px-2 py-1.5 rounded-md text-xs text-sidebar-muted-foreground hover:text-sidebar-foreground hover:bg-sidebar-row-hover transition-colors flex-1 min-w-0"
        >
          <Settings className="h-3.5 w-3.5 shrink-0" />
          <span className="truncate">Settings</span>
        </button>

        <Button
          variant="ghost"
          size="icon"
          onClick={() => setTheme(resolvedTheme === "dark" ? "light" : "dark")}
          title={resolvedTheme === "dark" ? "Switch to light mode" : "Switch to dark mode"}
          className="h-7 w-7 rounded-md text-sidebar-muted-foreground hover:text-sidebar-foreground hover:bg-sidebar-row-hover shrink-0"
        >
          {resolvedTheme === "dark" ? (
            <Sun className="h-3.5 w-3.5" />
          ) : (
            <Moon className="h-3.5 w-3.5" />
          )}
        </Button>
      </div>

      {/* Portal Right-Click Context Menu */}
      <SidebarContextMenu
        position={contextMenu?.position ?? null}
        items={contextMenu?.items ?? []}
        onClose={() => setContextMenu(null)}
      />
    </aside>
  )
}
