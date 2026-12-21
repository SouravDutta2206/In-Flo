import { reconcileQueue } from "../../queue/reconcile-queue"
import test from "node:test"
import assert from "node:assert/strict"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { useChatState } from "../../use-chat-state"
import { promoteDraftFiles, updateDraftFiles } from "../../composer/attachments/use-attachments"
import { useMessageQueue } from "../../queue/use-message-queue"
import { useRunStream } from "../../streaming/use-run-stream"
import { createAttachmentReleaseTracker, reconcileActiveAttachments } from "../../streaming/thread-store"
import { useActiveRun } from "../../streaming/use-active-run"
import { useStreamLifecycle } from "../../streaming/use-stream-lifecycle"
import { useSendMessage } from "../use-send-message"
import type { Thread } from "@/shared/contracts/threads"
import type { UploadedFileContext } from "@/shared/contracts/documents"
import type { DispatchResponse } from "@/shared/contracts/runs/queue"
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

const documentFile: UploadedFileContext = {
  id: "doc",
  name: "notes.md",
  tokens: 1,
  chunks: 0,
  status: "uploaded",
  kind: "document",
}

test("ephemeral follow-ups retain active documents once and edits keep released files inactive", () => {
  const files: UploadedFileContext[] = [
    documentFile,
    { ...documentFile, id: "released", attachmentState: "released" },
    { ...documentFile, id: "image", kind: "image" },
  ]
  const pair = optimisticMessages(thread.id, "builtin", "read", "reply", "test", undefined, files)
  const targetThread = appendOptimistic({ ...thread, ephemeral: true }, pair, files)
  assert.deepEqual(
    targetThread.activeAttachments?.map((file) => file.id),
    ["doc"]
  )
  assert.equal(pair[0].parts.filter((part) => part.type === "attachment").length, 3)
  const followUp = (files: UploadedFileContext[], trimmed = "again") =>
    buildMessageRequest({
      targetThread,
      agentId: "builtin",
      trimmed,
      files,
      settings: DEFAULT_SETTINGS,
      agentConfigOverrides: {},
      liveConfigOptions: [],
      webSearch: false,
      useDeepResearch: false,
      enabledToolGroups: ["documents"],
      approvalPolicy: "ask",
      selectedDocumentBanks: [],
    }).files.map((file) => file.id)
  assert.deepEqual(followUp([]), ["doc"])
  for (const command of ["/context", "/usage", "/compact"]) {
    assert.deepEqual(followUp([], command), [])
    assert.deepEqual(followUp([{ ...documentFile, id: "new" }], command), ["doc", "new"])
  }
  assert.deepEqual(followUp([documentFile, { ...documentFile, id: "new" }]), ["doc", "new"])
})

test("failed sends remove only newly added optimistic documents", async (t) => {
  let send!: ReturnType<typeof useSendMessage>["sendMessage"]
  let state!: ReturnType<typeof useChatState>
  function Probe() {
    state = useChatState()
    state.setCurrentThread({ ...thread, activeAttachments: [documentFile] })
    send = useSendMessage({
      ...state,
      settings: { ...DEFAULT_SETTINGS, activeProvider: "test", activeModel: "test" },
      detachCurrentStream: () => {},
      consumeRunStream: async () => {},
      createNewThread: async () => null,
      refreshExternalAgents: async () => {},
      refreshCurrentThreadFromServer: async () => {},
    }).sendMessage
    return null
  }
  renderToStaticMarkup(createElement(Probe))
  const ids = () => state.currentThreadRef.current?.activeAttachments?.map((file) => file.id)
  const response = Promise.withResolvers<Response>()
  t.mock.method(globalThis, "fetch", () => response.promise)
  const pending = send("read", [documentFile, { ...documentFile, id: "new" }])
  assert.deepEqual(ids(), ["doc", "new"])
  response.resolve(Response.json({ error: "failed" }, { status: 400 }))
  assert.equal(await pending, false)
  assert.deepEqual(ids(), ["doc"])
})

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
    state.setCurrentThread(currentThread)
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

