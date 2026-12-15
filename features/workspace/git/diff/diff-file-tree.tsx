"use client"

import { memo, useMemo, useState, useCallback, useRef, useEffect } from "react"
import { Focus } from "lucide-react"
import { FileBrowserPanel } from "@/features/workspace/explorer/file-browser-panel"
import { ExplorerTreeView, FileExplorerPane } from "@/features/workspace/explorer/explorer-tree"
import {
  expandDirectoryChainPaths,
  useVisibleRows,
  type TreeEntry,
} from "@/features/workspace/explorer/explorer-model"
import { useRightPanelStore } from "@/features/workspace/panel/right-panel-store"
import { scoreWorkspaceEntryMatch } from "@/shared/workspace/workspace-file-search"
import { cn } from "@/lib/utils"

export interface DiffTreeFile {
  path: string
  status: "modified" | "added" | "deleted" | "renamed" | "untracked"
}

const STORAGE_WIDTH_KEY = "inflo:diff-file-tree-width"

function fileExtensionOf(name: string): string | undefined {
  const dot = name.lastIndexOf(".")
  return dot > 0 && dot < name.length - 1 ? name.slice(dot + 1).toLowerCase() : undefined
}

function buildDiffChildrenByDir(files: readonly DiffTreeFile[]): {
  childrenByDir: Record<string, TreeEntry[]>
  allDirPaths: string[]
  allEntries: TreeEntry[]
} {
  const dirMaps = new Map<string, Map<string, TreeEntry>>()
  const ensureDirMap = (dirPath: string) => {
    let map = dirMaps.get(dirPath)
    if (!map) {
      map = new Map()
      dirMaps.set(dirPath, map)
    }
    return map
  }
  ensureDirMap("")

  const allEntries: TreeEntry[] = []
  const seenDirs = new Set<string>()

  for (const file of files) {
    const normalized = file.path.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "")
    const segments = normalized.split("/").filter(Boolean)
    if (segments.length === 0) continue

    let parentPath = ""
    for (let i = 0; i < segments.length; i++) {
      const seg = segments[i]
      const relPath = parentPath ? `${parentPath}/${seg}` : seg
      const parentMap = ensureDirMap(parentPath)

      if (i === segments.length - 1) {
        const entry: TreeEntry = {
          name: seg,
          relativePath: file.path,
          type: "file",
          ext: fileExtensionOf(seg),
        }
        parentMap.set(`file:${seg}`, entry)
        allEntries.push(entry)
      } else {
        if (!parentMap.has(`dir:${seg}`)) {
          const dirEntry: TreeEntry = { name: seg, relativePath: relPath, type: "dir" }
          parentMap.set(`dir:${seg}`, dirEntry)
          if (!seenDirs.has(relPath)) {
            seenDirs.add(relPath)
            allEntries.push(dirEntry)
          }
        }
        ensureDirMap(relPath)
      }
      parentPath = relPath
    }
  }

  const childrenByDir: Record<string, TreeEntry[]> = {}
  const allDirPaths: string[] = []
  for (const [dirPath, entryMap] of dirMaps.entries()) {
    childrenByDir[dirPath] = Array.from(entryMap.values()).sort((a, b) =>
      a.type !== b.type
        ? a.type === "dir"
          ? -1
          : 1
        : a.name.localeCompare(b.name, undefined, { sensitivity: "base" })
    )
    if (dirPath) allDirPaths.push(dirPath)
  }

  return { childrenByDir, allDirPaths, allEntries }
}

const STATUS_META: Record<DiffTreeFile["status"], { letter: string; cls: string; textCls?: string }> = {
  added: { letter: "A", cls: "text-diff-addition", textCls: "text-diff-addition" },
  untracked: { letter: "U", cls: "text-diff-addition", textCls: "text-diff-addition" },
  deleted: {
    letter: "D",
    cls: "text-diff-deletion",
    textCls: "text-diff-deletion line-through opacity-80",
  },
  renamed: { letter: "R", cls: "text-info", textCls: "text-info" },
  modified: { letter: "M", cls: "text-info" },
}

