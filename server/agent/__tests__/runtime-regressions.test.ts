import assert from "node:assert/strict"
import crypto from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"
import test, { type TestContext } from "node:test"
import type { DispatchTurnParams } from "@/server/agent/runs/run-contracts"
import type { TurnStartInput } from "@/server/agent/backend"

// Import the runtime only after directing its SQLite connection and secret store here.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "inflo-runtime-test-"))
process.env.INFLO_DATA_DIR = dir
process.env.INFLO_EMBED_OFFLINE = "1"
process.env.INFLO_SECRET_KEY = crypto.randomBytes(32).toString("base64")

const db = await import("@/server/db")
const { getRunManager } = await import("@/server/agent/runs/run-manager")
const { registerBackendResolver } = await import("@/server/agent/backend")
const { BuiltinPiBackend } = await import("@/server/agent/builtin/builtin-backend")
const { steerRun, removeSteerFromRun } = await import("@/server/agent/interactions/steering")
const { indexChatAttachment } = await import("@/server/rag/documents")
const backend = new BuiltinPiBackend()
registerBackendResolver((id) => (id === backend.id ? backend : null))
const manager = getRunManager()

test.after(() => {
  db.getDb().close()
  fs.rmSync(dir, { recursive: true, force: true })
})

function turn(threadId: string, userContent = "First request"): DispatchTurnParams {
  return {
    threadId,
    userContent,
    modelId: "mock-runtime",
    provider: "ollama",
    space: "chat",
    enabledToolGroups: ["documents"],
    approvalPolicy: "ask",
    workspacePath: null,
    selectedDocumentBanks: [],
    attachedFiles: [],
  }
}

async function start(params: DispatchTurnParams) {
  const result = await manager.dispatchTurn(params)
  assert.equal(result.status, "started")
  return result.liveRun
}

function mockChat(t: TestContext, reply: (n: number, signal: AbortSignal) => Promise<object>) {
  const requests: { messages: { role: string; content: string }[] }[] = []
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    if (url.endsWith("/api/show")) return Response.json({ capabilities: ["completion", "tools"] })
    assert.ok(url.endsWith("/api/chat"))
    requests.push(JSON.parse(String(init.body)))
    const message = await reply(requests.length, init.signal!)
    return Response.json({ message: { role: "assistant", ...message }, done: true })
  })
  return requests
}

test("encrypted agent secrets round-trip and can be replaced", async () => {
  const { setSecretSync, getSecretSync, getSecretsDir } =
    await import("@/server/agent/auth/credentials/secret-store")
  for (const value of ["dummy-test-value", "replacement-🔐"]) {
    setSecretSync("test", value)
    const bytes = fs.readFileSync(path.join(getSecretsDir(), "test.bin"))
    assert.equal(bytes.subarray(0, 3).toString(), "v1:")
    assert.equal(bytes.includes(value), false)
    assert.equal(getSecretSync("test"), value)
  }
  assert.deepEqual(fs.readdirSync(getSecretsDir()), ["test.bin"])
})

test("opening a pre-migration queue preserves old messages and defaults research options to off", () => {
  const old = new DatabaseSync(":memory:")
  try {
    old.exec(`CREATE TABLE queued_messages (
      id TEXT PRIMARY KEY, thread_id TEXT, content TEXT, position INTEGER, status TEXT
    );
    INSERT INTO queued_messages VALUES ('item','thread','preserved',1,'queued')`)
    db.initializeDatabase(old)
    db.initializeDatabase(old)
    const row = old
      .prepare("SELECT content,deep_research,web_search FROM queued_messages WHERE id='item'")
      .get()
    assert.deepEqual({ ...row }, { content: "preserved", deep_research: 0, web_search: 0 })
  } finally {
    old.close()
  }
})

test("draft uploads are isolated and become thread attachments on first send without changing citation IDs", async (t) => {
  const { clearChatAttachments } = await import("@/server/rag/documents")
  const content = Buffer.from("First upload")
  const one = await indexChatAttachment("draft.txt", content, null, "draft-a")
  const two = await indexChatAttachment("draft.txt", content, null, "draft-b")
  assert.notEqual(one.id, two.id)
  const thread = db.createThread()
  mockChat(t, async () => ({ content: "First upload [1]" }))
  const run = await start({ ...turn(thread.id, "First upload"), attachedFiles: [one] })
  await run.done
  clearChatAttachments(null, [one.id, two.id])
  assert.equal(db.getThreadWithMessages(thread.id)?.messages?.at(-1)?.sources?.["1"].fileId, one.id)
  const row = db
    .getDb()
    .prepare(
      `SELECT f.id, f.thread_id AS owner, c.thread_id AS chunkOwner, f.draft_id AS draft
    FROM document_files f JOIN document_chunks c ON c.file_id = f.id WHERE f.id IN (?,?)`
    )
    .all(one.id, two.id)
  assert.deepEqual(
    row.map((r) => ({ ...r })),
    [{ id: one.id, owner: thread.id, chunkOwner: thread.id, draft: null }]
  )
})

