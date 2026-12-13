import { useCallback, useEffect } from "react"
import type { TreeEntry } from "@/features/workspace/explorer/tree-entry"
import { readStoredExpanded } from "@/features/workspace/explorer/expanded-folders"

interface DirectoryLoaderOptions {
  childrenRef: React.RefObject<Record<string, TreeEntry[]>>
  expandedRef: React.RefObject<Record<string, boolean>>
  setDebouncedQuery: React.Dispatch<React.SetStateAction<string>>
  inFlightDirsRef: React.RefObject<Set<string>>
  setLoadingDirs: React.Dispatch<React.SetStateAction<Record<string, boolean>>>
  setRootError: React.Dispatch<React.SetStateAction<string | null>>
  workspaceRoot: string
  setChildrenByDir: React.Dispatch<React.SetStateAction<Record<string, TreeEntry[]>>>
  setRootReady: React.Dispatch<React.SetStateAction<boolean>>
  setQuery: React.Dispatch<React.SetStateAction<string>>
  setExpandedDirs: React.Dispatch<React.SetStateAction<Record<string, boolean>>>
  refreshTick: number
}

export function useDirectoryLoader({
  childrenRef,
  expandedRef,
  setDebouncedQuery,
  inFlightDirsRef,
  setLoadingDirs,
  setRootError,
  workspaceRoot,
  setChildrenByDir,
  setRootReady,
  setQuery,
  setExpandedDirs,
  refreshTick,
}: DirectoryLoaderOptions) {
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
    [
      childrenRef,
      inFlightDirsRef,
      setChildrenByDir,
      setLoadingDirs,
      setRootError,
      setRootReady,
      workspaceRoot,
    ]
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
  }, [
    workspaceRoot,
    loadDirectory,
    setChildrenByDir,
    setRootReady,
    setRootError,
    setQuery,
    setDebouncedQuery,
    inFlightDirsRef,
    setExpandedDirs,
  ])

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
  }, [refreshTick, workspaceRoot, expandedRef, setChildrenByDir, setRootReady])
  return { loadDirectory }
}
