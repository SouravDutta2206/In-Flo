import type { ChatState } from "@/features/chat/use-chat-state"
import { useCallback } from "react"
import { v4 as uuidv4 } from "uuid"
import { useRightPanelStore } from "@/features/workspace/panel/right-panel-store"
import type { WorkspaceSpace } from "@/shared/contracts/projects"
import type { Thread } from "@/shared/contracts/threads"
import { ACTIVE_SPACE_STORAGE_KEY, BUILTIN_AGENT_ID } from "@/features/chat/chat-defaults"

interface CreateThreadOptions extends Pick<
  ChatState,
  | "setIsLoading"
  | "navigationRef"
  | "currentThreadRef"
  | "activeSpaceRef"
  | "setCurrentThread"
  | "setActiveSpaceState"
  | "setSelectedDocumentBanksState"
  | "setThreads"
  | "projects"
  | "settings"
  | "selectedDocumentBanks"
> {
  detachCurrentStream: () => void
}

export function useCreateThread({
  setIsLoading,
  navigationRef,
  currentThreadRef,
  activeSpaceRef,
  setCurrentThread,
  setActiveSpaceState,
  setSelectedDocumentBanksState,
  setThreads,
  detachCurrentStream,
  projects,
  settings,
  selectedDocumentBanks,
}: CreateThreadOptions) {
  const createNewThread = useCallback(
    async (opts?: { space?: WorkspaceSpace; projectId?: string | null }): Promise<Thread | null> => {
      const navigation = ++navigationRef.current
      setIsLoading(false)
      const targetSpace = opts?.space ?? activeSpaceRef.current
      let projectId: string | null = opts?.projectId ?? null
      let workspacePath: string | undefined

      if (targetSpace === "code") {
        const chosenProject = projectId ? projects.find((p) => p.id === projectId) : projects[0]
        if (chosenProject) {
          projectId = chosenProject.id
          workspacePath = chosenProject.rootPath
        } else if (settings.defaultWorkspace) {
          workspacePath = settings.defaultWorkspace
        }
      }

      const creatingFromDraft =
        !currentThreadRef.current &&
        activeSpaceRef.current === targetSpace &&
        (targetSpace === "chat" ||
          workspacePath === (projects[0]?.rootPath || settings.defaultWorkspace || undefined))
      try {
        const res = await fetch("/api/threads", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            space: targetSpace,
            projectId,
            workspacePath,
            selectedBankIds: selectedDocumentBanks.map((b) => b.id),
            model: settings.activeModel || undefined,
            provider: settings.activeProvider || undefined,
          }),
        })
        if (!res.ok) return null
        const created = (await res.json()) as Thread
        if (navigation !== navigationRef.current) return null
        if (creatingFromDraft && !currentThreadRef.current && activeSpaceRef.current === created.space) {
          useRightPanelStore.getState().moveDraftPanelToThread(created.space, created.id)
        }
        detachCurrentStream()
        setThreads((prev) => [created, ...prev])
        setCurrentThread(created)
        setActiveSpaceState(created.space)
        activeSpaceRef.current = created.space
        try {
          window.localStorage.setItem(ACTIVE_SPACE_STORAGE_KEY, created.space)
        } catch {
          // ignore
        }
        return created
      } catch (err) {
        console.error("Failed to create thread:", err)
        return null
      }
    },
    [
      activeSpaceRef,
      currentThreadRef,
      detachCurrentStream,
      navigationRef,
      projects,
      selectedDocumentBanks,
      setActiveSpaceState,
      setCurrentThread,
      setIsLoading,
      setThreads,
      settings.activeModel,
      settings.activeProvider,
      settings.defaultWorkspace,
    ]
  )

  const createEphemeralThread = useCallback((): Thread => {
    navigationRef.current++
    setIsLoading(false)
    detachCurrentStream()
    const now = new Date().toISOString()
    const ephemeralThread: Thread = {
      id: `ephemeral-${uuidv4()}`,
      title: "New Thread",
      space: "chat",
      projectId: null,
      workspacePath: null,
      selectedBankIds: [],
      pinned: false,
      archived: false,
      ephemeral: true,
      model: settings.activeModel || null,
      provider: settings.activeProvider || null,
      activeAgentId: BUILTIN_AGENT_ID,
      lastEditedBranch: null,
      lastMessageAt: null,
      messages: [],
      createdAt: now,
      updatedAt: now,
    }
    setCurrentThread(ephemeralThread)
    currentThreadRef.current = ephemeralThread
    setSelectedDocumentBanksState([])
    return ephemeralThread
  }, [
    currentThreadRef,
    detachCurrentStream,
    navigationRef,
    setCurrentThread,
    setIsLoading,
    setSelectedDocumentBanksState,
    settings.activeModel,
    settings.activeProvider,
  ])
  return { createNewThread, createEphemeralThread }
}
