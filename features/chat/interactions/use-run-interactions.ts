import type { ChatState } from "@/features/chat/use-chat-state"
import { useCallback } from "react"
import { toast } from "sonner"
import type { ApprovalDecision } from "@/shared/contracts/agents/permissions"
import type { Thread } from "@/shared/contracts/threads"

type RunInteractionsOptions = Pick<
  ChatState,
  "navigationRef" | "threadRunsRef" | "currentThreadRef" | "activeRunIdRef" | "setCurrentThread"
>

export function useRunInteractions({
  navigationRef,
  threadRunsRef,
  currentThreadRef,
  activeRunIdRef,
  setCurrentThread,
}: RunInteractionsOptions) {
  const refreshCurrentThreadFromServer = useCallback(async () => {
    const navigation = navigationRef.current
    const cur = currentThreadRef.current
    if (!cur || cur.ephemeral) return
    try {
      const synced = await fetch(`/api/threads/${cur.id}`)
      if (synced.ok && currentThreadRef.current?.id === cur.id) {
        const fresh = (await synced.json()) as Thread
        if (navigation === navigationRef.current)
          setCurrentThread((previous) => (previous?.id === cur.id ? fresh : previous))
      }
    } catch {
      // ignore
    }
  }, [navigationRef, currentThreadRef, setCurrentThread])

  const submitApproval = useCallback(
    async (approvalId: string, decision: ApprovalDecision) => {
      const curId = currentThreadRef.current?.id
      const runId =
        (activeRunIdRef.current && activeRunIdRef.current !== "starting" ? activeRunIdRef.current : null) ||
        (curId ? threadRunsRef.current[curId]?.runId : null)
      if (!runId) {
        toast.error("This approval request is no longer active.")
        await refreshCurrentThreadFromServer()
        return
      }
      try {
        const res = await fetch(`/api/runs/${runId}/approve`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ approvalId, decision }),
        })
        if (!res.ok) {
          const data = await res.json().catch(() => ({}))
          toast.error(data.error || "Approval request expired or could not be submitted.")
          await refreshCurrentThreadFromServer()
        }
      } catch (err) {
        toast.error(err instanceof Error ? err.message : "Failed to submit approval.")
        await refreshCurrentThreadFromServer()
      }
    },
    [activeRunIdRef, currentThreadRef, refreshCurrentThreadFromServer, threadRunsRef]
  )

  const submitAnswers = useCallback(
    async (requestId: string, answers: string[]) => {
      const curId = currentThreadRef.current?.id
      const runId =
        (activeRunIdRef.current && activeRunIdRef.current !== "starting" ? activeRunIdRef.current : null) ||
        (curId ? threadRunsRef.current[curId]?.runId : null)
      if (!runId) {
        toast.error("This question is no longer active.")
        await refreshCurrentThreadFromServer()
        return
      }
      try {
        const res = await fetch(`/api/runs/${runId}/answer`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ requestId, answers }),
        })
        if (!res.ok) {
          const data = await res.json().catch(() => ({}))
          toast.error(data.error || "Question expired or could not be submitted.")
          await refreshCurrentThreadFromServer()
        }
      } catch (err) {
        toast.error(err instanceof Error ? err.message : "Failed to submit answers.")
        await refreshCurrentThreadFromServer()
      }
    },
    [activeRunIdRef, currentThreadRef, refreshCurrentThreadFromServer, threadRunsRef]
  )
  return { refreshCurrentThreadFromServer, submitApproval, submitAnswers }
}
