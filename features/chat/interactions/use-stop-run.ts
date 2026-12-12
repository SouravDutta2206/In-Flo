import type { ChatState } from "@/features/chat/use-chat-state"
import { useCallback } from "react"

interface StopRunOptions extends Pick<
  ChatState,
  "threadRunsRef" | "currentThreadRef" | "activeRunIdRef" | "setThreadRuns"
> {
  detachCurrentStream: () => void
}

export function useStopRun({
  threadRunsRef,
  currentThreadRef,
  activeRunIdRef,
  detachCurrentStream,
  setThreadRuns,
}: StopRunOptions) {
  const stopRun = useCallback(async () => {
    const curThreadId = currentThreadRef.current?.id
    const rawRunId =
      (activeRunIdRef.current && activeRunIdRef.current !== "starting" ? activeRunIdRef.current : null) ||
      (curThreadId ? threadRunsRef.current[curThreadId]?.runId : null)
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
    if (rawRunId || curThreadId) {
      await fetch(`/api/runs/${encodeURIComponent(cancelTarget)}/cancel`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ threadId: curThreadId || undefined }),
      }).catch(() => {})
    }
  }, [activeRunIdRef, currentThreadRef, detachCurrentStream, setThreadRuns, threadRunsRef])
  return { stopRun }
}
