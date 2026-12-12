import { reconcileQueue } from "./reconcile-queue"
import type { ChatState } from "@/features/chat/use-chat-state"
import { useCallback } from "react"
import { updateQueue, type QueueAction } from "./queue-api"
import { toast } from "sonner"

type MessageQueueOptions = Pick<
  ChatState,
  | "navigationRef"
  | "queuedSteersRef"
  | "currentThreadRef"
  | "activeRunIdRef"
  | "setCurrentThread"
  | "setQueuedSteers"
>

export function useMessageQueue({
  navigationRef,
  queuedSteersRef,
  currentThreadRef,
  activeRunIdRef,
  setCurrentThread,
  setQueuedSteers,
}: MessageQueueOptions) {
  const removeQueuedSteer = useCallback(
    async (steerId: string): Promise<string | null> => {
      const runId = activeRunIdRef.current
      const existing = queuedSteersRef.current.find((item) => item.id === steerId)
      if (!runId) {
        setQueuedSteers((prev) => prev.filter((item) => item.id !== steerId))
        return existing?.content ?? null
      }
      try {
        const res = await fetch(`/api/runs/${runId}/steer?steerId=${encodeURIComponent(steerId)}`, {
          method: "DELETE",
        })
        if (res.ok) {
          setQueuedSteers((prev) => prev.filter((item) => item.id !== steerId))
          return existing?.content ?? null
        }
        if (res.status === 404) {
          setQueuedSteers((prev) => prev.filter((item) => item.id !== steerId))
          return null
        }
      } catch {
        // ignore
      }
      return null
    },
    [activeRunIdRef, queuedSteersRef, setQueuedSteers]
  )

  const applyQueueAction = useCallback(
    async (action: QueueAction) => {
      const navigation = navigationRef.current
      const thread = currentThreadRef.current
      if (!thread || thread.ephemeral) return
      try {
        const snapshot = await updateQueue(thread.id, action)
        if (navigation !== navigationRef.current) return
        setCurrentThread((prev) => reconcileQueue(prev, thread, action, snapshot))
      } catch {
        toast.error("Could not update the message queue")
      }
    },
    [navigationRef, currentThreadRef, setCurrentThread]
  )

  const removeQueuedMessage = useCallback(
    (id: string) => applyQueueAction({ type: "remove", id }),
    [applyQueueAction]
  )
  const editQueuedMessage = useCallback(
    async (id: string, content: string) => {
      if (content.trim()) await applyQueueAction({ type: "edit", id, content })
    },
    [applyQueueAction]
  )
  const resumeQueue = useCallback(() => applyQueueAction({ type: "resume" }), [applyQueueAction])
  return { removeQueuedSteer, removeQueuedMessage, editQueuedMessage, resumeQueue }
}
