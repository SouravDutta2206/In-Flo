import { reconcileQueue } from "../../queue/reconcile-queue"
import test from "node:test"
import assert from "node:assert/strict"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { useChatState } from "../../use-chat-state"
import { useActiveRun } from "../../streaming/use-active-run"
import { useStreamLifecycle } from "../../streaming/use-stream-lifecycle"
import { useSendMessage } from "../use-send-message"
import type { Thread } from "@/shared/contracts/threads"
import type { DispatchResponse } from "@/shared/contracts/runs/dispatch"
import { appendOptimistic, optimisticMessages, reconcileDispatch } from "../optimistic-message"
import { buildMessageRequest } from "../build-message-request"
import { DEFAULT_SETTINGS } from "../../chat-defaults"

const thread: Thread = {
  id: "t",
  title: "New Chat",
  space: "chat",
  projectId: null,
  workspacePath: null,
  selectedBankIds: [],
  pinned: false,
  archived: false,
  createdAt: "",
  updatedAt: "",
}
const result: DispatchResponse = {
  status: "queued",
  queuedCount: 1,
  queuedTurn: { id: "q", threadId: "t", content: "first", files: [], position: 1, createdAt: "" },
}

test("queue acknowledgements tolerate stream replay and preserve later edits", () => {
  const queued = reconcileDispatch(thread, result, thread)
  assert.deepEqual(queued.queuedMessages, [result.queuedTurn])
  const edited = { ...queued, queuedMessages: [{ ...result.queuedTurn, content: "edited" }] }
  assert.equal(reconcileDispatch(edited, result, thread), edited)
  const other = { ...thread, id: "other" }
  assert.equal(reconcileDispatch(other, result, other), other)
})
test("a queued response removes only its own optimistic message pair", () => {
  const pair = optimisticMessages("t", "builtin", "first", "reply", "ollama")
  const pending = appendOptimistic(thread, pair)
  const next = optimisticMessages("t", "builtin", "second", "second-reply", "ollama")
  const resolved = reconcileDispatch(appendOptimistic(pending, next), result, thread, pair)
  assert.deepEqual(resolved.messages, next)
  assert.equal(resolved.queuedMessages?.length, 1)
  assert.equal(pending.messages?.length, 2)
})
test("dispatch limits history to ephemeral conversations and excludes banks from code runs", () => {
  const options: Parameters<typeof buildMessageRequest>[0] = {
    targetThread: thread,
    agentId: "builtin",
    trimmed: "hello",
    settings: DEFAULT_SETTINGS,
    files: [],
    agentConfigOverrides: {},
    liveConfigOptions: [],
    webSearch: false,
    useDeepResearch: false,
    enabledToolGroups: ["web"],
    approvalPolicy: "ask",
    selectedDocumentBanks: [{ id: "b", name: "Bank" }],
  }
  assert.equal(buildMessageRequest(options).history, undefined)
  assert.deepEqual(
    buildMessageRequest({ ...options, targetThread: { ...thread, ephemeral: true } }).history,
    []
  )
  const code = buildMessageRequest({
    ...options,
    targetThread: { ...thread, space: "code", workspacePath: "/work" },
  })
  assert.deepEqual(code.documentBanks, [])
  assert.equal(code.workspacePath, "/work")
  assert.equal(code.webSearch, true)
})

test("out-of-order acknowledgements keep the server queue order", () => {
  const second = { ...result.queuedTurn, id: "q2", position: 2 }
  const submitted = { ...thread, queuedMessages: [] }
  const later = reconcileDispatch(submitted, { ...result, queuedTurn: second }, submitted)
  const next = reconcileDispatch(later, result, submitted)
  assert.deepEqual(next.queuedMessages, [result.queuedTurn, second])
})

test("a delayed acknowledgement cannot restore a removed or dispatched turn", () => {
  const submitted = { ...thread, queuedMessages: [] }
  const streamed = { ...submitted, queuedMessages: [result.queuedTurn] }
  const drained = { ...streamed, queuedMessages: [] }
  assert.equal(reconcileDispatch(drained, result, submitted), drained)
  const pair = optimisticMessages("t", "builtin", "first", "reply", "ollama")
  const resolved = reconcileDispatch(appendOptimistic(drained, pair), result, submitted, pair)
  assert.deepEqual(resolved.queuedMessages, [])
  assert.deepEqual(resolved.messages, [])
})

test("a temporary research run keeps its stream and rejects forced follow-ups", async (t) => {
  const controller = new AbortController()
  const requests = t.mock.method(globalThis, "fetch", async () => new Response())
  let send!: ReturnType<typeof useSendMessage>["sendMessage"]
  function Probe() {
    const state = useChatState()
    const currentThread = { ...thread, ephemeral: true }
    state.currentThreadRef.current = currentThread
    state.attachedStreamRef.current = { threadId: thread.id, runId: "research", controller }
    const active = useActiveRun({
      ...state,
      currentThread,
      attachedThreadId: thread.id,
      attachedRunId: "research",
      isRunSteerable: false,
    })
    const { detachCurrentStream } = useStreamLifecycle(state)
    send = useSendMessage({
      ...state,
      settings: { ...DEFAULT_SETTINGS, activeProvider: "test", activeModel: "test" },
      detachCurrentStream,
      consumeRunStream: async () => {},
      createNewThread: async () => null,
      refreshExternalAgents: async () => {},
      refreshCurrentThreadFromServer: async () => {},
    }).sendMessage
    assert.equal(active.isGenerating, true)
    assert.equal(active.canSteer, false)
    assert.equal(active.willQueue, false)
    return null
  }
  renderToStaticMarkup(createElement(Probe))
  await send("follow up", [], { forceQueue: true })
  assert.equal(requests.mock.callCount(), 0)
  assert.equal(controller.signal.aborted, false)
})
test("delayed queue writes preserve newer edits, removals and unrelated turns", () => {
  const first = result.queuedTurn
  const other = { ...first, id: "q2", position: 2 }
  const original = { ...thread, queuedMessages: [first] }
  const newer = { ...thread, queuedMessages: [{ ...first, content: "new" }, other], queueHeld: true }
  const action = { type: "edit", id: first.id, content: "old" } as const
  const snapshot = { queued: [{ ...first, content: "old" }], queueHeld: false }
  assert.equal(reconcileQueue(newer, original, action, snapshot), newer)
  const drained = { ...thread, queuedMessages: [other] }
  assert.equal(reconcileQueue(drained, original, action, snapshot), drained)
  const removed = reconcileQueue(
    newer,
    original,
    { type: "remove", id: first.id },
    { queued: [], queueHeld: false }
  )
  assert.deepEqual(removed?.queuedMessages, [other])
  assert.equal(removed?.queueHeld, true)
})