test("sync preserves newly steered files alongside server documents and excludes concurrent releases", () => {
  const added = { ...documentFile, id: "steer" }
  const server = { ...documentFile, id: "server" }
  const tracker = createAttachmentReleaseTracker()
  const pending = tracker.beginRelease(thread.id, documentFile.id)
  const { ids: released, finish } = tracker.beginRead(thread.id)
  pending(true)
  tracker.beginRelease(thread.id, "added-then-released")(true)
  tracker.beginRelease(thread.id, "server")(false)
  tracker.beginRelease("other", "steer")(true)
  finish()
  const later = tracker.beginRead(thread.id)
  assert.equal(later.ids.size, 0)
  later.finish()
  const fresh = [documentFile, server, { ...documentFile, id: "added-then-released" }]
  assert.deepEqual(reconcileActiveAttachments([documentFile], [added], fresh, released), [server, added])
  assert.deepEqual(reconcileActiveAttachments([documentFile], [], fresh, released), [server])
  assert.deepEqual(reconcileActiveAttachments([], [added], [...fresh, added], released), [server, added])
})

test("delivered ephemeral steer documents remain active exactly once", async () => {
  let state!: ReturnType<typeof useChatState>
  let consume!: ReturnType<typeof useRunStream>["consumeRunStream"]
  function Probe() {
    state = useChatState()
    state.setCurrentThread({ ...thread, ephemeral: true })
    consume = useRunStream({
      ...state,
      loadProjects: async () => {},
      loadThreads: async () => {},
      refreshExternalAgents: async () => {},
    }).consumeRunStream
    return null
  }
  renderToStaticMarkup(createElement(Probe))
  const [message] = optimisticMessages(thread.id, "builtin", "read", "reply", "test", undefined, [
    documentFile,
  ])
  const event = JSON.stringify({ type: "steer_delivered", steerId: "steer", message })
  await consume({
    res: new Response(`data: ${event}\n\ndata: ${event}\n\n`),
    threadId: thread.id,
    isEphemeral: true,
    controller: new AbortController(),
    initialAssistantId: "",
  })
  assert.deepEqual(
    state.currentThreadRef.current?.activeAttachments?.map((file) => file.id),
    [documentFile.id]
  )
})

test("successful recall returns staged files and permits resending them to ACP", async (t) => {
  let state!: ReturnType<typeof useChatState>
  let recall!: ReturnType<typeof useMessageQueue>["removeQueuedSteer"]
  function Probe() {
    state = useChatState()
    state.activeRunIdRef.current = "active"
    state.queuedSteersRef.current = [{ id: "steer", content: "read", createdAt: "", files: [documentFile] }]
    state.sentFileIdsInRunRef.current.add(documentFile.id)
    recall = useMessageQueue(state).removeQueuedSteer
    return null
  }
  renderToStaticMarkup(createElement(Probe))
  t.mock.method(globalThis, "fetch", async () => Response.json({ status: "removed" }))
  const recalled = await recall("steer")
  assert.equal(recalled?.content, "read")
  assert.deepEqual(recalled?.files, [documentFile])
  assert.equal(state.sentFileIdsInRunRef.current.has(documentFile.id), false)
})

test("upload completion and cleanup follow the promoted draft and preserve existing files", () => {
  const origin = "draft:chat"
  const promotions = new Map<string, string>()
  const existing = { ...documentFile, id: "existing" }
  const drafts = {
    [origin]: { files: [], uploadingNames: [documentFile.name] },
    [thread.id]: { files: [existing], uploadingNames: [] },
  }
  promotions.set(origin, thread.id)
  const promoted = promoteDraftFiles(drafts, origin, thread.id)
  const uploaded = updateDraftFiles(promoted, origin, promotions, (prev) => ({
    ...prev,
    files: [...prev.files, documentFile],
  }))
  const done = updateDraftFiles(uploaded, origin, promotions, (prev) => ({ ...prev, uploadingNames: [] }))
  assert.deepEqual(done, { [thread.id]: { files: [existing, documentFile], uploadingNames: [] } })
})
