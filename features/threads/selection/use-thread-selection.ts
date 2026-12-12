import type { ChatState } from "@/features/chat/use-chat-state"
import { useCallback, useEffect } from "react"
import type { DocumentBank } from "@/shared/contracts/documents"
import type { WorkspaceSpace } from "@/shared/contracts/projects"
import type { Thread } from "@/shared/contracts/threads"
import { ACTIVE_SPACE_STORAGE_KEY, BUILTIN_AGENT_ID } from "@/features/chat/chat-defaults"

import { isActiveRunStatus } from "@/features/chat/streaming/run-status"

interface ThreadSelectionOptions extends Pick<
  ChatState,
  | "navigationRef"
  | "threadRunsRef"
  | "currentThreadRef"
  | "activeSpaceRef"
  | "threadsRef"
  | "externalAgentsRef"
  | "setSelectedAgentIdState"
  | "setLiveConfigOptions"
  | "setAgentConfigOverrides"
  | "setAuthRequiredBanner"
  | "setCurrentThread"
  | "attachedStreamRef"
  | "setActiveSpaceState"
  | "setSelectedDocumentBanksState"
  | "setIsLoading"
> {
  fetchBanksCatalog: () => Promise<DocumentBank[]>
  syncBanksFromThread: (thread: Thread | null) => Promise<void>
  refreshExternalAgents: (probePassive?: boolean) => Promise<void>
  loadThreads: (selectFirst?: boolean) => Promise<void>
  loadProjects: () => Promise<void>
  detachCurrentStream: () => void
  attachToLiveRun: (threadId: string, runId: string) => Promise<void>
  refreshSettings: () => Promise<void>
}

export function useThreadSelection({
  navigationRef,
  threadRunsRef,
  currentThreadRef,
  activeSpaceRef,
  threadsRef,
  externalAgentsRef,
  setSelectedAgentIdState,
  setLiveConfigOptions,
  setAgentConfigOverrides,
  setAuthRequiredBanner,
  setCurrentThread,
  attachedStreamRef,
  setActiveSpaceState,
  setSelectedDocumentBanksState,
  fetchBanksCatalog,
  setIsLoading,
  syncBanksFromThread,
  refreshExternalAgents,
  loadThreads,
  loadProjects,
  detachCurrentStream,
  attachToLiveRun,
  refreshSettings,
}: ThreadSelectionOptions) {
  const selectThread = useCallback(
    async (id: string): Promise<Thread | null> => {
      const navigation = ++navigationRef.current
      setIsLoading(true)
      try {
        const res = await fetch(`/api/threads/${id}`)
        if (!res.ok) return null
        const data = (await res.json()) as Thread
        if (navigation !== navigationRef.current) return null
        if (attachedStreamRef.current?.threadId === id && currentThreadRef.current?.id === id)
          return currentThreadRef.current
        // Keep the previous reader until navigation succeeds. A status update
        // can otherwise reattach it while the destination is loading.
        if (attachedStreamRef.current?.threadId !== id) {
          detachCurrentStream()
          setAuthRequiredBanner(null)
          setLiveConfigOptions([])
          setAgentConfigOverrides({})
        }
        setCurrentThread(data)
        if (data.space === "chat" || data.space === "code") {
          setActiveSpaceState(data.space)
          activeSpaceRef.current = data.space
          try {
            window.localStorage.setItem(ACTIVE_SPACE_STORAGE_KEY, data.space)
          } catch {
            // ignore
          }
        }
        const rawThreadAgentId =
          data.space === "code" ? data.activeAgentId || BUILTIN_AGENT_ID : BUILTIN_AGENT_ID
        const threadExtAgent =
          rawThreadAgentId !== BUILTIN_AGENT_ID
            ? externalAgentsRef.current.find((a) => a.id === rawThreadAgentId)
            : null
        const resolvedThreadAgentId =
          rawThreadAgentId === BUILTIN_AGENT_ID || !threadExtAgent || threadExtAgent.enabled
            ? rawThreadAgentId
            : BUILTIN_AGENT_ID
        setSelectedAgentIdState(resolvedThreadAgentId)
        await syncBanksFromThread(data)
        if (navigation !== navigationRef.current) return null

        // Automatically reattach to live stream if this thread is running in the background
        const liveStatus = threadRunsRef.current[id]
        if (liveStatus?.runId && isActiveRunStatus(liveStatus.status)) {
          void attachToLiveRun(id, liveStatus.runId)
        }
        return data
      } finally {
        if (navigation === navigationRef.current) setIsLoading(false)
      }
    },
    [
      activeSpaceRef,
      attachToLiveRun,
      currentThreadRef,
      attachedStreamRef,
      detachCurrentStream,
      externalAgentsRef,
      navigationRef,
      setActiveSpaceState,
      setAgentConfigOverrides,
      setAuthRequiredBanner,
      setCurrentThread,
      setIsLoading,
      setLiveConfigOptions,
      setSelectedAgentIdState,
      syncBanksFromThread,
      threadRunsRef,
    ]
  )

  const setActiveSpace = useCallback(
    (space: WorkspaceSpace) => {
      if (space === activeSpaceRef.current) return
      navigationRef.current++
      setIsLoading(false)
      setActiveSpaceState(space)
      activeSpaceRef.current = space
      try {
        window.localStorage.setItem(ACTIVE_SPACE_STORAGE_KEY, space)
      } catch {
        // ignore
      }
      if (space === "chat") {
        setSelectedAgentIdState(BUILTIN_AGENT_ID)
      }
      if (
        currentThreadRef.current &&
        !currentThreadRef.current.ephemeral &&
        currentThreadRef.current.space !== space
      ) {
        const match = threadsRef.current.find((t) => t.space === space && !t.archived)
        if (match) {
          void selectThread(match.id)
        } else {
          detachCurrentStream()
          setCurrentThread(null)
          setSelectedDocumentBanksState([])
        }
      }
    },
    [
      activeSpaceRef,
      currentThreadRef,
      detachCurrentStream,
      navigationRef,
      selectThread,
      setActiveSpaceState,
      setCurrentThread,
      setIsLoading,
      setSelectedAgentIdState,
      setSelectedDocumentBanksState,
      threadsRef,
    ]
  )

  useEffect(() => {
    void refreshSettings()
    void refreshExternalAgents(false)
    void loadProjects()
    void fetchBanksCatalog()
    void loadThreads(true)
  }, [refreshSettings, refreshExternalAgents, loadProjects, fetchBanksCatalog, loadThreads])
  return { selectThread, setActiveSpace }
}
