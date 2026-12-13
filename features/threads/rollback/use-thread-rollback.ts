import type { ChatState } from "@/features/chat/use-chat-state"
import { useCallback } from "react"
import { toast } from "sonner"
import { useRightPanelStore } from "@/features/workspace/panel/right-panel-store"
import type { Thread } from "@/shared/contracts/threads"

interface ThreadRollbackOptions extends Pick<
  ChatState,
  "navigationRef" | "currentThreadRef" | "setCurrentThread"
> {
  loadProjects: () => Promise<void>
}

export function useThreadRollback({
  navigationRef,
  currentThreadRef,
  setCurrentThread,
  loadProjects,
}: ThreadRollbackOptions) {
  const rollbackToTurn = useCallback(
    async (targetRunOrdinal: number): Promise<boolean> => {
      const navigation = navigationRef.current
      const cur = currentThreadRef.current
      if (!cur || cur.ephemeral) return false
      try {
        const res = await fetch(`/api/threads/${cur.id}/rollback`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ targetRunOrdinal }),
        })
        const data = await res.json().catch(() => ({}))
        if (!res.ok) {
          toast.error(data.error || "Failed to revert to checkpoint")
          return false
        }
        if (data.thread && navigation === navigationRef.current && currentThreadRef.current?.id === cur.id) {
          setCurrentThread(data.thread as Thread)
        }
        useRightPanelStore.getState().bumpRefreshTick()
        void loadProjects()
        toast.success(
          targetRunOrdinal === 0
            ? "Reverted workspace to before Turn 1"
            : `Reverted workspace and thread to Turn ${targetRunOrdinal}`
        )
        return true
      } catch (err) {
        toast.error(err instanceof Error ? err.message : "Failed to revert to checkpoint")
        return false
      }
    },
    [navigationRef, currentThreadRef, loadProjects, setCurrentThread]
  )
  return { rollbackToTurn }
}
