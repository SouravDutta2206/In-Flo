import type { ChatState } from "@/features/chat/use-chat-state"
import { useEffect } from "react"
import type { ThreadRunStatusSummary } from "@/shared/contracts/runs/status"
import type { Thread } from "@/shared/contracts/threads"
import { isActiveRunStatus } from "@/features/chat/streaming/run-status"

interface RunStatusFeedOptions extends Pick<
  ChatState,
  "currentThreadRef" | "setCurrentThread" | "attachedStreamRef" | "setThreadRuns"
> {
  attachToLiveRun: (threadId: string, runId: string) => Promise<void>
}

export function useRunStatusFeed({
  currentThreadRef,
  setCurrentThread,
  attachedStreamRef,
  attachToLiveRun,
  setThreadRuns,
}: RunStatusFeedOptions) {
  // Global SSE subscription for simultaneous multi-thread status badges & auto-reattach
  useEffect(() => {
    const es = new EventSource("/api/runs/status")

    const applyStatus = (summary: ThreadRunStatusSummary) => {
      setThreadRuns((prev) => {
        if (!isActiveRunStatus(summary.status) && summary.queuedCount === 0 && !summary.goal) {
          if (!(summary.threadId in prev)) return prev
          const copy = { ...prev }
          delete copy[summary.threadId]
          return copy
        }
        return { ...prev, [summary.threadId]: summary }
      })

      // Auto-attach if a background or auto-drained queued run starts on the currently viewed thread
      const viewed = currentThreadRef.current
      if (viewed && viewed.id === summary.threadId && summary.runId && isActiveRunStatus(summary.status)) {
        void attachToLiveRun(summary.threadId, summary.runId)
      }

      // Refresh thread if a background run settled while we weren't streaming it directly
      if (viewed && viewed.id === summary.threadId && !isActiveRunStatus(summary.status)) {
        if (!attachedStreamRef.current || attachedStreamRef.current.threadId !== summary.threadId) {
          void fetch(`/api/threads/${summary.threadId}`)
            .then((r) => (r.ok ? r.json() : null))
            .then((fresh) => {
              if (fresh && currentThreadRef.current?.id === summary.threadId) {
                if (!attachedStreamRef.current)
                  setCurrentThread((prev) => (prev === viewed ? (fresh as Thread) : prev))
              }
            })
            .catch(() => {})
        }
      }
    }

    es.onmessage = (ev) => {
      try {
        const msg = JSON.parse(ev.data) as
          | { type: "snapshot"; threads: ThreadRunStatusSummary[] }
          | { type: "update"; thread: ThreadRunStatusSummary }
        if (msg.type === "snapshot" && Array.isArray(msg.threads)) {
          const next: Record<string, ThreadRunStatusSummary> = {}
          for (const t of msg.threads) {
            if (isActiveRunStatus(t.status) || t.queuedCount > 0 || t.goal) {
              next[t.threadId] = t
            }
          }
          setThreadRuns(next)
          // Reattach on page reload if the initially viewed thread has an active run!
          const viewed = currentThreadRef.current
          if (viewed && next[viewed.id]?.runId && isActiveRunStatus(next[viewed.id].status)) {
            void attachToLiveRun(viewed.id, next[viewed.id].runId!)
          }
        } else if (msg.type === "update" && msg.thread) {
          applyStatus(msg.thread)
        }
      } catch {
        // ignore parse errors
      }
    }

    return () => {
      es.close()
    }
  }, [attachToLiveRun, attachedStreamRef, currentThreadRef, setCurrentThread, setThreadRuns])
}
