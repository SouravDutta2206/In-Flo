"use client"

import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent,
} from "react"
import {
  ChevronDown,
  ChevronRight,
  ChevronsDownUp,
  ChevronsUpDown,
  Copy,
  Download,
  Eye,
  FolderOpen,
  Loader2,
  MessageSquarePlus,
  RefreshCw,
  Search,
  X,
} from "lucide-react"
import { toast } from "sonner"
import { useRightPanelStore } from "@/lib/right-panel-store"
import { FileEntryIcon } from "@/components/right-panel/files/file-entry-icon"
import {
  computeFuzzyMatchIndices,
  formatFileSize,
  isPreviewableTogglePath,
  joinWorkspacePath,
} from "@/components/right-panel/files/file-path"
import {
  EditorBrandIcon,
  openPathInEditor,
  useOpenInEditors,
} from "@/components/interface/open-in-picker"
import { cn } from "@/lib/utils"

export interface TreeEntry {
  name: string
  relativePath: string
  type: "dir" | "file"
  size?: number
  ext?: string
  ignored?: boolean
}

interface FlattenedRow {
  /** Path key of the node (for flattened chains, the deepest directory path). */
  path: string
  /** All directory paths collapsed into this chain (top-down). */
  chainPaths: string[]
  /** Display name (e.g., "app/api/workspace" for single-child dir chains). */
  label: string
  type: "dir" | "file"
  depth: number
  ignored: boolean
  size?: number
  parentPath: string
}

interface ContextMenuState {
  x: number
  y: number
  path: string
  type: "dir" | "file"
}

const EXPANDED_STORAGE_KEY = "inflo:file-tree-expanded:v1"
const MAX_STORED_ROOTS = 20
const MAX_STORED_PATHS = 100

function readStoredExpanded(root: string): string[] {
  if (typeof window === "undefined") return []
  try {
    const raw = window.localStorage.getItem(EXPANDED_STORAGE_KEY)
    if (!raw) return []
    const parsed = JSON.parse(raw) as Array<{ root: string; paths: string[] }>
    const found = parsed.find((item) => item.root === root)
    return Array.isArray(found?.paths) ? found.paths.slice(0, MAX_STORED_PATHS) : []
  } catch {
    return []
  }
}

function writeStoredExpanded(root: string, paths: string[]) {
  if (typeof window === "undefined") return
  try {
    const raw = window.localStorage.getItem(EXPANDED_STORAGE_KEY)
    const parsed: Array<{ root: string; paths: string[] }> = raw ? JSON.parse(raw) : []
    const others = parsed.filter((item) => item.root !== root)
    const trimmed = paths
      .slice()
      .sort((a, b) => a.split("/").length - b.split("/").length)
      .slice(0, MAX_STORED_PATHS)
    const next = trimmed.length > 0 ? [{ root, paths: trimmed }, ...others] : others
    window.localStorage.setItem(
      EXPANDED_STORAGE_KEY,
      JSON.stringify(next.slice(0, MAX_STORED_ROOTS))
    )
  } catch {
    // ignore
  }
}

function HighlightedText({ value, query }: { value: string; query: string }) {
  const indices = useMemo(() => computeFuzzyMatchIndices(value, query), [value, query])
  if (indices.length === 0) return <>{value}</>
  const idxSet = new Set(indices)
  return (
    <>
      {Array.from(value).map((ch, i) =>
        idxSet.has(i) ? (
          <strong key={i} className="font-semibold text-foreground">
            {ch}
          </strong>
        ) : (
          <span key={i}>{ch}</span>
        )
      )}
    </>
  )
}

interface FileBrowserPanelProps {
  workspaceRoot: string
  projectName: string
  selectedPath: string | null
  selectedPathRevealId?: number
  onOpenFile: (relativePath: string) => void
  onOpenFilePreview?: (relativePath: string) => void
  onRefreshSelectedFile?: () => void
}

