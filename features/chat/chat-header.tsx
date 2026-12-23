"use client"

import { useState, useEffect } from "react"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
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
import { useChat } from "@/features/chat/use-chat"
import { useActiveWorkspace } from "@/features/workspace/use-active-workspace"
import { ThreadDetailsToggle } from "@/features/threads/details/thread-details-panel"
import { getThreadPanelKey, useRightPanelStore } from "@/features/workspace/panel/right-panel-store"
import { useLiveWorkspaceGit } from "@/features/workspace/git/workspace-git-store"
import { cn } from "@/lib/utils"

interface ChatHeaderProps {
  toggleSidebar: () => void
  sidebarOpen: boolean
}

const headerFrameClass = "h-[54px] shrink-0 border-border/80 px-3 border-b-0 sm:pl-2.5 sm:pr-4"
const headerTitleClass =
  "max-w-[200px] cursor-default truncate text-[13px] font-medium tracking-[-0.015em] text-foreground sm:max-w-md"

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
    currentThreadId,
    currentThreadTitle,
    deleteCurrentThread,
    renameThreadById,
    createNewThread,
    selectedDocumentBanks,
  } = useChat((state) => ({
    activeSpace: state.activeSpace,
    currentThreadId: state.currentThread?.id,
    currentThreadTitle: state.currentThread?.title ?? "",
    deleteCurrentThread: state.deleteCurrentThread,
    renameThreadById: state.renameThreadById,
    createNewThread: state.createNewThread,
    selectedDocumentBanks: state.selectedDocumentBanks,
  }))
  const { activeProject, workspaceRoot, isEphemeral } = useActiveWorkspace()

  const threadKey = getThreadPanelKey(currentThreadId, activeSpace)
  const panel = useRightPanelStore((s) => s.byThread[threadKey])
  const toggleSurface = useRightPanelStore((s) => s.toggleSurface)
  const openSurface = useRightPanelStore((s) => s.openSurface)
  const setOpen = useRightPanelStore((s) => s.setOpen)

  const [mounted, setMounted] = useState(false)
  const [renaming, setRenaming] = useState(false)
  const [titleDraft, setTitleDraft] = useState("")
  const [deleteDialogOpen, setDeleteDialogOpen] = useState(false)

  useEffect(() => {
    setMounted(true)
  }, [])

  useEffect(() => {
    setRenaming(false)
    setDeleteDialogOpen(false)
  }, [currentThreadId])

  const { git } = useLiveWorkspaceGit(workspaceRoot)

  const displayTitle = currentThreadTitle || (activeSpace === "code" ? "New Thread" : "New Chat")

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
    (panel?.activeSurfaceId === "document-banks" || panel?.activeSurfaceId?.startsWith("bank:"))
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
    if (!currentThreadId) return
    const trimmed = titleDraft.trim()
    if (trimmed && trimmed !== currentThreadTitle) {
      void renameThreadById(currentThreadId, trimmed)
    }
  }

  if (!mounted) {
    return <header data-chat-header="" className={headerFrameClass} />
  }

  return (
    <header
      data-chat-header=""
      className={cn(
        headerFrameClass,
        "surface-glass z-20 flex select-none items-center justify-between gap-3"
      )}
    >
      {/* Left: Sidebar toggle + T3-style breadcrumb */}
      <div className="flex items-center gap-2 min-w-0 flex-1">
        <Button
          variant="ghost"
          size="icon"
          onClick={toggleSidebar}
          title="Toggle sidebar"
          className="h-[29px] w-[29px] shrink-0 rounded-[5px] text-xs text-muted-foreground hover:text-foreground"
        >
          <PanelLeft className="h-4 w-4" />
        </Button>

        <nav aria-label="Thread breadcrumb" className="flex min-w-0 items-center gap-[9px]">
          {isEphemeral ? (
            <>
              <span className="inline-flex items-center gap-1.5 min-w-0 max-w-[160px] text-muted-foreground rounded px-1 py-0.5">
                <MessageSquareDashed className="h-3.5 w-3.5 shrink-0" />
                <span className="truncate font-medium text-xs">No project</span>
              </span>
              <span className="text-muted-foreground/50 text-xs">/</span>
              <h2 title={displayTitle} className={headerTitleClass}>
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
                    className="inline-flex h-[29px] min-w-0 max-w-[160px] items-center gap-1.5 rounded-[5px] px-1 text-xs text-muted-foreground transition-colors hover:text-foreground"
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
                  className="min-w-0 flex-1 max-w-md rounded bg-background px-1.5 py-0.5 text-[13px] font-medium tracking-[-0.015em] text-foreground outline-none ring-1 ring-ring"
                />
              ) : (
                <h2
                  onDoubleClick={() => {
                    if (!currentThreadId) return
                    setTitleDraft(currentThreadTitle)
                    setRenaming(true)
                  }}
                  title={currentThreadId ? "Double-click to rename" : displayTitle}
                  className={headerTitleClass}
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
                "h-[29px] gap-1.5 rounded-[5px] px-2 text-xs text-muted-foreground hover:text-foreground",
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
                "h-[29px] gap-1.5 rounded-[5px] px-2 text-xs text-muted-foreground hover:text-foreground",
                isDiffActive && "bg-accent text-foreground"
              )}
            >
              <FileDiff className="h-3.5 w-3.5" />
              <span className="hidden sm:inline">Diff</span>
              {git?.isGitRepo && (git.added > 0 || git.removed > 0) && (
                <span className="inline-flex items-center gap-1 text-2xs font-mono tabular-nums max-md:hidden">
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
          onClick={() => toggleSurface(threadKey, { id: "document-banks", kind: "document-banks" })}
          title="Document Banks (Ctrl+Shift+B)"
          className={cn(
            "relative h-[29px] gap-1.5 rounded-[5px] px-2 text-xs text-muted-foreground hover:text-foreground",
            isBanksActive && "bg-accent text-foreground"
          )}
        >
          <Library className="h-3.5 w-3.5" />
          <span className="hidden sm:inline">Banks</span>
          {activeSpace !== "code" && selectedDocumentBanks.length > 0 && (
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
            "h-[29px] w-[29px] rounded-[5px] text-xs transition-colors",
            rightPanelOpen ? "bg-accent text-foreground" : "text-muted-foreground hover:text-foreground"
          )}
        >
          <PanelRight className="h-4 w-4" />
        </Button>

        {currentThreadId && (
          <Button
            variant="ghost"
            size="icon"
            onClick={() => setDeleteDialogOpen(true)}
            title="Delete conversation"
            className="h-[29px] w-[29px] rounded-[5px] text-xs text-muted-foreground hover:text-destructive"
          >
            <Trash2 className="h-3.5 w-3.5" />
          </Button>
        )}
      </div>

      <Dialog open={deleteDialogOpen} onOpenChange={setDeleteDialogOpen}>
        <DialogContent className="sm:max-w-sm">
          <DialogHeader>
            <DialogTitle>Delete conversation?</DialogTitle>
            <DialogDescription>
              This permanently removes &ldquo;{displayTitle}&rdquo; and its messages. This action cannot be
              undone.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" size="sm" onClick={() => setDeleteDialogOpen(false)}>
              Cancel
            </Button>
            <Button
              variant="destructive"
              size="sm"
              onClick={() => {
                setDeleteDialogOpen(false)
                void deleteCurrentThread()
              }}
            >
              Delete
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </header>
  )
}