test("failed dispatch keeps the queue item, its position and its settings for retry", async (t) => {
  t.mock.method(console, "error", () => {})
  const threadId = db.createThread({ space: "code", workspacePath: dir }).id
  const first = db.enqueueMessage({ threadId, content: "stay", targetAgentId: "disabled", webSearch: true })
  const second = db.enqueueMessage({ threadId, content: "next" })
  assert.equal(await manager.drainNextQueued(threadId), false)
  assert.equal(db.isThreadQueueHeld(threadId), true)
  assert.deepEqual(db.listQueuedMessages(threadId), [first, second])
  assert.equal(db.getThreadWithMessages(threadId)?.messages?.length, 0)
})

test("a failed SQLite write rolls back the run and its messages before retry", async (t) => {
  t.mock.method(console, "error", () => {})
  const threadId = db.createThread().id
  const item = db.enqueueMessage({ threadId, content: "retry" })
  db.getDb().exec(
    "CREATE TEMP TRIGGER fail_assistant BEFORE INSERT ON messages WHEN new.role='assistant' BEGIN SELECT RAISE(ABORT, 'test'); END"
  )
  try {
    assert.equal(await manager.drainNextQueued(threadId), false)
    assert.equal(db.listRunsForThread(threadId).length, 0)
    assert.equal(db.getThreadWithMessages(threadId)?.messages?.length, 0)
    assert.deepEqual(db.listQueuedMessages(threadId), [item])
  } finally {
    db.getDb().exec("DROP TRIGGER fail_assistant")
  }
  t.mock.method(backend, "startTurn", async () => ({ status: "completed" }))
  await Promise.all([manager.resumeQueue(threadId), manager.resumeQueue(threadId)])
  assert.equal(db.listRunsForThread(threadId).length, 1)
  assert.equal(db.countQueuedMessages(threadId), 0)
})

test("queued /clear drains through to the next turn with both research flags preserved", async (t) => {
  const inputs: TurnStartInput[] = []
  const release = Promise.withResolvers<void>()
  const next = Promise.withResolvers<void>()
  t.mock.method(backend, "startTurn", async (input: TurnStartInput) => {
    inputs.push(input)
    if (inputs.length === 1) await release.promise
    else next.resolve()
    return { status: "completed" }
  })
  const id = db.createThread().id
  const first = await start(turn(id))
  await manager.dispatchTurn(turn(id, "/clear"))
  const queued = await manager.dispatchTurn({
    ...turn(id, "research"),
    forceQueue: true,
    deepResearch: true,
    webSearch: true,
  })
  assert.equal(queued.status, "queued")
  release.resolve()
  await first.done
  await next.promise
  await manager.getLiveRun(id)?.done
  assert.deepEqual(
    inputs.map((i) => i.userContent),
    ["First request", "research"]
  )
  assert.equal(inputs[1].builtinOptions?.deepResearch, true)
  assert.equal(inputs[1].builtinOptions?.webSearch, true)
  assert.equal(db.countQueuedMessages(id), 0)
  assert.equal(db.getThreadWithMessages(id)?.contextClearedAfterOrdinal, 1)
})

test("clearing compacted context excludes old summaries and messages from the next model request", async (t) => {
  const requests = mockChat(t, async () => ({ content: "OK" }))
  const id = db.createThread().id
  const original = await start(turn(id, "old subject"))
  await original.done
  db.saveThreadCompaction({
    threadId: id,
    compactedThroughMessageId: db.listRunsForThread(id)[0].assistantMessageId!,
    compactedThroughOrdinal: 1,
    summaryText: "old summary",
    estimatedTokens: 4,
  })
  await manager.dispatchTurn(turn(id, "/clear"))
  assert.equal(db.getLatestCompaction(id), null)
  const fresh = await start(turn(id, "fresh subject"))
  await fresh.done
  assert.equal(fresh.status, "completed")
  assert.match(JSON.stringify(requests.at(-1)), /fresh subject/)
  assert.doesNotMatch(JSON.stringify(requests.at(-1)), /old subject|old summary/)
})

