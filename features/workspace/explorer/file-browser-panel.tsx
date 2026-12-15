"use client"

import { memo, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react"
import { useRightPanelStore } from "@/features/workspace/panel/right-panel-store"
import {
  expandDirectoryChainPaths,
  readStoredExpanded,
  useVisibleRows,
  writeStoredExpanded,
  type TreeEntry,
} from "@/features/workspace/explorer/explorer-model"
import { ExplorerTreeView } from "@/features/workspace/explorer/explorer-tree"

interface FileBrowserPanelProps {
  workspaceRoot: string
  projectName: string
  selectedPath: string | null
  selectedPathRevealId?: number
  onOpenFile: (relativePath: string) => void
  onOpenFileInTab?: (relativePath: string) => void
  onOpenFilePreview?: (relativePath: string) => void
  onRefreshSelectedFile?: () => void
  renderMarker?: (path: string, type: TreeEntry["type"]) => ReactNode
  renderLabelClassName?: (path: string, type: TreeEntry["type"]) => string | undefined
  toolbarActions?: ReactNode
}

export const FileBrowserPanel = memo(function FileBrowserPanel({
  workspaceRoot,
  projectName,
  selectedPath,
  selectedPathRevealId = 0,
  onOpenFile,
  onOpenFileInTab,
  onOpenFilePreview,
  onRefreshSelectedFile,
  renderMarker,
  renderLabelClassName,
  toolbarActions,
}: FileBrowserPanelProps) {
  const refreshTick = useRightPanelStore((s) => s.refreshTick)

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

  const rowRefs = useRef<Map<string, HTMLButtonElement>>(new Map())
  const inFlightDirsRef = useRef<Set<string>>(new Set())
  const childrenRef = useRef<Record<string, TreeEntry[]>>({})
  childrenRef.current = childrenByDir

  const expandedRef = useRef<Record<string, boolean>>({})
  expandedRef.current = expandedDirs

  const lastHandledRevealRef = useRef<{ path: string; id: number } | null>(null)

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
    const dirsToRefresh = ["", ...Object.keys(expandedRef.current).filter((k) => expandedRef.current[k])]
    let cancelled = false
    void Promise.all(
      dirsToRefresh.map(async (dirPath) => {
        try {
          const params = new URLSearchParams({ root: workspaceRoot, path: dirPath || "." })
          const res = await fetch(`/api/workspace/tree?${params.toString()}`)
          if (!res.ok) return null
          const data = await res.json()
          return [dirPath, (data.entries || []) as TreeEntry[]] as const
        } catch {
          return null
        }
      })
    ).then((results) => {
      if (cancelled) return
      setChildrenByDir((prev) => {
        let changed = false
        const next = { ...prev }
        for (const item of results) {
          if (!item) continue
          next[item[0]] = item[1]
          changed = true
        }
        return changed ? next : prev
      })
      if (results.some((r) => r && r[0] === "")) setRootReady(true)
    })
    return () => {
      cancelled = true
    }
  }, [refreshTick, workspaceRoot])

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

  const persistExpanded = useCallback(
    (nextMap: Record<string, boolean>) => {
      writeStoredExpanded(
        workspaceRoot,
        Object.keys(nextMap).filter((k) => nextMap[k])
      )
    },
    [workspaceRoot]
  )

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

  const loadAndExpandChain = useCallback(
    async (dirPath: string, depthLeft: number) => {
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
        await loadAndExpandChain(onlyChild.relativePath, depthLeft - 1)
      }
    },
    [loadDirectory, persistExpanded]
  )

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
        void loadAndExpandChain(leafPath, 10)
      }
    },
    [loadAndExpandChain, persistExpanded]
  )

  const { expandableDirPaths, rows } = useVisibleRows({ childrenByDir, expandedDirs })

  const allExpanded = useMemo(
    () => expandableDirPaths.length > 0 && expandableDirPaths.every((p) => Boolean(expandedDirs[p])),
    [expandableDirPaths, expandedDirs]
  )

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
    for (const d of Object.keys(expandedRef.current).filter((k) => expandedRef.current[k])) {
      void loadDirectory(d, true)
    }
    onRefreshSelectedFile?.()
  }, [loadDirectory, onRefreshSelectedFile])

  const handleSelectSearchDir = useCallback(
    (relativePath: string) => {
      const chainPaths = expandDirectoryChainPaths(relativePath, childrenRef.current)
      const leafPath = chainPaths[chainPaths.length - 1] ?? relativePath
      setQuery("")
      setFocusedPath(leafPath)
      setExpandedDirs((prev) => {
        const next = { ...prev }
        for (const p of chainPaths) {
          next[p] = true
          void loadDirectory(p)
        }
        persistExpanded(next)
        return next
      })
      void loadAndExpandChain(leafPath, 10)
    },
    [loadAndExpandChain, loadDirectory, persistExpanded]
  )

  const isAnyLoading = Object.keys(loadingDirs).length > 0

  return (
    <ExplorerTreeView
      workspaceRoot={workspaceRoot}
      treeLabel={`${projectName} files`}
      searchLabel={`Search ${projectName} files`}
      emptyLabel="Empty directory"
      query={query}
      activeQuery={debouncedQuery}
      onQueryChange={setQuery}
      rows={rows}
      expandedDirs={expandedDirs}
      loadingDirs={loadingDirs}
      isLoadingToolbar={isAnyLoading}
      isInitialLoading={!rootReady && isAnyLoading}
      errorMessage={rootError || searchError}
      searchResults={searchResults}
      searchPending={searchPending}
      searchTruncated={searchTruncated}
      selectedPath={selectedPath}
      focusedPath={focusedPath}
      setFocusedPath={setFocusedPath}
      rowRefs={rowRefs}
      showToggleAll={expandableDirPaths.length > 0 && !debouncedQuery}
      allExpanded={allExpanded}
      onToggleAll={handleToggleAll}
      onRefresh={handleRefresh}
      onToggleDirectory={toggleDirectory}
      onSelectFile={onOpenFile}
      onSelectSearchDir={handleSelectSearchDir}
      onOpenFileInTab={onOpenFileInTab}
      onOpenFilePreview={onOpenFilePreview}
      renderMarker={renderMarker}
      renderLabelClassName={renderLabelClassName}
      toolbarActions={toolbarActions}
    />
  )
})