export const FileBrowserPanel = memo(function FileBrowserPanel({
  workspaceRoot,
  projectName,
  selectedPath,
  selectedPathRevealId = 0,
  onOpenFile,
  onOpenFilePreview,
  onRefreshSelectedFile,
}: FileBrowserPanelProps) {
  const refreshTick = useRightPanelStore((s) => s.refreshTick)

  // Map of dirPath ("" for root) -> immediate entries
  const [childrenByDir, setChildrenByDir] = useState<Record<string, TreeEntry[]>>({})
  const [expandedDirs, setExpandedDirs] = useState<Record<string, boolean>>({})
  const [loadingDirs, setLoadingDirs] = useState<Record<string, boolean>>({})
  const [rootReady, setRootReady] = useState(false)
  const [rootError, setRootError] = useState<string | null>(null)

  const [query, setQuery] = useState("")
  const [debouncedQuery, setDebouncedQuery] = useState("")
  const [searchResults, setSearchResults] = useState<TreeEntry[]>([])
  const [searchTruncated, setSearchTruncated] = useState(false)
  const [searchPending, setSearchPending] = useState(false)
  const [searchError, setSearchError] = useState<string | null>(null)

  const [focusedPath, setFocusedPath] = useState<string | null>(selectedPath)
  const [contextMenu, setContextMenu] = useState<ContextMenuState | null>(null)
  const { editors, primaryEditor } = useOpenInEditors()

  const searchInputRef = useRef<HTMLInputElement>(null)
  const rowRefs = useRef<Map<string, HTMLButtonElement>>(new Map())
  const inFlightDirsRef = useRef<Set<string>>(new Set())
  const childrenRef = useRef<Record<string, TreeEntry[]>>({})
  childrenRef.current = childrenByDir

  const expandedRef = useRef<Record<string, boolean>>({})
  expandedRef.current = expandedDirs

  const lastHandledRevealRef = useRef<{ path: string; id: number } | null>(null)

  // Debounce search query
  useEffect(() => {
    const trimmed = query.trim()
    if (!trimmed) {
      setDebouncedQuery("")
      setSearchResults([])
      setSearchTruncated(false)
      setSearchPending(false)
      setSearchError(null)
      return
    }
    setSearchPending(true)
    const timer = setTimeout(() => setDebouncedQuery(trimmed), 160)
    return () => clearTimeout(timer)
  }, [query])

  const loadDirectory = useCallback(
    async (dirPath: string, force = false): Promise<TreeEntry[] | null> => {
      if (!force && childrenRef.current[dirPath]) {
        return childrenRef.current[dirPath]
      }
      if (!force && inFlightDirsRef.current.has(dirPath)) {
        return null
      }
      inFlightDirsRef.current.add(dirPath)
      setLoadingDirs((prev) => ({ ...prev, [dirPath]: true }))
      if (dirPath === "") setRootError(null)

      try {
        const params = new URLSearchParams({
          root: workspaceRoot,
          path: dirPath || ".",
        })
        const res = await fetch(`/api/workspace/tree?${params.toString()}`)
        const data = await res.json()
        if (!res.ok) {
          if (dirPath === "") setRootError(data.error || "Failed to load workspace files")
          return null
        }
        const list = (data.entries || []) as TreeEntry[]
        setChildrenByDir((prev) => ({ ...prev, [dirPath]: list }))
        if (dirPath === "") setRootReady(true)
        return list
      } catch (err) {
        if (dirPath === "") {
          setRootError(err instanceof Error ? err.message : "Failed to load workspace files")
        }
        return null
      } finally {
        inFlightDirsRef.current.delete(dirPath)
        setLoadingDirs((prev) => {
          if (!prev[dirPath]) return prev
          const next = { ...prev }
          delete next[dirPath]
          return next
        })
      }
    },
    [workspaceRoot]
  )

  // Initial load + restore persisted expanded folders on workspace change
  useEffect(() => {
    setChildrenByDir({})
    setRootReady(false)
    setRootError(null)
    setQuery("")
    setDebouncedQuery("")
    inFlightDirsRef.current.clear()

    const restoredPaths = readStoredExpanded(workspaceRoot)
    const restoredMap: Record<string, boolean> = {}
    for (const p of restoredPaths) restoredMap[p] = true
    setExpandedDirs(restoredMap)

    void loadDirectory("", true).then(() => {
      for (const p of restoredPaths) {
        void loadDirectory(p, true)
      }
    })
  }, [workspaceRoot, loadDirectory])

  // Auto-revalidate loaded root & currently expanded directories when workspace refreshes
  useEffect(() => {
    if (refreshTick === 0) return
    void loadDirectory("", true)
    const openDirs = Object.keys(expandedRef.current).filter((k) => expandedRef.current[k])
    for (const dir of openDirs) {
      void loadDirectory(dir, true)
    }
  }, [refreshTick, loadDirectory])

  // Deep workspace search
  useEffect(() => {
    if (!debouncedQuery) return
    const controller = new AbortController()
    setSearchPending(true)
    setSearchError(null)
    void (async () => {
      try {
        const params = new URLSearchParams({
          root: workspaceRoot,
          q: debouncedQuery,
          limit: "200",
        })
        const res = await fetch(`/api/workspace/tree?${params.toString()}`, {
          signal: controller.signal,
        })
        const data = await res.json()
        if (!res.ok) {
          setSearchError(data.error || "Search failed")
          setSearchResults([])
          setSearchTruncated(false)
        } else {
          setSearchResults((data.entries || []) as TreeEntry[])
          setSearchTruncated(Boolean(data.truncated))
        }
      } catch (err) {
        if ((err as Error).name !== "AbortError") {
          setSearchError(err instanceof Error ? err.message : "Search failed")
        }
      } finally {
        if (!controller.signal.aborted) setSearchPending(false)
      }
    })()
    return () => controller.abort()
  }, [workspaceRoot, debouncedQuery, refreshTick])

  // Persist expanded dirs
  const persistExpanded = useCallback(
    (nextMap: Record<string, boolean>) => {
      const openPaths = Object.keys(nextMap).filter((k) => nextMap[k])
      writeStoredExpanded(workspaceRoot, openPaths)
    },
    [workspaceRoot]
  )

  // Reveal external selectedPath: load & expand ancestors, highlight & scroll row into view
  useEffect(() => {
    if (!selectedPath) return
    const normalized = selectedPath.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "")
    if (!normalized) return

    const prev = lastHandledRevealRef.current
    if (prev && prev.path === normalized && prev.id === selectedPathRevealId) return
    lastHandledRevealRef.current = { path: normalized, id: selectedPathRevealId }

    setFocusedPath(normalized)

    const segments = normalized.split("/")
    const ancestors: string[] = []
    for (let i = 0; i < segments.length - 1; i++) {
      ancestors.push(segments.slice(0, i + 1).join("/"))
    }

    if (ancestors.length > 0) {
      setExpandedDirs((current) => {
        const next = { ...current }
        for (const a of ancestors) next[a] = true
        persistExpanded(next)
        return next
      })
      void Promise.all(ancestors.map((a) => loadDirectory(a))).then(() => {
        requestAnimationFrame(() => {
          rowRefs.current.get(normalized)?.scrollIntoView({ block: "nearest" })
        })
      })
    } else {
      requestAnimationFrame(() => {
        rowRefs.current.get(normalized)?.scrollIntoView({ block: "nearest" })
      })
    }
  }, [selectedPath, selectedPathRevealId, loadDirectory, persistExpanded])

  // Toggle a single directory (or flattened directory chain)
  const toggleDirectory = useCallback(
    (chainPaths: string[]) => {
      const leafPath = chainPaths[chainPaths.length - 1]
      const willExpand = !expandedRef.current[leafPath]

      setExpandedDirs((prev) => {
        const next = { ...prev }
        if (willExpand) {
          for (const p of chainPaths) next[p] = true
        } else {
          for (const p of chainPaths) delete next[p]
        }
        persistExpanded(next)
        return next
      })

      if (willExpand) {
        // Load leaf directory, and if it has a single non-ignored subdir child, pre-load down the chain (like Pierre)
        const loadAndChain = async (dirPath: string, depthLeft: number) => {
          const entries = await loadDirectory(dirPath)
          if (!entries || depthLeft <= 0) return
          if (entries.length === 1 && entries[0].type === "dir" && !entries[0].ignored) {
            const onlyChild = entries[0]
            setExpandedDirs((prev) => {
              if (!prev[dirPath]) return prev
              const next = { ...prev, [onlyChild.relativePath]: true }
              persistExpanded(next)
              return next
            })
            await loadAndChain(onlyChild.relativePath, depthLeft - 1)
          }
        }
        void loadAndChain(leafPath, 10)
      }
    },
    [loadDirectory, persistExpanded]
  )

  // Build visible flattened rows with Pierre-style single-child directory chain flattening
  const { rows, expandableDirPaths } = useMemo(() => {
    const out: FlattenedRow[] = []
    const dirPaths: string[] = []

    const walk = (parentDir: string, depth: number) => {
      const entries = childrenByDir[parentDir]
      if (!entries) return

      for (const entry of entries) {
        if (entry.type === "dir") {
          const chainPaths = [entry.relativePath]
          let displayLabel = entry.name
          let currentPath = entry.relativePath
          let currentIgnored = Boolean(entry.ignored)

          // Flatten single-child directory chains when child listing is already loaded
          let guard = 0
          while (guard++ < 12) {
            const subEntries = childrenByDir[currentPath]
            if (
              subEntries &&
              subEntries.length === 1 &&
              subEntries[0].type === "dir" &&
              !subEntries[0].ignored &&
              !currentIgnored
            ) {
              const only = subEntries[0]
              displayLabel = `${displayLabel}/${only.name}`
              currentPath = only.relativePath
              chainPaths.push(currentPath)
            } else {
              break
            }
          }

          if (!currentIgnored) dirPaths.push(currentPath)

          out.push({
            path: currentPath,
            chainPaths,
            label: displayLabel,
            type: "dir",
            depth,
            ignored: currentIgnored,
            parentPath: parentDir,
          })

          if (expandedDirs[currentPath]) {
            walk(currentPath, depth + 1)
          }
        } else {
          out.push({
            path: entry.relativePath,
            chainPaths: [],
            label: entry.name,
            type: "file",
            depth,
            ignored: Boolean(entry.ignored),
            size: entry.size,
            parentPath: parentDir,
          })
        }
      }
    }

    walk("", 0)
    return { rows: out, expandableDirPaths: dirPaths }
  }, [childrenByDir, expandedDirs])

  const allExpanded = useMemo(() => {
    if (expandableDirPaths.length === 0) return false
    return expandableDirPaths.every((p) => Boolean(expandedDirs[p]))
  }, [expandableDirPaths, expandedDirs])

  const handleToggleAll = useCallback(() => {
    if (allExpanded) {
      setExpandedDirs({})
      persistExpanded({})
    } else {
      const next: Record<string, boolean> = { ...expandedRef.current }
      for (const p of expandableDirPaths) {
        next[p] = true
        void loadDirectory(p)
      }
      setExpandedDirs(next)
      persistExpanded(next)
    }
  }, [allExpanded, expandableDirPaths, loadDirectory, persistExpanded])

  const handleRefresh = useCallback(() => {
    void loadDirectory("", true)
    const openDirs = Object.keys(expandedRef.current).filter((k) => expandedRef.current[k])
    for (const d of openDirs) {
      void loadDirectory(d, true)
    }
    onRefreshSelectedFile?.()
  }, [loadDirectory, onRefreshSelectedFile])

  // Dismiss context menu on outside pointerdown / Escape
  useEffect(() => {
    if (!contextMenu) return
    const dismiss = () => setContextMenu(null)
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key === "Escape") setContextMenu(null)
    }
    window.addEventListener("pointerdown", dismiss)
    window.addEventListener("keydown", onKey)
    window.addEventListener("blur", dismiss)
    return () => {
      window.removeEventListener("pointerdown", dismiss)
      window.removeEventListener("keydown", onKey)
      window.removeEventListener("blur", dismiss)
    }
  }, [contextMenu])

  const openContextMenu = useCallback(
    (e: MouseEvent, path: string, type: "dir" | "file") => {
      e.preventDefault()
      e.stopPropagation()
      const menuW = 212
      const menuH = type === "file" ? 270 : 180
      const x = Math.min(e.clientX, window.innerWidth - menuW - 8)
      const y = Math.min(e.clientY, window.innerHeight - menuH - 8)
      setContextMenu({ x: Math.max(8, x), y: Math.max(8, y), path, type })
    },
    []
  )

  const handleTreeKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const mod = e.ctrlKey || e.metaKey
    if (mod && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "f") {
      e.preventDefault()
      searchInputRef.current?.focus()
      searchInputRef.current?.select()
      return
    }
    if (debouncedQuery) return
    if (rows.length === 0) return

    const curIdx = rows.findIndex((r) => r.path === focusedPath)
    if (e.key === "ArrowDown") {
      e.preventDefault()
      const next = rows[Math.min(rows.length - 1, curIdx + 1)]
      if (next) {
        setFocusedPath(next.path)
        rowRefs.current.get(next.path)?.focus()
      }
    } else if (e.key === "ArrowUp") {
      e.preventDefault()
      const prev = rows[Math.max(0, curIdx <= 0 ? 0 : curIdx - 1)]
      if (prev) {
        setFocusedPath(prev.path)
        rowRefs.current.get(prev.path)?.focus()
      }
    } else if (e.key === "ArrowRight" && curIdx >= 0) {
      const row = rows[curIdx]
      if (row.type === "dir") {
        e.preventDefault()
        if (!expandedDirs[row.path]) {
          toggleDirectory(row.chainPaths)
        } else if (rows[curIdx + 1] && rows[curIdx + 1].depth > row.depth) {
          setFocusedPath(rows[curIdx + 1].path)
          rowRefs.current.get(rows[curIdx + 1].path)?.focus()
        }
      }
    } else if (e.key === "ArrowLeft" && curIdx >= 0) {
      const row = rows[curIdx]
      e.preventDefault()
      if (row.type === "dir" && expandedDirs[row.path]) {
        toggleDirectory(row.chainPaths)
      } else if (row.parentPath) {
        // Jump to parent directory row
        const parentRow = rows.find(
          (r) => r.type === "dir" && (r.path === row.parentPath || r.chainPaths.includes(row.parentPath))
        )
        if (parentRow) {
          setFocusedPath(parentRow.path)
          rowRefs.current.get(parentRow.path)?.focus()
        }
      }
    } else if (e.key === "Enter" && curIdx >= 0) {
      const row = rows[curIdx]
      e.preventDefault()
      if (row.type === "dir") toggleDirectory(row.chainPaths)
      else onOpenFile(row.path)
    }
  }

  const isAnyLoading = Object.keys(loadingDirs).length > 0
  const codeEditors = useMemo(
    () => editors.filter((e) => e.id !== "explorer"),
    [editors]
  )
  const orderedEditors = useMemo(() => {
    const primary = codeEditors.find((e) => e.id === primaryEditor.id)
    if (!primary) return codeEditors
    return [primary, ...codeEditors.filter((e) => e.id !== primary.id)]
  }, [codeEditors, primaryEditor.id])

  const copyText = async (text: string, label: string) => {
    try {
      await navigator.clipboard.writeText(text)
      toast.success(label)
    } catch {
      toast.error("Failed to copy to clipboard")
    }
  }

  const addToChat = (relativePath: string) => {
    window.dispatchEvent(
      new CustomEvent("inflo:insert-chat-mention", {
        detail: { mention: `@${relativePath}` },
      })
    )
    toast.success(`Added @${relativePath} to chat`)
  }

  return (
    <div
      className="flex min-h-0 flex-1 flex-col bg-background select-none"
      onKeyDown={handleTreeKeyDown}
    >
      {/* T3 Code single-row h-10 FileBrowserPanel subheader */}
      <div className="flex h-10 min-h-10 shrink-0 items-center gap-1 border-b border-border/60 bg-background px-2">
        <button
          type="button"
          onClick={handleRefresh}
          title={isAnyLoading ? "Refreshing…" : "Refresh files"}
          aria-label="Refresh workspace files"
          className="h-7 w-7 inline-flex items-center justify-center rounded-md text-muted-foreground hover:text-foreground hover:bg-accent transition-colors shrink-0"
        >
          <RefreshCw className={cn("h-3.5 w-3.5", isAnyLoading && "animate-spin")} />
        </button>

        {/* Ghost inline search field matching T3 Code */}
        <div className="relative flex-1 min-w-0">
          <Search className="h-3 w-3 text-muted-foreground/70 absolute left-2 top-1/2 -translate-y-1/2 pointer-events-none" />
          <input
            ref={searchInputRef}
            type="text"
            role="searchbox"
            spellCheck={false}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                e.preventDefault()
                e.stopPropagation()
                if (query) {
                  setQuery("")
                } else {
                  e.currentTarget.blur()
                }
              }
            }}
            aria-label={`Search ${projectName} files`}
            placeholder="Search files"
            className="w-full h-7 pl-6 pr-6 rounded-md bg-transparent hover:bg-muted/50 focus:bg-muted/60 text-xs text-foreground placeholder:text-muted-foreground/70 outline-none focus:ring-1 focus:ring-ring transition-colors"
          />
          {query && (
            <button
              type="button"
              onClick={() => setQuery("")}
              aria-label="Clear search"
              className="absolute right-1.5 top-1/2 -translate-y-1/2 p-0.5 rounded text-muted-foreground hover:text-foreground"
            >
              <X className="h-3 w-3" />
            </button>
          )}
        </div>

        {expandableDirPaths.length > 0 && !debouncedQuery && (
          <button
            type="button"
            onClick={handleToggleAll}
            title={allExpanded ? "Collapse all folders" : "Expand all folders"}
            aria-label={allExpanded ? "Collapse all folders" : "Expand all folders"}
            className="h-7 w-7 inline-flex items-center justify-center rounded-md text-muted-foreground hover:text-foreground hover:bg-accent transition-colors shrink-0"
          >
            {allExpanded ? (
              <ChevronsDownUp className="h-3.5 w-3.5" />
            ) : (
              <ChevronsUpDown className="h-3.5 w-3.5" />
            )}
          </button>
        )}
      </div>

      {/* Error banner */}
      {(rootError || searchError) && (
        <button
          type="button"
          onClick={handleRefresh}
          className="px-3 py-2.5 text-left text-xs text-destructive hover:bg-destructive/5 transition-colors"
        >
          {rootError || searchError} Click to retry.
        </button>
      )}

      {/* Search truncation notice */}
      {debouncedQuery && searchTruncated && !searchPending && (
        <div className="px-3 py-1 text-2xs text-muted-foreground border-b border-border/50 bg-muted/20">
          More matches available. Refine your search.
        </div>
      )}

      {/* Tree / Search results viewport */}
      <div
        role="tree"
        aria-label={`${projectName} files`}
        className="flex-1 min-h-0 overflow-y-auto px-1.5 py-1"
      >
        {debouncedQuery ? (
          searchPending && searchResults.length === 0 ? (
            <div className="flex items-center gap-2 px-2.5 py-4 text-xs text-muted-foreground">
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
              <span>Searching files…</span>
            </div>
          ) : searchResults.length === 0 ? (
            <div role="status" className="px-2.5 py-6 text-center text-xs text-muted-foreground">
              No matching files.
            </div>
          ) : (
            <div className="space-y-0.5">
              {searchResults.map((entry) => {
                const isSelected = selectedPath === entry.relativePath
                const dirPart = entry.relativePath.includes("/")
                  ? entry.relativePath.slice(0, entry.relativePath.lastIndexOf("/"))
                  : ""
                return (
                  <button
                    key={entry.relativePath}
                    type="button"
                    role="treeitem"
                    aria-selected={isSelected}
                    title={entry.relativePath}
                    onClick={() => {
                      if (entry.type === "dir") {
                        setQuery("")
                        setExpandedDirs((prev) => {
                          const next = { ...prev }
                          const segs = entry.relativePath.split("/")
                          for (let i = 1; i <= segs.length; i++) {
                            const p = segs.slice(0, i).join("/")
                            next[p] = true
                            void loadDirectory(p)
                          }
                          persistExpanded(next)
                          return next
                        })
                      } else {
                        onOpenFile(entry.relativePath)
                      }
                    }}
                    onContextMenu={(e) => openContextMenu(e, entry.relativePath, entry.type)}
                    className={cn(
                      "w-full flex items-center gap-1.5 px-2 py-1 rounded-md text-xs text-left transition-colors",
                      isSelected
                        ? "bg-accent text-foreground font-medium"
                        : "text-foreground/85 hover:bg-accent/55 hover:text-foreground"
                    )}
                  >
                    <FileEntryIcon pathValue={entry.relativePath} kind={entry.type} />
                    <div className="min-w-0 flex-1 flex items-baseline gap-1.5">
                      <span className="truncate text-muted-foreground">
                        <HighlightedText value={entry.name} query={debouncedQuery} />
                      </span>
                      {dirPart && (
                        <span className="truncate text-3xs text-muted-foreground/60">
                          {dirPart}
                        </span>
                      )}
                    </div>
                  </button>
                )
              })}
            </div>
          )
        ) : !rootReady && isAnyLoading ? (
          <div className="flex items-center gap-2 px-2.5 py-4 text-xs text-muted-foreground">
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
            <span>Loading files…</span>
          </div>
        ) : rows.length === 0 ? (
          <div className="px-2.5 py-6 text-center text-xs text-muted-foreground">
            Empty directory
          </div>
        ) : (
          <div className="space-y-px">
            {rows.map((row) => {
              const isExpanded = row.type === "dir" && Boolean(expandedDirs[row.path])
              const isLoading = row.type === "dir" && Boolean(loadingDirs[row.path])
              const isSelected = row.type === "file" && selectedPath === row.path
              const padLeft = 6 + row.depth * 12

              return (
                <button
                  key={row.path}
                  ref={(el) => {
                    if (el) rowRefs.current.set(row.path, el)
                    else rowRefs.current.delete(row.path)
                  }}
                  type="button"
                  role="treeitem"
                  aria-expanded={row.type === "dir" ? isExpanded : undefined}
                  aria-selected={isSelected}
                  style={{ paddingLeft: `${padLeft}px` }}
                  title={
                    row.type === "file" && row.size !== undefined
                      ? `${row.path} (${formatFileSize(row.size)})`
                      : row.path
                  }
                  onClick={() => {
                    setFocusedPath(row.path)
                    if (row.type === "dir") {
                      toggleDirectory(row.chainPaths)
                    } else {
                      onOpenFile(row.path)
                    }
                  }}
                  onContextMenu={(e) => openContextMenu(e, row.path, row.type)}
                  className={cn(
                    "group w-full flex items-center gap-1.5 pr-2 h-[26px] rounded-md text-xs text-left outline-none transition-colors focus-visible:ring-1 focus-visible:ring-ring",
                    isSelected
                      ? "bg-accent text-foreground font-medium"
                      : "hover:bg-accent/55 text-foreground/85 hover:text-foreground",
                    row.ignored && !isSelected && "text-muted-foreground/60 hover:text-muted-foreground"
                  )}
                >
                  {row.type === "dir" ? (
                    <span className="flex h-3.5 w-3.5 shrink-0 items-center justify-center text-muted-foreground/70">
                      {isLoading ? (
                        <Loader2 className="h-3 w-3 animate-spin" />
                      ) : isExpanded ? (
                        <ChevronDown className="h-3 w-3" />
                      ) : (
                        <ChevronRight className="h-3 w-3" />
                      )}
                    </span>
                  ) : (
                    <span className="w-3.5 shrink-0" aria-hidden />
                  )}

                  <FileEntryIcon
                    pathValue={row.path}
                    kind={row.type}
                    expanded={isExpanded}
                    ignored={row.ignored}
                  />

                  <span className="min-w-0 flex-1 truncate">{row.label}</span>
                </button>
              )
            })}
          </div>
        )}
      </div>

      {/* Right-Click Context Menu matching T3 Code FileBrowserPanel */}
      {contextMenu && (
        <div
          role="menu"
          onPointerDown={(e) => e.stopPropagation()}
          style={{ left: contextMenu.x, top: contextMenu.y }}
          className="fixed z-50 w-52 rounded-lg border border-border bg-popover p-1 shadow-xl text-xs text-popover-foreground"
        >
          {contextMenu.type === "file" &&
            onOpenFilePreview &&
            isPreviewableTogglePath(contextMenu.path) && (
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  onOpenFilePreview(contextMenu.path)
                  setContextMenu(null)
                }}
                className="w-full flex items-center gap-2 px-2 py-1.5 rounded-md hover:bg-accent text-left"
              >
                <Eye className="h-3.5 w-3.5 text-muted-foreground" />
                Open preview
              </button>
            )}

          {orderedEditors.map((ed) => (
            <button
              key={ed.id}
              type="button"
              role="menuitem"
              onClick={() => {
                void openPathInEditor({
                  root: workspaceRoot,
                  path: contextMenu.path,
                  editor: ed.id,
                  remember: true,
                })
                setContextMenu(null)
              }}
              className="w-full flex items-center gap-2 px-2 py-1.5 rounded-md hover:bg-accent text-left"
            >
              <EditorBrandIcon editorId={ed.id} className="h-3.5 w-3.5 shrink-0" />
              <span className="truncate">Open in {ed.label}</span>
            </button>
          ))}

          <button
            type="button"
            role="menuitem"
            onClick={() => {
              void openPathInEditor({
                root: workspaceRoot,
                path: contextMenu.path,
                editor: "explorer",
                reveal: contextMenu.type === "file",
                remember: false,
              })
              setContextMenu(null)
            }}
            className="w-full flex items-center gap-2 px-2 py-1.5 rounded-md hover:bg-accent text-left"
          >
            <FolderOpen className="h-3.5 w-3.5 text-muted-foreground" />
            {contextMenu.type === "file" ? "Reveal in File Explorer" : "Open in File Explorer"}
          </button>

          {contextMenu.type === "file" && (
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                const url = `/api/workspace/file?root=${encodeURIComponent(workspaceRoot)}&path=${encodeURIComponent(contextMenu.path)}&raw=1&download=1`
                const a = document.createElement("a")
                a.href = url
                a.download = contextMenu.path.split("/").pop() || "download"
                a.click()
                setContextMenu(null)
              }}
              className="w-full flex items-center gap-2 px-2 py-1.5 rounded-md hover:bg-accent text-left"
            >
              <Download className="h-3.5 w-3.5 text-muted-foreground" />
              Download
            </button>
          )}

          <div className="my-1 h-px bg-border/70" />

          <button
            type="button"
            role="menuitem"
            onClick={() => {
              void copyText(contextMenu.path, "Copied relative path")
              setContextMenu(null)
            }}
            className="w-full flex items-center gap-2 px-2 py-1.5 rounded-md hover:bg-accent text-left"
          >
            <Copy className="h-3.5 w-3.5 text-muted-foreground" />
            Copy relative path
          </button>

          <button
            type="button"
            role="menuitem"
            onClick={() => {
              void copyText(
                joinWorkspacePath(workspaceRoot, contextMenu.path),
                "Copied full path"
              )
              setContextMenu(null)
            }}
            className="w-full flex items-center gap-2 px-2 py-1.5 rounded-md hover:bg-accent text-left"
          >
            <Copy className="h-3.5 w-3.5 text-muted-foreground" />
            Copy full path
          </button>

          <button
            type="button"
            role="menuitem"
            onClick={() => {
              void copyText(`@${contextMenu.path}`, "Copied mention")
              setContextMenu(null)
            }}
            className="w-full flex items-center gap-2 px-2 py-1.5 rounded-md hover:bg-accent text-left"
          >
            <Copy className="h-3.5 w-3.5 text-muted-foreground" />
            Copy mention
          </button>

          <button
            type="button"
            role="menuitem"
            onClick={() => {
              addToChat(contextMenu.path)
              setContextMenu(null)
            }}
            className="w-full flex items-center gap-2 px-2 py-1.5 rounded-md hover:bg-accent text-left"
          >
            <MessageSquarePlus className="h-3.5 w-3.5 text-muted-foreground" />
            Add to chat
          </button>
        </div>
      )}
    </div>
  )
})