function statusMarker(status?: DiffTreeFile["status"]) {
  if (!status) return null
  const { letter, cls } = STATUS_META[status]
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

  const { childrenByDir, allDirPaths, allEntries } = useMemo(() => buildDiffChildrenByDir(files), [files])
  const [collapsedDirs, setCollapsedDirs] = useState<Record<string, boolean>>({})
  const [query, setQuery] = useState("")
  const [focusedPath, setFocusedPath] = useState<string | null>(selectedPath)
  const rowRefs = useRef<Map<string, HTMLButtonElement>>(new Map())

  const expandedDirs = useMemo(() => {
    const map: Record<string, boolean> = {}
    for (const dirPath of allDirPaths) {
      if (!collapsedDirs[dirPath]) map[dirPath] = true
    }
    return map
  }, [allDirPaths, collapsedDirs])

  const { expandableDirPaths, rows } = useVisibleRows({ childrenByDir, expandedDirs })

  const allExpanded = useMemo(
    () => expandableDirPaths.length > 0 && expandableDirPaths.every((p) => Boolean(expandedDirs[p])),
    [expandableDirPaths, expandedDirs]
  )

  const toggleDirectory = useCallback((chainPaths: string[]) => {
    const leafPath = chainPaths[chainPaths.length - 1]
    setCollapsedDirs((prev) => {
      const next = { ...prev }
      const willCollapse = !prev[leafPath]
      for (const p of chainPaths) {
        if (willCollapse) next[p] = true
        else delete next[p]
      }
      return next
    })
  }, [])

  const handleToggleAll = useCallback(() => {
    if (allExpanded) {
      const next: Record<string, boolean> = {}
      for (const dirPath of allDirPaths) next[dirPath] = true
      setCollapsedDirs(next)
    } else {
      setCollapsedDirs({})
    }
  }, [allDirPaths, allExpanded])

  useEffect(() => {
    if (!focused || !selectedPath) return
    const normalized = selectedPath.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "")
    if (!normalized) return
    setFocusedPath(selectedPath)

    const segments = normalized.split("/")
    if (segments.length > 1) {
      setCollapsedDirs((prev) => {
        let changed = false
        const next = { ...prev }
        for (let i = 0; i < segments.length - 1; i++) {
          const ancestor = segments.slice(0, i + 1).join("/")
          if (next[ancestor]) {
            delete next[ancestor]
            changed = true
          }
        }
        return changed ? next : prev
      })
    }

    requestAnimationFrame(() => {
      rowRefs.current.get(selectedPath)?.scrollIntoView({ block: "nearest" })
    })
  }, [focused, selectedPath])

  const trimmedQuery = query.trim()

  const searchResults = useMemo(() => {
    if (!trimmedQuery) return []
    const scored: Array<{ entry: TreeEntry; score: number }> = []
    for (const entry of allEntries) {
      const score = scoreWorkspaceEntryMatch(
        {
          lowerName: entry.name.toLowerCase(),
          lowerPath: entry.relativePath.toLowerCase(),
          type: entry.type,
          ext: entry.ext,
        },
        trimmedQuery
      )
      if (score !== null) scored.push({ entry, score })
    }
    scored.sort((a, b) => a.score - b.score || a.entry.relativePath.localeCompare(b.entry.relativePath))
    return scored.map((s) => s.entry)
  }, [allEntries, trimmedQuery])

  const handleSelectSearchDir = useCallback(
    (relativePath: string) => {
      const chainPaths = expandDirectoryChainPaths(relativePath, childrenByDir)
      const leafPath = chainPaths[chainPaths.length - 1] ?? relativePath
      setQuery("")
      setFocusedPath(leafPath)
      setCollapsedDirs((prev) => {
        const next = { ...prev }
        for (const p of chainPaths) delete next[p]
        return next
      })
      requestAnimationFrame(() => {
        rowRefs.current.get(leafPath)?.scrollIntoView({ block: "nearest" })
      })
    },
    [childrenByDir]
  )

  const handleBrowserOpenFile = useCallback(
    (path: string) => (statuses.has(path) ? onSelectFile(path) : onOpenFile(path)),
    [statuses, onSelectFile, onOpenFile]
  )
  const renderBrowserMarker = useCallback(
    (path: string, type: "file" | "dir") => (type === "file" ? statusMarker(statuses.get(path)) : null),
    [statuses]
  )
  const renderBrowserLabelClassName = useCallback(
    (path: string, type: "file" | "dir") => {
      if (type !== "file") return undefined
      const st = statuses.get(path)
      return st ? STATUS_META[st].textCls : undefined
    },
    [statuses]
  )

  const focusToggleButton = (
    <button
      type="button"
      aria-label="Focus on changed files"
      aria-pressed={focused}
      title={
        focused
          ? `Showing ${files.length} changed file${files.length === 1 ? "" : "s"} — click to show all workspace files`
          : "Focus on changed files"
      }
      onClick={toggleFocus}
      className={cn(
        "h-7 inline-flex items-center justify-center gap-1 rounded-md px-1.5 text-muted-foreground hover:text-foreground hover:bg-accent transition-colors shrink-0",
        focused && "bg-accent text-foreground"
      )}
    >
      <Focus className="h-3.5 w-3.5" />
      {focused && <span className="tabular-nums font-mono text-2xs">{files.length}</span>}
    </button>
  )

  return (
    <FileExplorerPane
      resizable
      storageKey={STORAGE_WIDTH_KEY}
      ariaLabel={focused ? "Changed files" : "File explorer"}
      resizeLabel="Resize Changes files"
      className="select-none [contain:layout_style]"
    >
      {focused ? (
        <ExplorerTreeView
          workspaceRoot={workspaceRoot}
          treeLabel="Changed files"
          searchLabel="Search changed files"
          refreshLabel="Refresh changed files"
          emptyLabel="No changed files"
          query={query}
          activeQuery={trimmedQuery}
          onQueryChange={setQuery}
          rows={rows}
          expandedDirs={expandedDirs}
          searchResults={searchResults}
          selectedPath={selectedPath}
          focusedPath={focusedPath}
          setFocusedPath={setFocusedPath}
          rowRefs={rowRefs}
          showToggleAll={expandableDirPaths.length > 0 && !trimmedQuery}
          allExpanded={allExpanded}
          onToggleAll={handleToggleAll}
          onRefresh={onRefresh}
          onToggleDirectory={toggleDirectory}
          onSelectFile={onSelectFile}
          onSelectSearchDir={handleSelectSearchDir}
          onOpenFileInTab={onOpenFile}
          renderMarker={renderBrowserMarker}
          renderLabelClassName={renderBrowserLabelClassName}
          toolbarActions={focusToggleButton}
        />
      ) : (
        <FileBrowserPanel
          key={workspaceRoot}
          workspaceRoot={workspaceRoot}
          projectName="workspace"
          selectedPath={selectedPath}
          onRefreshSelectedFile={onRefresh}
          onOpenFile={handleBrowserOpenFile}
          onOpenFileInTab={onOpenFile}
          renderMarker={renderBrowserMarker}
          renderLabelClassName={renderBrowserLabelClassName}
          toolbarActions={focusToggleButton}
        />
      )}
    </FileExplorerPane>
  )
})
