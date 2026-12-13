import { createStore } from "zustand/vanilla"
import type { Thread } from "@/shared/contracts/threads"
import type { AgentMessage } from "@/shared/contracts/chat/messages"

type ThreadUpdate = Thread | null | ((prev: Thread | null) => Thread | null)

// The timeline observes live output. The provider only needs a new snapshot
// when metadata, turn boundaries or interactive parts change.
export function createThreadStore() {
  const store = createStore<{ live: Thread | null; snapshot: Thread | null }>(() => ({
    live: null,
    snapshot: null,
  }))
  const currentThreadRef = {
    get current() {
      return store.getState().live
    },
  }
  function setCurrentThread(update: ThreadUpdate) {
    const { live, snapshot } = store.getState()
    const next = typeof update === "function" ? update(live) : update
    if (next !== live || next !== snapshot) store.setState({ live: next, snapshot: next })
  }
  function updateLiveThread(update: (prev: Thread | null) => Thread | null) {
    const { live } = store.getState()
    const next = update(live)
    if (next === live) return
    if (!store.getState().snapshot?.messages?.length && next?.messages?.length) setCurrentThread(next)
    else store.setState({ live: next })
  }
  // Preserve every event synchronously, but paint bursts at most once per frame.
  function subscribeTimeline(notify: () => void) {
    let frame: number | undefined
    const unsubscribe = store.subscribe((state, prev) => {
      if (state.snapshot !== prev.snapshot) {
        if (frame !== undefined) cancelAnimationFrame(frame)
        frame = undefined
        notify()
      } else if (frame === undefined) {
        frame = requestAnimationFrame(() => {
          frame = undefined
          notify()
        })
      }
    })
    return () => {
      unsubscribe()
      if (frame !== undefined) cancelAnimationFrame(frame)
    }
  }
  const timeline = {
    getState: store.getState,
    getInitialState: store.getInitialState,
    subscribe: subscribeTimeline,
  }
  return { store, timeline, currentThreadRef, setCurrentThread, updateLiveThread }
}

export function updateAssistantMessage(
  thread: Thread | null,
  threadId: string,
  messageId: string,
  update: (message: AgentMessage) => AgentMessage
) {
  if (!thread || thread.id !== threadId || !messageId) return thread
  const messages = thread.messages ?? []
  const last = messages.length - 1
  const index = messages[last]?.id === messageId ? last : messages.findIndex((m) => m.id === messageId)
  const next = messages.slice()
  if (index < 0) {
    next.push(
      update({
        id: messageId,
        threadId,
        role: "assistant",
        content: "",
        parts: [],
        createdAt: new Date().toISOString(),
      })
    )
  } else {
    next[index] = update(messages[index])
  }
  return { ...thread, messages: next }
}