test("cancelling a streaming turn leaves sync and queued follow-ups untouched", async (t) => {
  const started = Promise.withResolvers<void>()
  mockChat(t, async (_, signal) => {
    started.resolve()
    return new Promise((_, reject) =>
      signal.addEventListener("abort", () => reject(signal.reason), { once: true })
    )
  })
  const id = db.createThread().id
  const run = await start(turn(id))
  await started.promise
  await manager.dispatchTurn({ ...turn(id, "later"), forceQueue: true })
  await manager.cancelRun(run.runId)
  await run.done
  assert.equal(run.status, "cancelled")
  assert.equal(db.listRunsForThread(id)[0].status, "cancelled")
  assert.equal(db.getAgentSession(id, "builtin")?.lastSyncedRunOrdinal, 0)
  assert.equal(db.getAgentSession(id, "builtin")?.builtinTranscriptJson, null)
  assert.equal(db.isThreadQueueHeld(id), true)
  assert.equal(db.countQueuedMessages(id), 1)
})

test("stopping deep research during clarification does not leave a pending question", async (t) => {
  mockChat(t, async () => ({ content: "[]" }))
  const id = db.createThread().id
  const run = await start({ ...turn(id), deepResearch: true })
  const waiting = Promise.withResolvers<void>()
  const unsubscribe = manager.subscribeRunEvents(run, 0, ({ event }) => {
    if (event.type === "ask_user") waiting.resolve()
  })
  await waiting.promise
  unsubscribe()
  await manager.cancelRun(run.runId)
  await run.done
  assert.equal(run.status, "cancelled")
  const parts = db.getThreadWithMessages(id)?.messages?.at(-1)?.parts ?? []
  assert.ok(parts.some((p) => p.type === "ask_user" && p.status === "answered"))
  assert.ok(parts.some((p) => p.type === "research" && p.phase === "error"))
})

test("a late steer is queued before retrieval and delivered exactly once even with a slow embedder", async (t) => {
  const id = db.createThread().id
  const file = await indexChatAttachment("guide.txt", Buffer.from("Giraffe field guide"), id)
  const started = Promise.withResolvers<void>()
  const finish = Promise.withResolvers<void>()
  const embedding = Promise.withResolvers<null>()
  const requests = mockChat(t, async (n) => {
    if (n === 1) {
      started.resolve()
      await finish.promise
    }
    return { content: "OK" }
  })
  const run = await start({ ...turn(id), attachedFiles: [file] })
  await started.promise
  const g = globalThis as { __infloEmbedderPromise?: Promise<null> }
  process.env.INFLO_EMBED_OFFLINE = "0"
  g.__infloEmbedderPromise = embedding.promise
  try {
    const pending = steerRun(run.runId, { content: "Find giraffe details" })
    finish.resolve()
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(run.settled, false)
    assert.ok(run.events.some((e) => e.event.type === "steer_queued"))
    embedding.resolve(null)
    assert.equal((await pending).status, "queued")
    await run.done
    assert.equal(requests.length, 2)
    assert.match(requests[1].messages.at(-1)!.content, /Giraffe field guide/)
    assert.equal(
      db.getThreadWithMessages(id)?.messages?.filter((m) => m.content === "Find giraffe details").length,
      1
    )
    assert.equal(run.events.at(-1)?.event.type, "run_complete")
  } finally {
    embedding.resolve(null)
    process.env.INFLO_EMBED_OFFLINE = "1"
    delete g.__infloEmbedderPromise
  }
})

test("delivered steer attachments enable document tools and removed attachments stay out of scope", async (t) => {
  const id = db.createThread().id
  const extra = await indexChatAttachment("rush.txt", Buffer.from("Rush orders arrive tomorrow."), id)
  const removed = await indexChatAttachment("other.txt", Buffer.from("Excluded information"), id)
  const started = Promise.withResolvers<void>()
  const finish = Promise.withResolvers<void>()
  const requests = mockChat(t, async (n) => {
    if (n === 1) {
      started.resolve()
      await finish.promise
    }
    if (n === 2) return { tool_calls: [{ function: { name: "list_documents", arguments: {} } }] }
    if (n === 3)
      return { tool_calls: [{ function: { name: "read_document", arguments: { file_id: extra.id } } }] }
    return { content: "OK [1]" }
  })
  const run = await start(turn(id))
  await started.promise
  await steerRun(run.runId, { content: "ignore this", files: [removed], steerId: "removed" })
  assert.equal(removeSteerFromRun(run.runId, "removed"), "removed")
  await steerRun(run.runId, { content: "Read rush orders", files: [extra] })
  finish.resolve()
  await run.done
  assert.equal(run.status, "completed")
  assert.equal(requests.length, 4)
  assert.match(requests[2].messages.at(-1)!.content, /rush\.txt/)
  assert.doesNotMatch(JSON.stringify(requests), /other\.txt|Excluded information/)
  assert.match(requests[3].messages.at(-1)!.content, /Rush orders arrive tomorrow/)
  const messages = db.getThreadWithMessages(id)?.messages
  assert.equal(messages?.[1].sources, undefined)
  assert.equal(messages?.at(-1)?.sources?.["1"].fileId, extra.id)
})

