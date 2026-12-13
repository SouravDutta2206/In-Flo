import test from "node:test"
import assert from "node:assert/strict"
import { createThreadStore, updateAssistantMessage } from "../thread-store"
import { reduceAssistantEvent } from "../event-reducer"
import type { Thread } from "@/shared/contracts/threads"

const thread: Thread = {
  id: "t",
  title: "Test",
  space: "chat",
  projectId: null,
  workspacePath: null,
  selectedBankIds: [],
  pinned: false,
  archived: false,
  createdAt: "",
  updatedAt: "",
  messages: [{ id: "a", threadId: "t", role: "assistant", content: "", parts: [], createdAt: "" }],
}

const append = (delta: string) => (prev: Thread | null) =>
  updateAssistantMessage(prev, "t", "a", (m) => reduceAssistantEvent(m, { type: "text_delta", delta }))

test("live output stays out of provider snapshots and survives concurrent metadata updates", () => {
  const { store, setCurrentThread, updateLiveThread, currentThreadRef } = createThreadStore()
  setCurrentThread(thread)
  let snapshots = 0
  store.subscribe((next, prev) => {
    if (next.snapshot !== prev.snapshot) snapshots++
  })
  for (let i = 0; i < 100; i++) updateLiveThread(append("x"))
  assert.equal(snapshots, 0)
  assert.equal(store.getState().snapshot, thread)
  assert.equal(currentThreadRef.current?.messages?.[0].content, "x".repeat(100))
  setCurrentThread((prev) => prev && { ...prev, title: "Renamed" })
  assert.equal(snapshots, 1)
  assert.equal(store.getState().snapshot?.messages?.[0].content, "x".repeat(100))
  assert.equal(thread.messages?.[0].content, "")
  updateLiveThread(append("!"))
  setCurrentThread(currentThreadRef.current)
  assert.equal(store.getState().snapshot?.messages?.[0].content, "x".repeat(100) + "!")
  setCurrentThread({ ...thread, id: "other", messages: [] })
  updateLiveThread(append("stale"))
  assert.deepEqual(currentThreadRef.current?.messages, [])
})

test("timeline batches live notifications and cancels pending frames on completion and unsubscribe", () => {
  const frames = new Map<number, FrameRequestCallback>()
  let id = 0
  const originalRequest = globalThis.requestAnimationFrame
  const originalCancel = globalThis.cancelAnimationFrame
  globalThis.requestAnimationFrame = (cb) => {
    frames.set(++id, cb)
    return id
  }
  globalThis.cancelAnimationFrame = (key) => {
    frames.delete(key)
  }
  try {
    const { timeline, setCurrentThread, updateLiveThread, currentThreadRef } = createThreadStore()
    setCurrentThread(thread)
    let notifications = 0
    const unsubscribe = timeline.subscribe(() => {
      notifications++
    })
    updateLiveThread(append("one"))
    updateLiveThread(append(" two"))
    assert.equal(frames.size, 1)
    assert.equal(notifications, 0)
    frames.get(id)!(0)
    frames.clear()
    assert.equal(notifications, 1)
    updateLiveThread(append(" three"))
    setCurrentThread(currentThreadRef.current)
    assert.equal(frames.size, 0)
    assert.equal(notifications, 2)
    assert.equal(timeline.getState().snapshot?.messages?.[0].content, "one two three")
    updateLiveThread(append(" four"))
    unsubscribe()
    assert.equal(frames.size, 0)
  } finally {
    globalThis.requestAnimationFrame = originalRequest
    globalThis.cancelAnimationFrame = originalCancel
  }
})
