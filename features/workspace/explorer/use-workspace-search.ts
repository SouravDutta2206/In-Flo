import { useEffect } from "react"
import type { TreeEntry } from "@/features/workspace/explorer/tree-entry"

interface WorkspaceSearchOptions {
  setSearchResults: React.Dispatch<React.SetStateAction<TreeEntry[]>>
  setSearchTruncated: React.Dispatch<React.SetStateAction<boolean>>
  setSearchPending: React.Dispatch<React.SetStateAction<boolean>>
  setSearchError: React.Dispatch<React.SetStateAction<string | null>>
  workspaceRoot: string
  refreshTick: number
  debouncedQuery: string
}

export function useWorkspaceSearch({
  setSearchResults,
  setSearchTruncated,
  setSearchPending,
  setSearchError,
  workspaceRoot,
  refreshTick,
  debouncedQuery,
}: WorkspaceSearchOptions) {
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
  }, [
    workspaceRoot,
    debouncedQuery,
    refreshTick,
    setSearchPending,
    setSearchError,
    setSearchResults,
    setSearchTruncated,
  ])
}
