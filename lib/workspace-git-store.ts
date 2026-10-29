"use client"

import { create } from "zustand"
import { useEffect } from "react"
import { useRightPanelStore } from "@/lib/right-panel-store"

export interface LiveGitSummary {
  isGitRepo: boolean
  branch: string | null
  upstream: string | null
  hasRemote: boolean
  dirty: boolean
  ahead: number
  behind: number
  stagedCount: number
  unstagedCount: number
  untrackedCount: number
  stashCount: number
  changedFiles: number
  added: number
  removed: number
}

interface WorkspaceGitStoreState {
  byRoot: Record<string, LiveGitSummary>
  loadingByRoot: Record<string, boolean>
  inFlight: Record<string, Promise<LiveGitSummary | null> | undefined>
  fetchSummary: (root: string, force?: boolean) => Promise<LiveGitSummary | null>
  setSummary: (root: string, summary: LiveGitSummary) => void
}

export const useWorkspaceGitStore = create<WorkspaceGitStoreState>((set, get) => ({
  byRoot: {},
  loadingByRoot: {},
  inFlight: {},

  setSummary: (root, summary) => {
    set((state) => ({
      byRoot: { ...state.byRoot, [root]: summary },
    }))
  },

  fetchSummary: async (root, force = false) => {
    if (!root) return null
    const existingFlight = get().inFlight[root]
    if (existingFlight && !force) return existingFlight

    const promise = (async (): Promise<LiveGitSummary | null> => {
      set((state) => ({
        loadingByRoot: { ...state.loadingByRoot, [root]: true },
      }))
      try {
        const res = await fetch(`/api/workspace/git?root=${encodeURIComponent(root)}`, {
          cache: "no-store",
        })
        if (!res.ok) return null
        const data = (await res.json()) as LiveGitSummary
        set((state) => ({
          byRoot: { ...state.byRoot, [root]: data },
        }))
        return data
      } catch {
        return null
      } finally {
        set((state) => {
          const nextFlight = { ...state.inFlight }
          delete nextFlight[root]
          return {
            inFlight: nextFlight,
            loadingByRoot: { ...state.loadingByRoot, [root]: false },
          }
        })
      }
    })()

    set((state) => ({
      inFlight: { ...state.inFlight, [root]: promise },
    }))
    return promise
  },
}))

/**
 * Keeps Git summary (branch, dirty, ahead/behind, +added/-removed) live & synchronized
 * across ChatHeader's Diff button and ThreadDetailsPanel.
 * Automatically refreshes on refreshTick, window focus, and every 8s while tab is visible.
 */
export function useLiveWorkspaceGit(workspaceRoot: string | null): {
  git: LiveGitSummary | null
  loading: boolean
  refresh: () => Promise<LiveGitSummary | null>
} {
  const git = useWorkspaceGitStore((s) => (workspaceRoot ? s.byRoot[workspaceRoot] ?? null : null))
  const loading = useWorkspaceGitStore((s) =>
    workspaceRoot ? Boolean(s.loadingByRoot[workspaceRoot]) : false
  )
  const fetchSummary = useWorkspaceGitStore((s) => s.fetchSummary)
  const refreshTick = useRightPanelStore((s) => s.refreshTick)

  useEffect(() => {
    if (!workspaceRoot) return
    void fetchSummary(workspaceRoot, true)
  }, [workspaceRoot, refreshTick, fetchSummary])

  useEffect(() => {
    if (!workspaceRoot) return

    const onFocus = () => {
      if (document.visibilityState === "visible") {
        void fetchSummary(workspaceRoot, true)
      }
    }
    window.addEventListener("focus", onFocus)
    document.addEventListener("visibilitychange", onFocus)

    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") {
        void fetchSummary(workspaceRoot)
      }
    }, 8000)

    return () => {
      window.removeEventListener("focus", onFocus)
      document.removeEventListener("visibilitychange", onFocus)
      window.clearInterval(timer)
    }
  }, [workspaceRoot, fetchSummary])

  return {
    git,
    loading,
    refresh: () => (workspaceRoot ? fetchSummary(workspaceRoot, true) : Promise.resolve(null)),
  }
}
