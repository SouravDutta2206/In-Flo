import type { ChatState } from "@/features/chat/use-chat-state"
import { useCallback } from "react"
import { toast } from "sonner"
import { useRightPanelStore } from "@/features/workspace/panel/right-panel-store"
import type { Project } from "@/shared/contracts/projects"
import type { Thread } from "@/shared/contracts/threads"

interface ThreadActionsOptions extends Pick<
  ChatState,
  | "currentThreadRef"
  | "activeSpaceRef"
  | "threadsRef"
  | "setCurrentThread"
  | "setSelectedDocumentBanksState"
  | "setThreads"
> {
  detachCurrentStream: () => void
  updatePreferences: import("@/features/chat/chat-contract").ChatContextType["updatePreferences"]
  selectThread: (id: string) => Promise<Thread | null>
  addProject: (
    rootPath: string,
    name?: string,
    options?: { createIfMissing?: boolean }
  ) => Promise<Project | null>
}

export function useThreadActions({
  currentThreadRef,
  activeSpaceRef,
  threadsRef,
  setCurrentThread,
  setSelectedDocumentBanksState,
  setThreads,
  detachCurrentStream,
  updatePreferences,
  selectThread,
  addProject,
}: ThreadActionsOptions) {
  const renameThreadById = useCallback(
    async (id: string, title: string) => {
      const trimmed = title.trim()
      if (!trimmed) return
      try {
        const res = await fetch(`/api/threads/${id}`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ title: trimmed }),
        })
        if (!res.ok) return
        setThreads((prev) => prev.map((t) => (t.id === id ? { ...t, title: trimmed } : t)))
        setCurrentThread((prev) => (prev && prev.id === id ? { ...prev, title: trimmed } : prev))
      } catch (err) {
        console.error("Failed to rename thread:", err)
      }
    },
    [setCurrentThread, setThreads]
  )

  const togglePinThreadById = useCallback(
    async (id: string) => {
      const target = threadsRef.current.find((t) => t.id === id)
      if (!target) return
      const nextPinned = !target.pinned
      try {
        const res = await fetch(`/api/threads/${id}`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ pinned: nextPinned }),
        })
        if (!res.ok) return
        setThreads((prev) =>
          prev
            .map((t) => (t.id === id ? { ...t, pinned: nextPinned } : t))
            .sort((a, b) => {
              if (a.pinned !== b.pinned) return Number(b.pinned) - Number(a.pinned)
              return new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime()
            })
        )
        setCurrentThread((prev) => (prev && prev.id === id ? { ...prev, pinned: nextPinned } : prev))
      } catch (err) {
        console.error("Failed to pin thread:", err)
      }
    },
    [setCurrentThread, setThreads, threadsRef]
  )

  const unsettleThreadById = useCallback(
    async (id: string) => {
      try {
        const response = await fetch(`/api/threads/${id}`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ archived: false }),
        })
        if (!response.ok) throw new Error("Restore failed")
        setThreads((prev) => prev.map((t) => (t.id === id ? { ...t, archived: false } : t)))
        setCurrentThread((prev) => (prev && prev.id === id ? { ...prev, archived: false } : prev))
      } catch (err) {
        toast.error("Could not restore the thread")
        console.error("Failed to unsettle thread:", err)
      }
    },
    [setCurrentThread, setThreads]
  )

  const settleThreadById = useCallback(
    async (id: string) => {
      const target = threadsRef.current.find((t) => t.id === id)
      try {
        const response = await fetch(`/api/threads/${id}`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ archived: true, pinned: false }),
        })
        if (!response.ok) throw new Error("Archive failed")
        const shouldSwitch = currentThreadRef.current?.id === id
        const nextActive = shouldSwitch
          ? threadsRef.current.find((t) => t.id !== id && !t.archived && t.space === activeSpaceRef.current)
          : undefined

        setThreads((prev) => prev.map((t) => (t.id === id ? { ...t, archived: true, pinned: false } : t)))

        if (shouldSwitch) {
          if (nextActive) {
            void selectThread(nextActive.id)
          } else {
            detachCurrentStream()
            setCurrentThread(null)
            setSelectedDocumentBanksState([])
          }
        }

        toast(target ? `Settled "${target.title}"` : "Thread settled", {
          action: {
            label: "Undo",
            onClick: () => {
              void unsettleThreadById(id)
            },
          },
        })
      } catch (err) {
        toast.error("Could not settle the thread")
        console.error("Failed to settle thread:", err)
      }
    },
    [
      activeSpaceRef,
      currentThreadRef,
      detachCurrentStream,
      selectThread,
      setCurrentThread,
      setSelectedDocumentBanksState,
      setThreads,
      threadsRef,
      unsettleThreadById,
    ]
  )

  const deleteThreadById = useCallback(
    async (id: string) => {
      try {
        const res = await fetch(`/api/threads/${id}`, { method: "DELETE" })
        if (!res.ok && res.status !== 404) throw new Error(`Delete returned ${res.status}`)
        useRightPanelStore.getState().removeThreadPanel(id)
        const shouldSwitch = currentThreadRef.current?.id === id
        const nextInSpace = shouldSwitch
          ? threadsRef.current.find((t) => t.id !== id && t.space === activeSpaceRef.current && !t.archived)
          : undefined

        setThreads((prev) => prev.filter((t) => t.id !== id))

        if (shouldSwitch) {
          if (nextInSpace) {
            void selectThread(nextInSpace.id)
          } else {
            detachCurrentStream()
            setCurrentThread(null)
            setSelectedDocumentBanksState([])
          }
        }
      } catch (err) {
        console.error("Failed to delete thread:", err)
        toast.error("Failed to delete the conversation")
      }
    },
    [
      activeSpaceRef,
      currentThreadRef,
      detachCurrentStream,
      selectThread,
      setCurrentThread,
      setSelectedDocumentBanksState,
      setThreads,
      threadsRef,
    ]
  )

  const deleteCurrentThread = useCallback(async () => {
    const cur = currentThreadRef.current
    if (!cur) return
    if (cur.ephemeral) {
      useRightPanelStore.getState().removeThreadPanel(cur.id)
      const nextInSpace = threadsRef.current.find((t) => t.space === activeSpaceRef.current && !t.archived)
      if (nextInSpace) {
        await selectThread(nextInSpace.id)
      } else {
        detachCurrentStream()
        setCurrentThread(null)
        setSelectedDocumentBanksState([])
      }
      return
    }
    await deleteThreadById(cur.id)
  }, [
    activeSpaceRef,
    currentThreadRef,
    deleteThreadById,
    detachCurrentStream,
    selectThread,
    setCurrentThread,
    setSelectedDocumentBanksState,
    threadsRef,
  ])

  const updateThreadWorkspace = useCallback(
    async (workspacePath: string) => {
      const cur = currentThreadRef.current
      const proj = await addProject(workspacePath)
      if (!proj) return
      await updatePreferences({ defaultWorkspace: proj.rootPath })
      if (!cur || cur.ephemeral) return
      const res = await fetch(`/api/threads/${cur.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          workspacePath: proj.rootPath,
          projectId: proj.id,
        }),
      }).catch(() => null)
      if (res?.ok) {
        const updated = (await res.json()) as Thread
        setCurrentThread((prev) =>
          prev?.id === cur.id
            ? { ...prev, workspacePath: updated.workspacePath, projectId: updated.projectId }
            : prev
        )
        setThreads((prev) =>
          prev.map((t) =>
            t.id === updated.id
              ? { ...t, workspacePath: updated.workspacePath, projectId: updated.projectId }
              : t
          )
        )
      } else toast.error("Could not update the thread workspace")
    },
    [addProject, currentThreadRef, setCurrentThread, setThreads, updatePreferences]
  )
  return {
    unsettleThreadById,
    deleteThreadById,
    renameThreadById,
    togglePinThreadById,
    settleThreadById,
    deleteCurrentThread,
    updateThreadWorkspace,
  }
}
