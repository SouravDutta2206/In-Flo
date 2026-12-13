import type { ChatState } from "@/features/chat/use-chat-state"
import { useCallback } from "react"
import type { Thread } from "@/shared/contracts/threads"

interface RunReconnectionOptions extends Pick<
  ChatState,
  | "currentThreadRef"
  | "setCurrentThread"
  | "attachedStreamRef"
  | "setAttachedRunId"
  | "setAttachedThreadId"
  | "attachToLiveRunRef"
> {
  detachCurrentStream: () => void
  consumeRunStream: (opts: {
    res: Response
    threadId: string
    isEphemeral: boolean
    initialAssistantId: string
    controller: AbortController
  }) => Promise<void>
}

export function useRunReconnection({
  currentThreadRef,
  setCurrentThread,
  attachedStreamRef,
  setAttachedRunId,
  setAttachedThreadId,
  attachToLiveRunRef,
  detachCurrentStream,
  consumeRunStream,
}: RunReconnectionOptions) {
  // Losslessly attach to a live background run on the currently viewed thread
  const attachToLiveRun = useCallback(
    async (threadId: string, runId: string) => {
      if (
        attachedStreamRef.current &&
        attachedStreamRef.current.threadId === threadId &&
        (attachedStreamRef.current.runId === null || attachedStreamRef.current.runId === runId)
      ) {
        return
      }
      detachCurrentStream()
      const controller = new AbortController()
      attachedStreamRef.current = { threadId, runId, controller }
      setAttachedRunId(runId)
      setAttachedThreadId(threadId)

      try {
        // Sync thread messages & queue strip first so auto-drained queued turns show their user message
        const initialQueue = currentThreadRef.current?.queuedMessages
        void fetch(`/api/threads/${threadId}`, { signal: controller.signal })
          .then((r) => (r.ok ? r.json() : null))
          .then((fresh: Thread | null) => {
            if (
              !fresh ||
              controller.signal.aborted ||
              attachedStreamRef.current?.controller !== controller ||
              currentThreadRef.current?.id !== threadId
            )
              return
            setCurrentThread((prev) => {
              if (!prev || prev.id !== threadId) return prev
              const prevMsgs = prev.messages || []
              const existingIds = new Set(prevMsgs.map((m) => m.id))
              const missingUsers = (fresh.messages || []).filter(
                (m) => m.role === "user" && !existingIds.has(m.id)
              )
              let nextMsgs = prevMsgs
              if (missingUsers.length > 0) {
                // Insert missing user messages BEFORE the live run's assistant message so order is preserved
                const runAssistantIdx = prevMsgs.findIndex((m) => m.role === "assistant" && m.runId === runId)
                nextMsgs =
                  runAssistantIdx >= 0
                    ? [
                        ...prevMsgs.slice(0, runAssistantIdx),
                        ...missingUsers,
                        ...prevMsgs.slice(runAssistantIdx),
                      ]
                    : [...prevMsgs, ...missingUsers]
              }
              return {
                ...prev,
                ...(prev.queuedMessages === initialQueue
                  ? { queuedMessages: fresh.queuedMessages || [], queueHeld: fresh.queueHeld }
                  : {}),
                messages: nextMsgs,
              }
            })
          })
          .catch(() => {})

        const res = await fetch(
          `/api/threads/${threadId}/runs/stream?runId=${encodeURIComponent(runId)}&afterSeq=0`,
          { signal: controller.signal }
        )
        if (!res.ok) {
          if (attachedStreamRef.current?.controller === controller) {
            detachCurrentStream()
          }
          // The run may have completed before the stream connected; fetch the settled thread.
          if (currentThreadRef.current?.id === threadId && !attachedStreamRef.current) {
            void fetch(`/api/threads/${threadId}`)
              .then((r) => (r.ok ? r.json() : null))
              .then((fresh: Thread | null) => {
                if (fresh && currentThreadRef.current?.id === threadId && !attachedStreamRef.current) {
                  setCurrentThread((prev) => (prev?.id === threadId ? fresh : prev))
                }
              })
              .catch(() => {})
          }
          return
        }
        const headerRunId = res.headers.get("x-inflo-run-id")
        if (headerRunId && attachedStreamRef.current?.controller === controller) {
          attachedStreamRef.current.runId = headerRunId
          setAttachedRunId(headerRunId)
        }

        await consumeRunStream({
          res,
          threadId,
          isEphemeral: false,
          initialAssistantId: "",
          controller,
        })
      } catch {
        if (attachedStreamRef.current?.controller === controller) {
          detachCurrentStream()
        }
      }
    },
    [
      attachedStreamRef,
      consumeRunStream,
      currentThreadRef,
      detachCurrentStream,
      setAttachedRunId,
      setAttachedThreadId,
      setCurrentThread,
    ]
  )
  attachToLiveRunRef.current = attachToLiveRun
  return { attachToLiveRun }
}
