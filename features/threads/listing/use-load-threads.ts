import type { ChatState } from "@/features/chat/use-chat-state"
import { useCallback } from "react"
import type { Thread } from "@/shared/contracts/threads"
import { BUILTIN_AGENT_ID } from "@/features/chat/chat-defaults"
import { isActiveRunStatus } from "@/features/chat/streaming/run-status"

interface LoadThreadsOptions extends Pick<
  ChatState,
  | "navigationRef"
  | "threadRunsRef"
  | "activeSpaceRef"
  | "externalAgentsRef"
  | "setSelectedAgentIdState"
  | "setAgentConfigOverrides"
  | "setCurrentThread"
  | "setActiveSpaceState"
  | "setIsLoading"
  | "setThreads"
  | "attachToLiveRunRef"
> {
  syncBanksFromThread: (thread: Thread | null) => Promise<void>
}

export function useLoadThreads({
  navigationRef,
  threadRunsRef,
  activeSpaceRef,
  externalAgentsRef,
  setSelectedAgentIdState,
  setAgentConfigOverrides,
  setCurrentThread,
  setActiveSpaceState,
  setIsLoading,
  setThreads,
  syncBanksFromThread,
  attachToLiveRunRef,
}: LoadThreadsOptions) {
  const loadThreads = useCallback(
    async (selectFirst = false) => {
      const navigation = navigationRef.current
      if (selectFirst) setIsLoading(true)
      try {
        const res = await fetch("/api/threads?archived=1")
        if (!res.ok) return
        const data = (await res.json()) as { threads: Thread[] }
        const list = data.threads || []
        setThreads(list)
        if (selectFirst && navigation === navigationRef.current && list.length > 0) {
          const targetSpace = activeSpaceRef.current
          const preferred =
            list.find((t) => t.space === targetSpace && !t.archived) ||
            list.find((t) => !t.archived) ||
            list[0]
          const detailRes = await fetch(`/api/threads/${preferred.id}`)
          if (detailRes.ok) {
            const full = (await detailRes.json()) as Thread
            if (navigation !== navigationRef.current) return
            setCurrentThread(full)
            setActiveSpaceState(full.space)
            activeSpaceRef.current = full.space
            setAgentConfigOverrides({})
            if (full.space === "code" && full.activeAgentId) {
              const ext = externalAgentsRef.current.find((a) => a.id === full.activeAgentId)
              const canUse = full.activeAgentId === BUILTIN_AGENT_ID || !ext || ext.enabled
              setSelectedAgentIdState(canUse ? full.activeAgentId : BUILTIN_AGENT_ID)
            }
            await syncBanksFromThread(full)
            if (navigation !== navigationRef.current) return
            // Reattach live run if /api/runs/status snapshot arrived before initial thread loaded
            const liveStatus = threadRunsRef.current[full.id]
            if (liveStatus?.runId && isActiveRunStatus(liveStatus.status)) {
              void attachToLiveRunRef.current?.(full.id, liveStatus.runId)
            }
          }
        }
      } finally {
        if (selectFirst && navigation === navigationRef.current) setIsLoading(false)
      }
    },
    [
      activeSpaceRef,
      attachToLiveRunRef,
      externalAgentsRef,
      navigationRef,
      setActiveSpaceState,
      setAgentConfigOverrides,
      setCurrentThread,
      setIsLoading,
      setSelectedAgentIdState,
      setThreads,
      syncBanksFromThread,
      threadRunsRef,
    ]
  )
  return { loadThreads }
}
