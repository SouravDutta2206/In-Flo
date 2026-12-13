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

function patchThread(id: string, body: Record<string, unknown>) {
  return fetch(`/api/threads/${id}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  })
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
  const applyThreadPatch = useCallback(
    (id: string, patch: Partial<Thread>) => {
      setThreads((prev) => prev.map((t) => (t.id === id ? { ...t, ...patch } : t)))
      setCurrentThread((prev) => (prev && prev.id === id ? { ...prev, ...patch } : prev))
    },
    [setCurrentThread, setThreads]
  )

  const switchToNextActiveThread = useCallback(
    async (excludeId?: string) => {
      const next = threadsRef.current.find(
        (t) => t.id !== excludeId && !t.archived && t.space === activeSpaceRef.current
      )
      if (next) {
        await selectThread(next.id)
      } else {
        detachCurrentStream()
        setCurrentThread(null)
        setSelectedDocumentBanksState([])
      }
    },
    [
      activeSpaceRef,
      detachCurrentStream,
      selectThread,
      setCurrentThread,
      setSelectedDocumentBanksState,
      threadsRef,
    ]
  )

  const renameThreadById = useCallback(
    async (id: string, title: string) => {
      const trimmed = title.trim()
      if (!trimmed) return
      try {
        const res = await patchThread(id, { title: trimmed })
        if (res.ok) applyThreadPatch(id, { title: trimmed })
      } catch (err) {
        console.error("Failed to rename thread:", err)
      }
    },
    [applyThreadPatch]
  )

  const togglePinThreadById = useCallback(
    async (id: string) => {
      const target = threadsRef.current.find((t) => t.id === id)
      if (!target) return
      const nextPinned = !target.pinned
      try {
        const res = await patchThread(id, { pinned: nextPinned })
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
        const response = await patchThread(id, { archived: false })
        if (!response.ok) throw new Error("Restore failed")
        applyThreadPatch(id, { archived: false })
      } catch (err) {
        toast.error("Could not restore the thread")
        console.error("Failed to unsettle thread:", err)
      }
    },
    [applyThreadPatch]
  )

  const settleThreadById = useCallback(
    async (id: string) => {
      const target = threadsRef.current.find((t) => t.id === id)
      try {
        const response = await patchThread(id, { archived: true, pinned: false })
        if (!response.ok) throw new Error("Archive failed")
        const shouldSwitch = currentThreadRef.current?.id === id
        setThreads((prev) => prev.map((t) => (t.id === id ? { ...t, archived: true, pinned: false } : t)))
        if (shouldSwitch) void switchToNextActiveThread(id)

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
    [currentThreadRef, setThreads, switchToNextActiveThread, threadsRef, unsettleThreadById]
  )

  const deleteThreadById = useCallback(
    async (id: string) => {
      try {
        const res = await fetch(`/api/threads/${id}`, { method: "DELETE" })
        if (!res.ok && res.status !== 404) throw new Error(`Delete returned ${res.status}`)
        useRightPanelStore.getState().removeThreadPanel(id)
        const shouldSwitch = currentThreadRef.current?.id === id
        setThreads((prev) => prev.filter((t) => t.id !== id))
        if (shouldSwitch) void switchToNextActiveThread(id)
      } catch (err) {
        console.error("Failed to delete thread:", err)
        toast.error("Failed to delete the conversation")
      }
    },
    [currentThreadRef, setThreads, switchToNextActiveThread]
  )

  const deleteCurrentThread = useCallback(async () => {
    const cur = currentThreadRef.current
    if (!cur) return
    if (cur.ephemeral) {
      useRightPanelStore.getState().removeThreadPanel(cur.id)
      await switchToNextActiveThread()
      return
    }
    await deleteThreadById(cur.id)
  }, [currentThreadRef, deleteThreadById, switchToNextActiveThread])

  const updateThreadWorkspace = useCallback(
    async (workspacePath: string) => {
      const cur = currentThreadRef.current
      const proj = await addProject(workspacePath)
      if (!proj) return
      await updatePreferences({ defaultWorkspace: proj.rootPath })
      if (!cur || cur.ephemeral) return
      const res = await patchThread(cur.id, {
        workspacePath: proj.rootPath,
        projectId: proj.id,
      }).catch(() => null)
      if (res?.ok) {
        const updated = (await res.json()) as Thread
        applyThreadPatch(updated.id, { workspacePath: updated.workspacePath, projectId: updated.projectId })
      } else toast.error("Could not update the thread workspace")
    },
    [addProject, applyThreadPatch, currentThreadRef, updatePreferences]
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
