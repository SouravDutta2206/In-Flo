"use client"

import { memo, useMemo, useState, useCallback, useRef } from "react"
import {
  ChevronRight,
  ChevronDown,
  Folder,
  FolderOpen,
  Focus,
  ChevronsDownUp,
  ChevronsUpDown,
} from "lucide-react"
import { FileEntryIcon } from "@/components/files/file-entry-icon"
import { FileBrowserPanel } from "@/features/workspace/explorer/file-browser-panel"
import { useRightPanelStore } from "@/features/workspace/panel/right-panel-store"
import { cn } from "@/lib/utils"

export interface DiffTreeFile {
  path: string
  status: "modified" | "added" | "deleted" | "renamed" | "untracked"
}

interface TreeNode {
  name: string
  fullPath: string
  type: "dir" | "file"
  status?: DiffTreeFile["status"]
  children: TreeNode[]
}

function buildCompactFileTree(files: readonly DiffTreeFile[]): {
  roots: TreeNode[]
  allDirPaths: string[]
} {
  const rootMap = new Map<string, TreeNode>()

  const getOrCreateDir = (
    parentChildren: Map<string, TreeNode>,
    name: string,
    fullPath: string
  ): TreeNode => {
    const key = `dir:${name}`
    let existing = parentChildren.get(key)
    if (!existing) {
      existing = {
        name,
        fullPath,
        type: "dir",
        children: [],
      }
      parentChildren.set(key, existing)
    }
    return existing
  }

  // Helper map to avoid O(n) scans while building
  const dirChildrenMaps = new Map<TreeNode, Map<string, TreeNode>>()

  for (const file of files) {
    const segments = file.path.split("/").filter(Boolean)
    if (segments.length === 0) continue

    let currentMap = rootMap
    let accPath = ""

    for (let i = 0; i < segments.length; i++) {
      const seg = segments[i]
      accPath = accPath ? `${accPath}/${seg}` : seg
      const isFile = i === segments.length - 1

      if (isFile) {
        currentMap.set(`file:${seg}`, {
          name: seg,
          fullPath: file.path,
          type: "file",
          status: file.status,
          children: [],
        })
      } else {
        const dirNode = getOrCreateDir(currentMap, seg, accPath)
        let childMap = dirChildrenMaps.get(dirNode)
        if (!childMap) {
          childMap = new Map()
          dirChildrenMaps.set(dirNode, childMap)
        }
        currentMap = childMap
      }
    }
  }

  const allDirPaths: string[] = []

  // Convert maps to sorted arrays and flatten single-child directory chains (like Pierre's flattenEmptyDirectories)
  const finalize = (map: Map<string, TreeNode>): TreeNode[] => {
    const nodes: TreeNode[] = []
    for (const node of map.values()) {
      if (node.type === "dir") {
        const childMap = dirChildrenMaps.get(node)
        let children = childMap ? finalize(childMap) : []
        let displayName = node.name
        let displayPath = node.fullPath

        while (children.length === 1 && children[0].type === "dir") {
          displayName = `${displayName}/${children[0].name}`
          displayPath = children[0].fullPath
          children = children[0].children
        }

        const dir: TreeNode = {
          name: displayName,
          fullPath: displayPath,
          type: "dir",
          children,
        }
        allDirPaths.push(displayPath)
        nodes.push(dir)
      } else {
        nodes.push(node)
      }
    }

    nodes.sort((a, b) => {
      if (a.type !== b.type) return a.type === "dir" ? -1 : 1
      return a.name.localeCompare(b.name, undefined, { sensitivity: "base" })
    })
    return nodes
  }

  return { roots: finalize(rootMap), allDirPaths }
}

function statusTextColor(status?: DiffTreeFile["status"]): string {
  switch (status) {
    case "added":
    case "untracked":
      return "text-diff-addition"
    case "deleted":
      return "text-diff-deletion line-through opacity-80"
    case "renamed":
      return "text-info"
    default:
      return "text-foreground/90"
  }
}

function statusLetter(status: DiffTreeFile["status"]): { letter: string; cls: string } {
  switch (status) {
    case "added":
      return { letter: "A", cls: "text-diff-addition" }
    case "untracked":
      return { letter: "U", cls: "text-diff-addition" }
    case "deleted":
      return { letter: "D", cls: "text-diff-deletion" }
    case "renamed":
      return { letter: "R", cls: "text-info" }
    default:
      return { letter: "M", cls: "text-info" }
  }
}