test("stale edit and delete targets cannot report success or change a different thread", () => {
  const thread = db.createThread()
  const other = db.createThread()
  const user = db.addMessage(thread.id, { role: "user", content: "question", parts: [] })
  db.addMessage(thread.id, { role: "assistant", content: "reply", parts: [] })
  assert.equal(db.truncateThreadFromMessage(other.id, user.id), null)
  assert.equal(db.deleteMessagePair(other.id, user.id), null)
  assert.equal(db.getThreadWithMessages(thread.id)?.messages?.length, 2)
  assert.deepEqual(db.deleteMessagePair(thread.id, user.id)?.messages, [])
  assert.equal(db.truncateThreadFromMessage(thread.id, user.id), null)
  assert.equal(db.deleteMessagePair(thread.id, user.id), null)
})

test("editing or deleting messages invalidates builtin transcript cache and compactions", () => {
  const thread = db.createThread()
  const u1 = db.addMessage(thread.id, { role: "user", content: "first", parts: [] })
  db.addMessage(thread.id, { role: "assistant", content: "reply 1", parts: [] })
  const u2 = db.addMessage(thread.id, { role: "user", content: "second", parts: [] })
  db.addMessage(thread.id, { role: "assistant", content: "reply 2", parts: [] })

  const session = db.getOrCreateAgentSession({
    threadId: thread.id,
    agentId: "builtin",
    driverKind: "builtin",
    workspacePath: null,
  })
  db.updateAgentSession(session.id, {
    builtinTranscriptJson: JSON.stringify([{ role: "user", content: "stale" }]),
    builtinSystemDate: "2026-01-01",
    lastSyncedRunOrdinal: 2,
  })
  db.saveThreadCompaction({
    threadId: thread.id,
    compactedThroughMessageId: u2.id,
    compactedThroughOrdinal: 2,
    summaryText: "old summary",
    estimatedTokens: 100,
  })

  assert.ok(db.deleteMessagePair(thread.id, u2.id))
  const afterDelete = db.getAgentSession(thread.id, "builtin")
  assert.equal(afterDelete?.builtinTranscriptJson, null)
  assert.equal(afterDelete?.lastSyncedRunOrdinal, 0)
  assert.equal(db.getLatestCompaction(thread.id), null)

  db.updateAgentSession(session.id, {
    builtinTranscriptJson: JSON.stringify([{ role: "user", content: "stale-again" }]),
  })
  assert.ok(db.truncateThreadFromMessage(thread.id, u1.id))
  assert.equal(db.getAgentSession(thread.id, "builtin")?.builtinTranscriptJson, null)
})

test("getEarliestActiveCheckpoint finds the next active checkpoint after rolling back to ordinal 0", () => {
  const thread = db.createThread()
  const r1 = db.createRun({
    threadId: thread.id,
    agentId: "builtin",
    ordinal: 1,
    model: "mock",
    provider: "ollama",
  })
  db.createCheckpoint({
    threadId: thread.id,
    runId: r1.id,
    runOrdinal: 1,
    workspacePath: dir,
    gitRefBefore: "refs/inflo/checkpoints/before-1",
    status: "ready",
  })
  db.commitRollbackTransaction(thread.id, 0)
  assert.equal(db.getEarliestActiveCheckpoint(thread.id), null)

  const r2 = db.createRun({
    threadId: thread.id,
    agentId: "builtin",
    ordinal: 2,
    model: "mock",
    provider: "ollama",
  })
  const cp2 = db.createCheckpoint({
    threadId: thread.id,
    runId: r2.id,
    runOrdinal: 2,
    workspacePath: dir,
    gitRefBefore: "refs/inflo/checkpoints/before-2",
    status: "ready",
  })
  const earliest = db.getEarliestActiveCheckpoint(thread.id)
  assert.equal(earliest?.id, cp2.id)
  assert.equal(earliest?.gitRefBefore, "refs/inflo/checkpoints/before-2")
})
