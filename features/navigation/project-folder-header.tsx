import React, { memo } from "react"
import { ChevronDown, Folder, FolderOpen, Plus } from "lucide-react"
import { cn } from "@/lib/utils"
import type { Project } from "@/shared/contracts/projects"
import type { Thread } from "@/shared/contracts/threads"
export interface ProjectFolderGroup {
  project: Project
  threads: Thread[]
  latestMessageMs: number
}

export interface ProjectFolderHeaderProps {
  project: Project
  collapsed: boolean
  threadCount: number
  onToggle: () => void
  onNewThread: () => void
  onContextMenu: (e: React.MouseEvent) => void
}

export const ProjectFolderHeader = memo(function ProjectFolderHeader({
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
        className="flex h-8 w-full cursor-pointer items-center gap-2 rounded-[5px] px-[9px] text-left outline-none transition-colors hover:bg-[#1c1c1c] focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
      >
        {collapsed ? (
          <Folder className="h-3.5 w-3.5 shrink-0 text-sidebar-muted-foreground" />
        ) : (
          <FolderOpen className="h-3.5 w-3.5 shrink-0 text-sidebar-muted-foreground" />
        )}
        <span className="min-w-0 flex-1 truncate text-[13px] font-medium tracking-[-0.013em] text-sidebar-foreground/90">
          {project.name}
        </span>

        {/* Trailing count (shown when collapsed, hidden on hover when + appears) */}
        <span className="flex min-w-4 shrink-0 justify-end">
          {collapsed && threadCount > 0 ? (
            <span className="text-[11px] tabular-nums text-sidebar-muted-foreground group-hover/project-folder:invisible">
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
          className="inline-flex h-5 w-5 items-center justify-center rounded-[5px] text-sidebar-muted-foreground transition-colors hover:bg-accent hover:text-sidebar-foreground"
        >
          <Plus className="h-3.5 w-3.5" />
        </button>
      </span>
    </div>
  )
})
