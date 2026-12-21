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

// A release can finish before an older GET. Keep it visible to just the reads it overlaps.
export function createAttachmentReleaseTracker() {
  const pending = new Map<string, Set<string>>()
  const reads = new Set<{ threadId: string; ids: Set<string> }>()
  return {
    beginRead(threadId: string) {
      const read = { threadId, ids: new Set(pending.get(threadId)) }
      reads.add(read)
      return {
        ids: read.ids,
        finish: () => {
          reads.delete(read)
        },
      }
    },
    beginRelease(threadId: string, fileId: string) {
      const ids = pending.get(threadId) ?? new Set<string>()
      ids.add(fileId)
      pending.set(threadId, ids)
      for (const read of reads) if (read.threadId === threadId) read.ids.add(fileId)
      return (success: boolean) => {
        ids.delete(fileId)
        if (!ids.size) pending.delete(threadId)
        if (!success) {
          for (const read of reads) if (read.threadId === threadId) read.ids.delete(fileId)
        }
      }
    },
    isPending: (threadId: string, fileId: string) => pending.get(threadId)?.has(fileId),
  }
}

// Prefer server metadata and ordering, retaining only additions made during this GET.
export function reconcileActiveAttachments(
  initial: Thread["activeAttachments"],
  current: Thread["activeAttachments"],
  fresh: Thread["activeAttachments"],
  released?: ReadonlySet<string>
) {
  const previous = new Set(initial?.map((file) => file.id))
  const merged = new Map(fresh?.map((file) => [file.id, file]))
  for (const file of current ?? []) {
    if (!previous.has(file.id) && !merged.has(file.id)) merged.set(file.id, file)
  }
  for (const id of released ?? []) merged.delete(id)
  return [...merged.values()]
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
