import type { ChatState } from "@/features/chat/use-chat-state"
import { useCallback } from "react"
import { toast } from "sonner"
import type { ApprovalDecision } from "@/shared/contracts/agents/configuration"
import type { Thread } from "@/shared/contracts/threads"

interface RunInteractionsOptions extends Pick<
  ChatState,
  | "navigationRef"
  | "threadRunsRef"
  | "currentThreadRef"
  | "activeRunIdRef"
  | "setCurrentThread"
  | "setThreadRuns"
> {
  detachCurrentStream: () => void
}

export function useRunInteractions({
  navigationRef,
  threadRunsRef,
  currentThreadRef,
  activeRunIdRef,
  setCurrentThread,
  setThreadRuns,
  detachCurrentStream,
}: RunInteractionsOptions) {
  const resolveActiveRunId = useCallback(() => {
    const curId = currentThreadRef.current?.id
    const runId =
      (activeRunIdRef.current && activeRunIdRef.current !== "starting" ? activeRunIdRef.current : null) ||
      (curId ? threadRunsRef.current[curId]?.runId : null)
    return { curId, runId }
  }, [activeRunIdRef, currentThreadRef, threadRunsRef])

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

  const postRunInteraction = useCallback(
    async (
      endpoint: string,
      payload: Record<string, unknown>,
      messages: { inactive: string; expired: string; failed: string }
    ) => {
      const { runId } = resolveActiveRunId()
      if (!runId) {
        toast.error(messages.inactive)
        await refreshCurrentThreadFromServer()
        return
      }
      try {
        const res = await fetch(`/api/runs/${runId}/${endpoint}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        })
        if (!res.ok) {
          const data = await res.json().catch(() => ({}))
          toast.error(data.error || messages.expired)
          await refreshCurrentThreadFromServer()
        }
      } catch (err) {
        toast.error(err instanceof Error ? err.message : messages.failed)
        await refreshCurrentThreadFromServer()
      }
    },
    [refreshCurrentThreadFromServer, resolveActiveRunId]
  )

  const submitApproval = useCallback(
    (approvalId: string, decision: ApprovalDecision) =>
      postRunInteraction(
        "approve",
        { approvalId, decision },
        {
          inactive: "This approval request is no longer active.",
          expired: "Approval request expired or could not be submitted.",
          failed: "Failed to submit approval.",
        }
      ),
    [postRunInteraction]
  )

  const submitAnswers = useCallback(
    (requestId: string, answers: string[]) =>
      postRunInteraction(
        "answer",
        { requestId, answers },
        {
          inactive: "This question is no longer active.",
          expired: "Question expired or could not be submitted.",
          failed: "Failed to submit answers.",
        }
      ),
    [postRunInteraction]
  )

  const stopRun = useCallback(async () => {
    const originNavigation = navigationRef.current
    const { curId: curThreadId, runId: rawRunId } = resolveActiveRunId()
    const cancelTarget = rawRunId || "starting"
    if (curThreadId) {
      setThreadRuns((prev) => {
        if (!(curThreadId in prev)) return prev
        const copy = { ...prev }
        delete copy[curThreadId]
        return copy
      })
    }
    detachCurrentStream()
    if (!rawRunId && !curThreadId) return
    try {
      const res = await fetch(`/api/runs/${encodeURIComponent(cancelTarget)}/cancel`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ threadId: curThreadId || undefined }),
      })
      if (!res.ok) throw new Error(`Cancel failed (${res.status})`)
    } catch {
      toast.error("Could not stop the active run")
      if (originNavigation === navigationRef.current && currentThreadRef.current?.id === curThreadId) {
        await refreshCurrentThreadFromServer()
      }
    }
  }, [
    currentThreadRef,
    detachCurrentStream,
    navigationRef,
    refreshCurrentThreadFromServer,
    resolveActiveRunId,
    setThreadRuns,
  ])

  return { refreshCurrentThreadFromServer, submitApproval, submitAnswers, stopRun }
}
