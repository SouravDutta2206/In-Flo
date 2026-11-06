"use client"

import { useState, useEffect, useMemo } from "react"
import { Button } from "@/components/ui/button"
import {
  PanelLeft,
  PanelRight,
  Trash2,
  Library,
  Folder,
  Files,
  FileDiff,
  MessageSquareDashed,
} from "lucide-react"
import { useChat } from "@/context/chat-context"
import { ThreadDetailsToggle } from "@/components/interface/thread-details-panel"
import { getThreadPanelKey, useRightPanelStore } from "@/lib/right-panel-store"
import { useLiveWorkspaceGit } from "@/lib/workspace-git-store"
import { cn } from "@/lib/utils"

interface ChatHeaderProps {
  toggleSidebar: () => void
  sidebarOpen: boolean
}

function formatCompactCount(value: number): string {
  if (value < 1000) return String(value)
  if (value < 999_500) {
    const k = value / 1000
    return `${k < 10 ? k.toFixed(1).replace(/\.0$/, "") : Math.round(k)}k`
  }
  const m = value / 1_000_000
  return `${m < 10 ? m.toFixed(1).replace(/\.0$/, "") : Math.round(m)}m`
}

export function ChatHeader({ toggleSidebar }: ChatHeaderProps) {
  const {
    activeSpace,
    projects,
    settings,
    currentThread,
    deleteCurrentThread,
    renameThreadById,
    createNewThread,
    selectedDocumentBanks,
  } = useChat()

  const threadKey = getThreadPanelKey(currentThread?.id, activeSpace)
  const panel = useRightPanelStore((s) => s.byThread[threadKey])
  const toggleSurface = useRightPanelStore((s) => s.toggleSurface)
  const openSurface = useRightPanelStore((s) => s.openSurface)
  const setOpen = useRightPanelStore((s) => s.setOpen)

  const [mounted, setMounted] = useState(false)
  const [renaming, setRenaming] = useState(false)
  const [titleDraft, setTitleDraft] = useState("")

  useEffect(() => {
    setMounted(true)
  }, [])

  useEffect(() => {
    setRenaming(false)
  }, [currentThread?.id])

  const isEphemeral = Boolean(currentThread?.ephemeral)

  const activeProject = useMemo(() => {
    if (activeSpace !== "code" || isEphemeral) return null
    if (currentThread?.projectId) {
      const byId = projects.find((p) => p.id === currentThread.projectId)
      if (byId) return byId
    }
    if (currentThread?.workspacePath) {
      const byPath = projects.find(
        (p) => p.rootPath.toLowerCase() === currentThread.workspacePath?.toLowerCase()
      )
      if (byPath) return byPath
    }
    return projects[0] || null
  }, [activeSpace, currentThread?.projectId, currentThread?.workspacePath, projects])

  const workspaceRoot =
    activeSpace === "code"
      ? currentThread?.workspacePath || activeProject?.rootPath || settings.defaultWorkspace || null
      : null

  const { git } = useLiveWorkspaceGit(workspaceRoot)

  const displayTitle =
    currentThread?.title || (activeSpace === "code" ? "New Thread" : "New Chat")

  const rightPanelOpen = Boolean(panel?.open && panel.surfaces.length > 0)
  const activeSurfaceObj = panel?.surfaces.find((s) => s.id === panel.activeSurfaceId)
  const isFilesActive = Boolean(
    rightPanelOpen &&
      (activeSurfaceObj?.kind === "files" ||
        (activeSurfaceObj?.kind === "file" && (activeSurfaceObj.source ?? "workspace") === "workspace"))
  )
  const isDiffActive = Boolean(rightPanelOpen && panel?.activeSurfaceId === "diff")
  const isBanksActive = Boolean(
    rightPanelOpen &&
      (panel?.activeSurfaceId === "document-banks" ||
        panel?.activeSurfaceId?.startsWith("bank:"))
  )

  const handleToggleRightPanel = () => {
    if (rightPanelOpen) {
      setOpen(threadKey, false)
    } else if (panel && panel.surfaces.length > 0) {
      setOpen(threadKey, true)
    } else if (activeSpace === "code") {
      openSurface(threadKey, { id: "diff", kind: "diff" })
    } else {
      openSurface(threadKey, { id: "document-banks", kind: "document-banks" })
    }
  }

  const commitRename = () => {
    setRenaming(false)
    if (!currentThread) return
    const trimmed = titleDraft.trim()
    if (trimmed && trimmed !== currentThread.title) {
      void renameThreadById(currentThread.id, trimmed)
    }
  }

  if (!mounted) {
    return <header className="h-12 border-b border-border/80 flex items-center px-3 shrink-0" />
  }

  return (
    <header className="h-12 flex items-center justify-between gap-3 px-3 border-b border-border/80 shrink-0 surface-glass z-20 select-none">
      {/* Left: Sidebar toggle + T3-style breadcrumb */}
      <div className="flex items-center gap-2 min-w-0 flex-1">
        <Button
          variant="ghost"
          size="icon"
          onClick={toggleSidebar}
          title="Toggle sidebar"
          className="h-7 w-7 rounded-md text-muted-foreground hover:text-foreground shrink-0"
        >
          <PanelLeft className="h-4 w-4" />
        </Button>

        <nav
          aria-label="Thread breadcrumb"
          className="flex items-center gap-1.5 min-w-0 text-sm"
        >
          {isEphemeral ? (
            <>
              <span className="inline-flex items-center gap-1.5 min-w-0 max-w-[160px] text-muted-foreground rounded px-1 py-0.5">
                <MessageSquareDashed className="h-3.5 w-3.5 shrink-0" />
                <span className="truncate font-medium text-xs">No project</span>
              </span>
              <span className="text-muted-foreground/50 text-xs">/</span>
              <h2
                title={displayTitle}
                className="font-medium text-sm text-foreground truncate max-w-[200px] sm:max-w-md cursor-default"
              >
                {displayTitle}
              </h2>
            </>
          ) : (
            <>
              {activeSpace === "code" && activeProject && (
                <>
                  <button
                    type="button"
                    onClick={() => void createNewThread({ space: "code", projectId: activeProject.id })}
                    title={`New thread in ${activeProject.name}`}
                    className="inline-flex items-center gap-1.5 min-w-0 max-w-[160px] text-muted-foreground hover:text-foreground transition-colors rounded px-1 py-0.5"
                  >
                    <Folder className="h-3.5 w-3.5 shrink-0" />
                    <span className="truncate font-medium text-xs">{activeProject.name}</span>
                  </button>
                  <span className="text-muted-foreground/50 text-xs">/</span>
                </>
              )}

              {renaming ? (
                <input
                  autoFocus
                  value={titleDraft}
                  onChange={(e) => setTitleDraft(e.target.value)}
                  onBlur={commitRename}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      e.preventDefault()
                      commitRename()
                    } else if (e.key === "Escape") {
                      setRenaming(false)
                    }
                  }}
                  className="min-w-0 flex-1 max-w-md rounded bg-background px-1.5 py-0.5 text-sm font-medium text-foreground outline-none ring-1 ring-ring"
                />
              ) : (
                <h2
                  onDoubleClick={() => {
                    if (!currentThread) return
                    setTitleDraft(currentThread.title)
                    setRenaming(true)
                  }}
                  title={currentThread ? "Double-click to rename" : displayTitle}
                  className="font-medium text-sm text-foreground truncate max-w-[200px] sm:max-w-md cursor-default"
                >
                  {displayTitle}
                </h2>
              )}
            </>
          )}
        </nav>
      </div>

      {/* Right: T3-style compact surface & panel controls (no workspace picker) */}
      <div className="flex items-center gap-1 shrink-0">
        {activeSpace === "code" && !isEphemeral && (
          <>
            <Button
              variant="ghost"
              size="sm"
              onClick={() => toggleSurface(threadKey, { id: "files", kind: "files" })}
              title="Files Explorer (Ctrl+Shift+E)"
              className={cn(
                "h-7 gap-1.5 px-2 text-xs rounded-md text-muted-foreground hover:text-foreground",
                isFilesActive && "bg-accent text-foreground"
              )}
            >
              <Files className="h-3.5 w-3.5" />
              <span className="hidden sm:inline">Files</span>
            </Button>

            <Button
              variant="ghost"
              size="sm"
              onClick={() => toggleSurface(threadKey, { id: "diff", kind: "diff" })}
              title="Working Tree Diff (Ctrl+Shift+D)"
              className={cn(
                "h-7 gap-1.5 px-2 text-xs rounded-md text-muted-foreground hover:text-foreground",
                isDiffActive && "bg-accent text-foreground"
              )}
            >
              <FileDiff className="h-3.5 w-3.5" />
              <span className="hidden sm:inline">Diff</span>
              {git?.isGitRepo && (git.added > 0 || git.removed > 0) && (
                <span className="hidden md:inline-flex items-center gap-1 text-2xs font-mono tabular-nums">
                  {git.added > 0 && (
                    <span className="text-diff-addition">+{formatCompactCount(git.added)}</span>
                  )}
                  {git.removed > 0 && (
                    <span className="text-diff-deletion">-{formatCompactCount(git.removed)}</span>
                  )}
                </span>
              )}
            </Button>
          </>
        )}

        <Button
          variant="ghost"
          size="sm"
          onClick={() =>
            toggleSurface(threadKey, { id: "document-banks", kind: "document-banks" })
          }
          title="Document Banks (Ctrl+Shift+B)"
          className={cn(
            "h-7 gap-1.5 px-2 text-xs rounded-md text-muted-foreground hover:text-foreground relative",
            isBanksActive && "bg-accent text-foreground"
          )}
        >
          <Library className="h-3.5 w-3.5" />
          <span className="hidden sm:inline">Banks</span>
          {selectedDocumentBanks.length > 0 && (
            <span className="inline-flex h-4 min-w-[16px] px-1 rounded-full bg-primary text-primary-foreground text-3xs font-mono items-center justify-center">
              {selectedDocumentBanks.length}
            </span>
          )}
        </Button>

        <div className="h-4 w-px bg-border/70 mx-0.5" />

        {/* T3 Code PanelLayoutControls: Thread Details toggle (SquareMenu) + Right Panel toggle (PanelRight) */}
        <ThreadDetailsToggle />

        <Button
          variant="ghost"
          size="icon"
          aria-pressed={rightPanelOpen}
          onClick={handleToggleRightPanel}
          title={rightPanelOpen ? "Hide right panel" : "Show right panel"}
          className={cn(
            "h-7 w-7 rounded-md transition-colors",
            rightPanelOpen
              ? "bg-accent text-foreground"
              : "text-muted-foreground hover:text-foreground"
          )}
        >
          <PanelRight className="h-4 w-4" />
        </Button>

        {currentThread && (
          <Button
            variant="ghost"
            size="icon"
            onClick={() => void deleteCurrentThread()}
            title="Delete conversation"
            className="h-7 w-7 rounded-md text-muted-foreground hover:text-destructive"
          >
            <Trash2 className="h-3.5 w-3.5" />
          </Button>
        )}
      </div>
    </header>
  )
}
