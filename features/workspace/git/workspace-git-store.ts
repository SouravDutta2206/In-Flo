"use client"

import { create } from "zustand"
import { useCallback, useEffect } from "react"
import { useRightPanelStore } from "@/features/workspace/panel/right-panel-store"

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
  fetchSummary: (root: string, force?: boolean) => Promise<LiveGitSummary | null>
  setSummary: (root: string, summary: LiveGitSummary) => void
}

const POLL_INTERVAL_MS = 8_000
const FORCE_COALESCE_MS = 250
const SUMMARY_KEYS: ReadonlyArray<keyof LiveGitSummary> = [
  "isGitRepo",
  "branch",
  "upstream",
  "hasRemote",
  "dirty",
  "ahead",
  "behind",
  "stagedCount",
  "unstagedCount",
  "untrackedCount",
  "stashCount",
  "changedFiles",
  "added",
  "removed",
]

const inFlight = new Map<string, Promise<LiveGitSummary | null>>()
const lastStartedAt = new Map<string, number>()
const pollers = new Map<string, { count: number; cleanup: () => void }>()

const isSameGitSummary = (a: LiveGitSummary | undefined, b: LiveGitSummary) =>
  Boolean(a && SUMMARY_KEYS.every((k) => a[k] === b[k]))

export const useWorkspaceGitStore = create<WorkspaceGitStoreState>((set) => ({
  byRoot: {},

  setSummary: (root, summary) =>
    set((state) =>
      isSameGitSummary(state.byRoot[root], summary) ? state : { byRoot: { ...state.byRoot, [root]: summary } }
    ),

  fetchSummary: (root, force = false) => {
    if (!root) return Promise.resolve(null)
    const flight = inFlight.get(root)
    if (flight && (!force || Date.now() - (lastStartedAt.get(root) ?? 0) < FORCE_COALESCE_MS)) return flight

    lastStartedAt.set(root, Date.now())
    let promise!: Promise<LiveGitSummary | null>
    promise = (async () => {
      try {
        const res = await fetch(`/api/workspace/git?root=${encodeURIComponent(root)}`, { cache: "no-store" })
        if (!res.ok) return null
        const data = (await res.json()) as LiveGitSummary
        set((state) =>
          isSameGitSummary(state.byRoot[root], data) ? state : { byRoot: { ...state.byRoot, [root]: data } }
        )
        return data
      } catch {
        return null
      } finally {
        if (inFlight.get(root) === promise) inFlight.delete(root)
      }
    })()

    inFlight.set(root, promise)
    return promise
  },
}))

function subscribeWorkspaceGitPolling(root: string): () => void {
  const existing = pollers.get(root)
  if (existing) {
    existing.count += 1
  } else {
    const onFocus = () => {
      if (document.visibilityState === "visible")
        void useWorkspaceGitStore.getState().fetchSummary(root, true)
    }
    window.addEventListener("focus", onFocus)
    document.addEventListener("visibilitychange", onFocus)
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") void useWorkspaceGitStore.getState().fetchSummary(root)
    }, POLL_INTERVAL_MS)
    pollers.set(root, {
      count: 1,
      cleanup: () => {
        window.removeEventListener("focus", onFocus)
        document.removeEventListener("visibilitychange", onFocus)
        window.clearInterval(timer)
      },
    })
  }

  let released = false
  return () => {
    if (released) return
    released = true
    const entry = pollers.get(root)
    if (entry && --entry.count <= 0) {
      entry.cleanup()
      pollers.delete(root)
    }
  }
}

export function useLiveWorkspaceGit(workspaceRoot: string | null): {
  git: LiveGitSummary | null
  loading: boolean
  refresh: () => Promise<LiveGitSummary | null>
} {
  const git = useWorkspaceGitStore((s) => (workspaceRoot ? (s.byRoot[workspaceRoot] ?? null) : null))
  const fetchSummary = useWorkspaceGitStore((s) => s.fetchSummary)
  const refreshTick = useRightPanelStore((s) => s.refreshTick)

  useEffect(() => {
    if (workspaceRoot) void fetchSummary(workspaceRoot, true)
  }, [workspaceRoot, refreshTick, fetchSummary])
  useEffect(() => (workspaceRoot ? subscribeWorkspaceGitPolling(workspaceRoot) : undefined), [workspaceRoot])

  const refresh = useCallback(
    () => (workspaceRoot ? fetchSummary(workspaceRoot, true) : Promise.resolve(null)),
    [workspaceRoot, fetchSummary]
  )
  return { git, loading: false, refresh }
}
