import type { ChatState } from "@/features/chat/use-chat-state"
import { useCallback, useEffect } from "react"
import { ACTIVE_SPACE_STORAGE_KEY } from "@/features/chat/chat-defaults"

type StreamLifecycleOptions = Pick<
  ChatState,
  | "setCurrentThread"
  | "currentThreadRef"
  | "isRunSteerableRef"
  | "setIsRunSteerable"
  | "sentFileIdsInRunRef"
  | "activeSpaceRef"
  | "attachedStreamRef"
  | "setAttachedRunId"
  | "setAttachedThreadId"
  | "setLiveStartupStatus"
  | "setQueuedSteers"
  | "setActiveSpaceState"
>

export function useStreamLifecycle({
  setCurrentThread,
  currentThreadRef,
  isRunSteerableRef,
  setIsRunSteerable,
  sentFileIdsInRunRef,
  activeSpaceRef,
  attachedStreamRef,
  setAttachedRunId,
  setAttachedThreadId,
  setLiveStartupStatus,
  setQueuedSteers,
  setActiveSpaceState,
}: StreamLifecycleOptions) {
  // Detach only the client SSE reader (NEVER cancels the server-side background run)
  const detachCurrentStream = useCallback(() => {
    if (attachedStreamRef.current) {
      setCurrentThread(currentThreadRef.current)
      attachedStreamRef.current.controller.abort()
      attachedStreamRef.current = null
    }
    isRunSteerableRef.current = false
    setIsRunSteerable(false)
    sentFileIdsInRunRef.current.clear()
    setAttachedRunId(null)
    setAttachedThreadId(null)
    setLiveStartupStatus(null)
    setQueuedSteers([])
  }, [
    setCurrentThread,
    currentThreadRef,
    isRunSteerableRef,
    setIsRunSteerable,
    sentFileIdsInRunRef,
    attachedStreamRef,
    setAttachedRunId,
    setAttachedThreadId,
    setLiveStartupStatus,
    setQueuedSteers,
  ])

  useEffect(() => {
    const streams = attachedStreamRef
    return () => streams.current?.controller.abort()
  }, [attachedStreamRef])

  // Load initial active space from localStorage
  useEffect(() => {
    try {
      const saved = window.localStorage.getItem(ACTIVE_SPACE_STORAGE_KEY)
      if (saved === "chat" || saved === "code") {
        setActiveSpaceState(saved)
        activeSpaceRef.current = saved
      }
    } catch {
      // ignore storage errors
    }
  }, [activeSpaceRef, setActiveSpaceState])
  return { detachCurrentStream }
}
