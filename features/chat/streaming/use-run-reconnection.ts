import { reconcileActiveAttachments } from "./thread-store"
import type { ChatState } from "@/features/chat/use-chat-state"
import { useCallback } from "react"
import type { AgentMessage } from "@/shared/contracts/chat/messages"
import type { Thread } from "@/shared/contracts/threads"

/**
 * Merges a freshly fetched thread snapshot into live client messages when attaching to `runId`.
 * Uses `freshMsgs` as the canonical order (replacing any stale optimistic client user UUIDs in-place)
 * while preserving live streamed assistant state for `runId` that may already have arrived.
 */
export function mergeReconnectedThreadMessages(
  prevMsgs: AgentMessage[],
  freshMsgs: AgentMessage[],
  runId: string
): AgentMessage[] {
  const liveRunAssistants = new Map<string, AgentMessage>()
  for (const m of prevMsgs) {
    if (m.role === "assistant" && m.runId === runId) {
      liveRunAssistants.set(m.id, m)
    }
  }

  const seenIds = new Set<string>()
  const merged = freshMsgs.map((m) => {
    seenIds.add(m.id)
    const live = liveRunAssistants.get(m.id)
    if (!live) return m
    const liveHasMore =
      live.content.length > m.content.length || (live.parts?.length ?? 0) > (m.parts?.length ?? 0)
    return liveHasMore ? live : m
  })

  for (const live of liveRunAssistants.values()) {
    if (!seenIds.has(live.id)) merged.push(live)
  }

  return merged
}

interface RunReconnectionOptions extends Pick<
  ChatState,
  | "navigationRef"
  | "currentThreadRef"
  | "attachmentReleases"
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
  navigationRef,
  currentThreadRef,
  attachmentReleases,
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
      const navigation = navigationRef.current
      detachCurrentStream()
      const controller = new AbortController()
      attachedStreamRef.current = { threadId, runId, controller }
      setAttachedRunId(runId)
      setAttachedThreadId(threadId)

      try {
        // Sync thread messages & queue strip first so auto-drained queued turns show their user message
        const initialQueue = currentThreadRef.current?.queuedMessages
        const initialActiveAttachments = currentThreadRef.current?.activeAttachments
        const read = attachmentReleases.beginRead(threadId)
        void fetch(`/api/threads/${threadId}`, { signal: controller.signal })
          .then((r) => (r.ok ? r.json() : null))
          .then((fresh: Thread | null) => {
            if (
              !fresh ||
              controller.signal.aborted ||
              navigation !== navigationRef.current ||
              attachedStreamRef.current?.controller !== controller ||
              currentThreadRef.current?.id !== threadId
            )
              return
            setCurrentThread((prev) => {
              if (!prev || prev.id !== threadId) return prev
              const nextMsgs = mergeReconnectedThreadMessages(
                prev.messages || [],
                fresh.messages || [],
                runId
              )
              return {
                ...prev,
                activeAttachments: reconcileActiveAttachments(
                  initialActiveAttachments,
                  prev.activeAttachments,
                  fresh.activeAttachments,
                  read.ids
                ),
                ...(prev.queuedMessages === initialQueue
                  ? { queuedMessages: fresh.queuedMessages || [], queueHeld: fresh.queueHeld }
                  : {}),
                messages: nextMsgs,
              }
            })
          })
          .catch(() => {})
          .finally(read.finish)

        const res = await fetch(
          `/api/threads/${threadId}/runs/stream?runId=${encodeURIComponent(runId)}&afterSeq=0`,
          { signal: controller.signal }
        )
        if (!res.ok) {
          if (attachedStreamRef.current?.controller === controller) {
            detachCurrentStream()
          }
          // The run may have completed before the stream connected; fetch the settled thread.
          if (
            navigation === navigationRef.current &&
            currentThreadRef.current?.id === threadId &&
            !attachedStreamRef.current
          ) {
            const settledRead = attachmentReleases.beginRead(threadId)
            const settledInitial = currentThreadRef.current.activeAttachments
            void fetch(`/api/threads/${threadId}`)
              .then((r) => (r.ok ? r.json() : null))
              .then((fresh: Thread | null) => {
                if (
                  fresh &&
                  navigation === navigationRef.current &&
                  currentThreadRef.current?.id === threadId &&
                  !attachedStreamRef.current
                ) {
                  setCurrentThread((prev) =>
                    prev?.id === threadId
                      ? {
                          ...fresh,
                          activeAttachments: reconcileActiveAttachments(
                            settledInitial,
                            prev.activeAttachments,
                            fresh.activeAttachments,
                            settledRead.ids
                          ),
                          ...(prev.queuedMessages !== initialQueue
                            ? { queuedMessages: prev.queuedMessages, queueHeld: prev.queueHeld }
                            : {}),
                        }
                      : prev
                  )
                }
              })
              .catch(() => {})
              .finally(settledRead.finish)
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
      navigationRef,
      attachmentReleases,
      setAttachedRunId,
      setAttachedThreadId,
      setCurrentThread,
    ]
  )
  attachToLiveRunRef.current = attachToLiveRun
  return { attachToLiveRun }
}