function statusMarker(status?: DiffTreeFile["status"]) {
  if (!status) return null
  const { letter, cls } = statusLetter(status)
  return (
    <span title={status} className={cn("text-3xs font-mono font-semibold shrink-0", cls)}>
      {letter}
    </span>
  )
}

interface DiffFileTreeProps {
  workspaceRoot: string
  onOpenFile: (path: string) => void
  onRefresh: () => void
  files: readonly DiffTreeFile[]
  selectedPath: string | null
  onSelectFile: (filePath: string) => void
}

const STORAGE_WIDTH_KEY = "inflo:diff-file-tree-width"

export const DiffFileTree = memo(function DiffFileTree({
  workspaceRoot,
  onOpenFile,
  onRefresh,
  files,
  selectedPath,
  onSelectFile,
}: DiffFileTreeProps) {
  const focused = useRightPanelStore((state) => state.diffFocused)
  const toggleFocus = useRightPanelStore((state) => state.toggleDiffFocus)
  const statuses = useMemo(() => new Map(files.map((file) => [file.path, file.status])), [files])
  const { roots, allDirPaths } = useMemo(() => buildCompactFileTree(files), [files])
  const [collapsedDirs, setCollapsedDirs] = useState<Record<string, boolean>>({})
  const paneRef = useRef<HTMLDivElement>(null)
  const initialWidth = useMemo(() => {
    if (typeof window === "undefined") return 230
    const saved = Number.parseInt(window.localStorage.getItem(STORAGE_WIDTH_KEY) || "", 10)
    return Number.isFinite(saved) ? Math.min(Math.max(saved, 160), 420) : 230
  }, [])

  const allExpanded = useMemo(() => allDirPaths.every((p) => !collapsedDirs[p]), [allDirPaths, collapsedDirs])

  const toggleAllDirs = useCallback(() => {
    if (allExpanded) {
      const next: Record<string, boolean> = {}
      for (const p of allDirPaths) next[p] = true
      setCollapsedDirs(next)
    } else {
      setCollapsedDirs({})
    }
  }, [allDirPaths, allExpanded])

  const toggleDir = useCallback((dirPath: string) => {
    setCollapsedDirs((prev) => ({ ...prev, [dirPath]: !prev[dirPath] }))
  }, [])

  const handleResizeDown = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    e.preventDefault()
    const el = paneRef.current
    if (!el) return
    const startX = e.clientX
    const startW = el.getBoundingClientRect().width
    let latestW = startW
    let rafId: number | null = null

    document.body.style.cursor = "col-resize"
    document.body.style.userSelect = "none"

    const onMove = (ev: PointerEvent) => {
      latestW = Math.min(Math.max(Math.round(startW + (startX - ev.clientX)), 160), 420)
      if (rafId === null) {
        rafId = requestAnimationFrame(() => {
          rafId = null
          if (paneRef.current) paneRef.current.style.width = `${latestW}px`
        })
      }
    }

    const onUp = () => {
      if (rafId !== null) cancelAnimationFrame(rafId)
      document.body.style.cursor = ""
      document.body.style.userSelect = ""
      try {
        window.localStorage.setItem(STORAGE_WIDTH_KEY, String(latestW))
      } catch {
        // ignore
      }
      window.removeEventListener("pointermove", onMove)
      window.removeEventListener("pointerup", onUp)
    }

    window.addEventListener("pointermove", onMove, { passive: true })
    window.addEventListener("pointerup", onUp)
  }, [])

  const renderNodes = (nodes: TreeNode[], depth: number): React.ReactNode => {
    return nodes.map((node) => {
      const padLeft = 8 + depth * 12
      if (node.type === "dir") {
        const isCollapsed = Boolean(collapsedDirs[node.fullPath])
        return (
          <div key={`dir:${node.fullPath}`}>
            <button
              type="button"
              onClick={() => toggleDir(node.fullPath)}
              style={{ paddingLeft: `${padLeft}px` }}
              title={node.fullPath}
              className="w-full flex items-center gap-1.5 pr-2 h-6 text-xs text-muted-foreground hover:text-foreground hover:bg-accent/50 transition-colors text-left"
            >
              {isCollapsed ? (
                <ChevronRight className="h-3 w-3 shrink-0 opacity-70" />
              ) : (
                <ChevronDown className="h-3 w-3 shrink-0 opacity-70" />
              )}
              {isCollapsed ? (
                <Folder className="h-3.5 w-3.5 shrink-0 opacity-75" />
              ) : (
                <FolderOpen className="h-3.5 w-3.5 shrink-0 opacity-75" />
              )}
              <span className="truncate">{node.name}</span>
            </button>
            {!isCollapsed && renderNodes(node.children, depth + 1)}
          </div>
        )
      }

      const isSelected = selectedPath === node.fullPath
      return (
        <button
          key={`file:${node.fullPath}`}
          type="button"
          onClick={() => onSelectFile(node.fullPath)}
          style={{ paddingLeft: `${padLeft + 14}px` }}
          title={node.fullPath}
          className={cn(
            "w-full flex items-center justify-between gap-1.5 pr-2 h-6 text-xs transition-colors text-left",
            isSelected
              ? "bg-accent text-foreground font-medium"
              : "hover:bg-accent/50 text-muted-foreground hover:text-foreground"
          )}
        >
          <span className="flex items-center gap-1.5 min-w-0 flex-1">
            <FileEntryIcon pathValue={node.fullPath} kind="file" className="h-3.5 w-3.5 shrink-0" />
            <span className={cn("truncate", statusTextColor(node.status))}>{node.name}</span>
          </span>
          {statusMarker(node.status)}
        </button>
      )
    })
  }

  const handleBrowserOpenFile = useCallback(
    (path: string) => (statuses.has(path) ? onSelectFile(path) : onOpenFile(path)),
    [statuses, onSelectFile, onOpenFile]
  )
  const renderBrowserMarker = useCallback(
    (path: string, type: "file" | "dir") => (type === "file" ? statusMarker(statuses.get(path)) : null),
    [statuses]
  )

  return (
    <div
      ref={paneRef}
      style={{ width: `${initialWidth}px` }}
      className="relative flex flex-col h-full shrink-0 border-l border-border/70 bg-background select-none [contain:layout_style]"
    >
      {/* Left resize handle for the file tree */}
      <div
        role="separator"
        aria-orientation="vertical"
        aria-label="Resize Changes files"
        onPointerDown={handleResizeDown}
        className="absolute inset-y-0 -left-1 w-2 cursor-col-resize z-20 hover:bg-primary/30"
      />

      {/* Subheader matching T3 Code DiffFileTree */}
      <div className="flex h-9 min-h-9 shrink-0 items-center gap-1 border-b border-border/60 bg-background px-2.5 text-xs text-muted-foreground">
        <span className="font-medium text-foreground">{focused ? "Files" : "All files"}</span>
        <span className="ml-auto tabular-nums font-mono text-2xs">{focused && files.length}</span>
        <button
          type="button"
          aria-label="Focus on changed files"
          aria-pressed={focused}
          title={focused ? "Show all workspace files" : "Focus on changed files"}
          onClick={toggleFocus}
          className={cn(
            "inline-flex h-6 w-6 items-center justify-center rounded transition-colors hover:bg-accent hover:text-foreground",
            focused && "bg-accent text-foreground"
          )}
        >
          <Focus className="h-3.5 w-3.5" />
        </button>
        {focused && allDirPaths.length > 0 && (
          <button
            type="button"
            onClick={toggleAllDirs}
            title={allExpanded ? "Collapse all folders" : "Expand all folders"}
            className="h-6 w-6 inline-flex items-center justify-center rounded hover:bg-accent hover:text-foreground transition-colors"
          >
            {allExpanded ? (
              <ChevronsDownUp className="h-3.5 w-3.5" />
            ) : (
              <ChevronsUpDown className="h-3.5 w-3.5" />
            )}
          </button>
        )}
      </div>

      {focused ? (
        <div className="flex-1 min-h-0 overflow-y-auto py-1">
          {roots.length ? (
            renderNodes(roots, 0)
          ) : (
            <p className="px-2 py-4 text-center text-xs text-muted-foreground">No changed files</p>
          )}
        </div>
      ) : (
        <FileBrowserPanel
          key={workspaceRoot}
          workspaceRoot={workspaceRoot}
          projectName="workspace"
          selectedPath={selectedPath}
          onRefreshSelectedFile={onRefresh}
          onOpenFile={handleBrowserOpenFile}
          renderMarker={renderBrowserMarker}
        />
      )}
    </div>
  )
})
