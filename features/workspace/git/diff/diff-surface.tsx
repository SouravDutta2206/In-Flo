"use client"

import { memo, useState, useEffect, useCallback, useMemo, useRef } from "react"
import {
  RefreshCw,
  Columns2,
  Rows3,
  Loader2,
  FileDiff,
  ChevronsDownUp,
  ChevronsUpDown,
  WrapText,
  Pilcrow,
  FolderTree,
} from "lucide-react"
import { useRightPanelStore } from "@/features/workspace/panel/right-panel-store"
import { DiffFileTree } from "@/features/workspace/git/diff/diff-file-tree"
import { cn } from "@/lib/utils"
import { type DiffSummaryResponse } from "@/features/workspace/git/diff/diff-summary"
import { type CachedFileDiff } from "@/features/workspace/git/diff/diff-parser"
import { DiffFileRow } from "@/features/workspace/git/diff/diff-file-row"
import { DiffStatLabel } from "@/features/workspace/git/diff/diff-labels"

const DIFF_FILE_TREE_STORAGE_KEY = "inflo:diff-file-tree-open"

interface DiffSurfaceProps {
  workspaceRoot: string | null
  onOpenFile: (relativePath: string) => void
}

export const DiffSurface = memo(function DiffSurface({ workspaceRoot, onOpenFile }: DiffSurfaceProps) {
  const refreshTick = useRightPanelStore((s) => s.refreshTick)
  const [data, setData] = useState<DiffSummaryResponse | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [layout, setLayout] = useState<"unified" | "split">("unified")
  const [wordWrap, setWordWrap] = useState(false)
  const [ignoreWhitespace, setIgnoreWhitespace] = useState(true)
  const [fileTreeOpen, setFileTreeOpen] = useState(false)
  const [selectedPath, setSelectedPath] = useState<string | null>(null)
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({})
  const [cacheVersion, setCacheVersion] = useState(0)

  const patchCacheRef = useRef<Map<string, CachedFileDiff>>(new Map())
  const rowElsRef = useRef<Map<string, HTMLDivElement>>(new Map())

  useEffect(() => {
    try {
      setFileTreeOpen(window.localStorage.getItem(DIFF_FILE_TREE_STORAGE_KEY) === "1")
    } catch {
      // ignore
    }
  }, [])

  const toggleFileTree = useCallback(() => {
    setFileTreeOpen((prev) => {
      const next = !prev
      try {
        window.localStorage.setItem(DIFF_FILE_TREE_STORAGE_KEY, next ? "1" : "0")
      } catch {
        // ignore
      }
      return next
    })
  }, [])

  const registerRowEl = useCallback((filePath: string, el: HTMLDivElement | null) => {
    if (el) rowElsRef.current.set(filePath, el)
    else rowElsRef.current.delete(filePath)
  }, [])

  const loadSummary = useCallback(async () => {
    if (!workspaceRoot) return
    setLoading(true)
    setError(null)
    try {
      const res = await fetch(
        `/api/workspace/diff?root=${encodeURIComponent(workspaceRoot)}&ignoreWhitespace=${ignoreWhitespace ? "1" : "0"}`
      )
      const json = await res.json()
      if (!res.ok) {
        setError(json.error || "Failed to load diff")
        setData(null)
      } else {
        const next = json as DiffSummaryResponse
        patchCacheRef.current.clear()
        setCacheVersion((v) => v + 1)
        setData(next)

        // Start collapsed when there are many files (matching T3 Code screenshot & keeping load instant)
        const initialCollapsed: Record<string, boolean> = {}
        const startAllCollapsed = next.files.length > 8
        for (const f of next.files) {
          initialCollapsed[f.path] = startAllCollapsed || Boolean(f.binary) || f.status === "deleted"
        }
        setCollapsed(initialCollapsed)
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to load diff")
    } finally {
      setLoading(false)
    }
  }, [workspaceRoot, ignoreWhitespace])

  useEffect(() => {
    void loadSummary()
  }, [loadSummary, refreshTick])

  const files = useMemo(() => data?.files ?? [], [data?.files])

  const allCollapsed = useMemo(() => {
    if (files.length === 0) return true
    return files.every((f) => collapsed[f.path] !== false)
  }, [files, collapsed])

  const handleToggleCollapse = useCallback((filePath: string) => {
    setCollapsed((prev) => ({ ...prev, [filePath]: !prev[filePath] }))
    setSelectedPath(filePath)
  }, [])

  const handleToggleAll = useCallback(() => {
    const nextCollapsedState = !allCollapsed
    setCollapsed((prev) => {
      const next = { ...prev }
      for (const f of files) {
        next[f.path] = nextCollapsedState
      }
      return next
    })
  }, [allCollapsed, files])

  const handleRevealFileFromTree = useCallback((filePath: string) => {
    setSelectedPath(filePath)
    setCollapsed((prev) => ({ ...prev, [filePath]: false }))
    requestAnimationFrame(() => {
      const el = rowElsRef.current.get(filePath)
      el?.scrollIntoView({ behavior: "smooth", block: "start" })
    })
  }, [])

  if (!workspaceRoot) {
    return (
      <div className="flex items-center justify-center h-full px-6 text-xs text-muted-foreground">
        Select a project folder in Code space to inspect diffs.
      </div>
    )
  }

  return (
    <div className="flex flex-col h-full bg-background">
      {/* T3 Code single-row Diff toolbar */}
      <div className="flex items-center justify-between gap-2 h-10 px-3 border-b border-border/70 bg-background shrink-0 select-none">
        {/* Left: Changes + branch */}
        <div className="flex items-center gap-2 min-w-0">
          <span className="text-xs font-semibold text-foreground shrink-0">Changes</span>
          {data?.branch && (
            <span className="text-xs text-muted-foreground truncate font-mono">{data.branch}</span>
          )}
        </div>

        {/* Right: Compact stats + icon-only controls (exact T3 Code order) */}
        <div className="flex items-center gap-0.5 shrink-0">
          {data && files.length > 0 && (
            <DiffStatLabel
              additions={data.totalAdded}
              deletions={data.totalRemoved}
              layout="inline"
              className="mr-1.5 text-2xs"
            />
          )}

          <button
            type="button"
            onClick={() => useRightPanelStore.getState().bumpRefreshTick()}
            title={loading ? "Refreshing diff…" : "Refresh diff"}
            aria-label="Refresh diff"
            className="h-7 w-7 inline-flex items-center justify-center rounded-md text-muted-foreground hover:text-foreground hover:bg-accent transition-colors"
          >
            <RefreshCw className={cn("h-3.5 w-3.5", loading && "animate-spin")} />
          </button>

          {files.length > 0 && (
            <button
              type="button"
              onClick={handleToggleAll}
              title={allCollapsed ? "Expand all files" : "Collapse all files"}
              aria-label={allCollapsed ? "Expand all files" : "Collapse all files"}
              className="h-7 w-7 inline-flex items-center justify-center rounded-md text-muted-foreground hover:text-foreground hover:bg-accent transition-colors"
            >
              {allCollapsed ? (
                <ChevronsUpDown className="h-3.5 w-3.5" />
              ) : (
                <ChevronsDownUp className="h-3.5 w-3.5" />
              )}
            </button>
          )}

          {/* Icon-only segmented Unified / Split toggle */}
          <div
            role="group"
            aria-label="Diff layout"
            className="inline-flex items-center rounded-md border border-border/80 bg-muted/40 p-0.5 mx-0.5"
          >
            <button
              type="button"
              onClick={() => setLayout("unified")}
              title="Stacked diff view"
              aria-label="Stacked diff view"
              aria-pressed={layout === "unified"}
              className={cn(
                "h-6 w-6 inline-flex items-center justify-center rounded-[5px] transition-colors",
                layout === "unified"
                  ? "bg-accent text-foreground shadow-xs"
                  : "text-muted-foreground hover:text-foreground"
              )}
            >
              <Rows3 className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              onClick={() => setLayout("split")}
              title="Split diff view"
              aria-label="Split diff view"
              aria-pressed={layout === "split"}
              className={cn(
                "h-6 w-6 inline-flex items-center justify-center rounded-[5px] transition-colors",
                layout === "split"
                  ? "bg-accent text-foreground shadow-xs"
                  : "text-muted-foreground hover:text-foreground"
              )}
            >
              <Columns2 className="h-3.5 w-3.5" />
            </button>
          </div>

          <button
            type="button"
            onClick={() => setWordWrap((v) => !v)}
            title={wordWrap ? "Disable line wrapping" : "Enable line wrapping"}
            aria-label={wordWrap ? "Disable line wrapping" : "Enable line wrapping"}
            aria-pressed={wordWrap}
            className={cn(
              "h-7 w-7 inline-flex items-center justify-center rounded-md transition-colors",
              wordWrap
                ? "bg-accent text-foreground"
                : "text-muted-foreground hover:text-foreground hover:bg-accent"
            )}
          >
            <WrapText className="h-3.5 w-3.5" />
          </button>

          <button
            type="button"
            onClick={() => setIgnoreWhitespace((v) => !v)}
            title={ignoreWhitespace ? "Show whitespace changes" : "Hide whitespace changes"}
            aria-label={ignoreWhitespace ? "Show whitespace changes" : "Hide whitespace changes"}
            aria-pressed={ignoreWhitespace}
            className={cn(
              "h-7 w-7 inline-flex items-center justify-center rounded-md transition-colors",
              ignoreWhitespace
                ? "bg-accent text-foreground"
                : "text-muted-foreground hover:text-foreground hover:bg-accent"
            )}
          >
            <Pilcrow className="h-3.5 w-3.5" />
          </button>

          <button
            type="button"
            onClick={toggleFileTree}
            title={fileTreeOpen ? "Hide file tree" : "Show file tree"}
            aria-label={fileTreeOpen ? "Hide file tree" : "Show file tree"}
            aria-pressed={fileTreeOpen}
            className={cn(
              "h-7 w-7 inline-flex items-center justify-center rounded-md transition-colors",
              fileTreeOpen
                ? "bg-accent text-foreground"
                : "text-muted-foreground hover:text-foreground hover:bg-accent"
            )}
          >
            <FolderTree className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>

      {/* Main split: Diff file list + optional right-side File Tree */}
      <div className="flex flex-1 min-h-0 overflow-hidden">
        <div className="flex-1 min-w-0 overflow-y-auto py-1">
          {loading && !data ? (
            <div className="flex items-center justify-center py-12">
              <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" />
            </div>
          ) : error ? (
            <div className="text-xs text-destructive text-center py-10">{error}</div>
          ) : data && !data.isGitRepo ? (
            <div className="flex flex-col items-center justify-center py-14 gap-2 text-center text-xs text-muted-foreground">
              <FileDiff className="h-6 w-6 opacity-50" />
              <p>This folder is not a Git repository.</p>
            </div>
          ) : files.length === 0 ? (
            <div className="flex flex-col items-center justify-center py-14 gap-2 text-center text-xs text-muted-foreground">
              <FileDiff className="h-6 w-6 opacity-50" />
              <p>Working tree is clean — no uncommitted changes.</p>
            </div>
          ) : (
            files.map((file) => (
              <DiffFileRow
                key={file.path}
                file={file}
                workspaceRoot={workspaceRoot}
                cacheVersion={cacheVersion}
                isCollapsed={collapsed[file.path] !== false}
                isSelected={selectedPath === file.path}
                layout={layout}
                wordWrap={wordWrap}
                ignoreWhitespace={ignoreWhitespace}
                patchCache={patchCacheRef.current}
                registerRowEl={registerRowEl}
                onToggleCollapse={handleToggleCollapse}
                onOpenFile={onOpenFile}
              />
            ))
          )}
        </div>

        {fileTreeOpen && (
          <DiffFileTree
            workspaceRoot={workspaceRoot}
            onOpenFile={onOpenFile}
            onRefresh={loadSummary}
            files={files}
            selectedPath={selectedPath}
            onSelectFile={handleRevealFileFromTree}
          />
        )}
      </div>
    </div>
  )
})
