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
delete process.env.INFLO_ATTACHMENTS_DIR
process.env.INFLO_EMBED_OFFLINE = "1"
process.env.INFLO_SECRET_KEY = crypto.randomBytes(32).toString("base64")

const db = await import("@/server/db")
const { projectTranscriptEntries, TEXT_ONLY_PROJECTION, convertHistoryToPiMessages } =
  await import("@/server/agent/builtin/transcript/projection")
const { getRunManager } = await import("@/server/agent/runs/run-manager")
const { registerBackendResolver } = await import("@/server/agent/backend")
const { BuiltinPiBackend } = await import("@/server/agent/builtin/builtin-backend")
const { steerRun, removeSteerFromRun } = await import("@/server/agent/interactions/run-interactions")
const { indexFileIntoBank } = await import("@/server/rag/documents")
const { ingestChatAttachment } = await import("@/server/attachments/ingest-attachment")
const { deleteAttachmentDirs } = await import("@/server/attachments/attachment-sidecar")
const backend = new BuiltinPiBackend()
registerBackendResolver((id) => (id === backend.id ? backend : null))
const manager = getRunManager()

test.after(() => {
  db.getDb().close()
  fs.rmSync(dir, { recursive: true, force: true })
})

function seedTranscript(threadId: string, afterOrdinal = 0) {
  const session = db.getOrCreateAgentSession({
    threadId,
    agentId: "builtin",
    driverKind: "builtin",
    workspacePath: null,
  })
  for (const row of db.getThreadWithMessages(threadId)?.messages ?? []) {
    if (row.runFailedBeforeOutput || (row.runOrdinal ?? 0) < afterOrdinal) continue
    const [message] = convertHistoryToPiMessages([row])
    const metadata = {
      threadId,
      sessionId: session.id,
      runId: row.runId,
      runOrdinal: row.runOrdinal,
      messageId: row.id,
    }
    if (message?.role === "user") {
      db.appendTranscriptEntry({
        ...metadata,
        entryType: "user_input",
        content: { userText: row.content, renderedText: row.content },
      })
    } else if (message?.role === "assistant") {
      db.appendTranscriptEntry({ ...metadata, entryType: "assistant_message", content: { message } })
    }
  }
  return session
}

function project(threadId: string) {
  const session = db.getAgentSession(threadId, "builtin")!
  return projectTranscriptEntries(db.listTranscriptEntries(threadId, session.id), {
    ...TEXT_ONLY_PROJECTION,
    contextClearedAfterOrdinal: db.getThreadById(threadId)?.contextClearedAfterOrdinal,
  })
}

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
  const content = Buffer.from("First upload details about quarterly revenue.")
  const one = await ingestChatAttachment("draft.txt", content, null, "draft-a")
  const two = await ingestChatAttachment("draft.txt", content, null, "draft-b")
  assert.notEqual(one.id, two.id)
  const thread = db.createThread()
  mockChat(t, async () => ({ content: "First upload [1]" }))
  const run = await start({
    ...turn(thread.id, "First upload quarterly revenue"),
    draftId: "draft-a",
    attachedFiles: [one],
  })
  await run.done
  const cleared = db.deleteStagedChatAttachments({ fileIds: [one.id, two.id] })
  deleteAttachmentDirs(cleared)
  assert.equal(db.getThreadWithMessages(thread.id)?.messages?.at(-1)?.sources?.["1"].fileId, one.id)
  const rows = db
    .getDb()
    .prepare(
      `SELECT id, thread_id AS owner, draft_id AS draft, attachment_state AS state, chunks
       FROM document_files WHERE id IN (?,?)`
    )
    .all(one.id, two.id)
  assert.deepEqual(
    rows.map((r) => ({ ...r })),
    [{ id: one.id, owner: thread.id, draft: null, state: "active", chunks: 0 }]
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
  assert.equal(
    project(id).activeEntries.some((entry) => entry.entryType === "user_input"),
    false
  )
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
  const bank = db.createDocumentBank("Field Guides")
  t.after(() => db.deleteDocumentBank(bank.id))
  await indexFileIntoBank(bank.id, "guide.txt", Buffer.from("Giraffe field guide"))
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
  const run = await start({ ...turn(id), selectedDocumentBanks: [{ id: bank.id, name: bank.name }] })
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
  const draftId = "late-steer"
  const extra = await ingestChatAttachment(
    "rush.txt",
    Buffer.from("Rush orders arrive tomorrow."),
    null,
    draftId
  )
  const removed = await ingestChatAttachment("other.txt", Buffer.from("Excluded information"), id)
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
  await steerRun(run.runId, { content: "Read rush orders", files: [extra], draftId })
  assert.equal(db.getChatAttachmentMeta(extra.id)?.attachmentState, "staged")
  finish.resolve()
  await run.done
  assert.equal(run.status, "completed")
  assert.equal(requests.length, 4)
  assert.equal(db.getChatAttachmentMeta(extra.id)?.threadId, id)
  assert.equal(db.getChatAttachmentMeta(extra.id)?.attachmentState, "active")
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

test("editing or deleting messages preserves unrelated transcript entries and invalidates stale compactions", () => {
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
  seedTranscript(thread.id)
  db.updateAgentSession(session.id, { lastSyncedRunOrdinal: 2 })
  db.saveThreadCompaction({
    threadId: thread.id,
    compactedThroughMessageId: u2.id,
    compactedThroughOrdinal: 2,
    summaryText: "old summary",
    estimatedTokens: 100,
  })

  assert.ok(db.deleteMessagePair(thread.id, u2.id))
  const afterDelete = db.getAgentSession(thread.id, "builtin")
  assert.match(JSON.stringify(project(thread.id).canonicalMessages), /first|reply 1/)
  assert.doesNotMatch(JSON.stringify(project(thread.id).canonicalMessages), /second|reply 2/)
  assert.equal(afterDelete?.lastSyncedRunOrdinal, 0)
  assert.equal(db.getLatestCompaction(thread.id), null)

  assert.ok(db.truncateThreadFromMessage(thread.id, u1.id))
  assert.deepEqual(project(thread.id).activeEntries, [])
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

test("deleting a message during async compaction prevents stale transcript commit", async (t) => {
  const { runEpochCompaction } = await import("@/server/agent/builtin/compaction/compaction")
  const thread = db.createThread()
  const session = db.getOrCreateAgentSession({
    threadId: thread.id,
    agentId: "builtin",
    driverKind: "builtin",
    workspacePath: null,
  })
  let lastUserId = ""
  for (let i = 1; i <= 6; i++) {
    const r = db.createRun({
      threadId: thread.id,
      agentId: "builtin",
      ordinal: i,
      model: "mock-runtime",
      provider: "ollama",
      status: "completed",
    })
    lastUserId = db.addMessage(thread.id, {
      role: "user",
      content: `turn ${i} secret`,
      parts: [],
      runId: r.id,
    }).id
    db.addMessage(thread.id, { role: "assistant", content: `reply ${i}`, parts: [], runId: r.id })
  }

  seedTranscript(thread.id)
  const gate = Promise.withResolvers<void>()
  mockChat(t, async () => {
    await gate.promise
    return { content: "Compacted summary" }
  })

  const pending = runEpochCompaction({
    threadId: thread.id,
    provider: "ollama",
    keepRecentTokens: 32,
    modelId: "mock-runtime",
  })
  await new Promise((resolve) => setTimeout(resolve, 25))
  assert.ok(db.deleteMessagePair(thread.id, lastUserId))
  gate.resolve()

  const compacted = await pending
  assert.equal(compacted, null)
  assert.equal(db.getAgentSession(thread.id, "builtin")?.id, session.id)
  assert.equal(project(thread.id).activeEntries.length, 10)
  assert.equal(db.getLatestCompaction(thread.id), null)
})

test("cancelling an expired explicit runId does not cancel a newer active run on the same thread", async (t) => {
  const threadId = db.createThread().id
  const release = Promise.withResolvers<void>()
  t.mock.method(backend, "startTurn", async (input: TurnStartInput) => {
    if (input.userContent === "run-b") {
      await Promise.race([
        release.promise,
        new Promise<void>((resolve) =>
          input.signal.addEventListener("abort", () => resolve(), { once: true })
        ),
      ])
    }
    return { status: input.signal.aborted ? "cancelled" : "completed" }
  })

  const runA = await start(turn(threadId, "run-a"))
  await runA.done
  const runB = await start(turn(threadId, "run-b"))

  assert.equal(await manager.cancelRunByRequest(runA.runId, threadId), false)
  assert.equal(runB.abortController.signal.aborted, false)

  assert.equal(await manager.cancelRunByRequest("starting", threadId), true)
  assert.equal(runB.abortController.signal.aborted, true)
  release.resolve()
  await runB.done
})

test("queued messages preserve original approvalPolicy when settings become more permissive", async (t) => {
  const inputs: TurnStartInput[] = []
  const release = Promise.withResolvers<void>()
  const nextDone = Promise.withResolvers<void>()
  t.mock.method(backend, "startTurn", async (input: TurnStartInput) => {
    inputs.push(input)
    if (inputs.length === 1) await release.promise
    else nextDone.resolve()
    return { status: "completed" }
  })

  const threadId = db.createThread().id
  const first = await start({ ...turn(threadId, "first"), approvalPolicy: "ask" })
  const draftId = "queued-draft"
  const file = await ingestChatAttachment("queued.md", Buffer.from("pending"), null, draftId)
  const queued = await manager.dispatchTurn({
    ...turn(threadId, "queued-safe"),
    draftId,
    attachedFiles: [file],
    forceQueue: true,
    approvalPolicy: "ask",
  })
  assert.equal(queued.status, "queued")

  assert.equal(db.getChatAttachmentMeta(file.id)?.threadId, threadId)
  assert.equal(db.getChatAttachmentMeta(file.id)?.attachmentState, "staged")
  db.updateAppPreferences({ approvalPolicy: "auto-all" })
  release.resolve()
  await first.done
  await nextDone.promise
  await manager.getLiveRun(threadId)?.done
  assert.equal(inputs[1]?.approvalPolicy, "ask")
  assert.equal(db.getChatAttachmentMeta(file.id)?.attachmentState, "active")
})

test("deleting messages clears external native_session_id and supersedes pending handoffs", () => {
  const thread = db.createThread({ space: "code", workspacePath: dir })
  const u1 = db.addMessage(thread.id, { role: "user", content: "hello", parts: [] })
  db.addMessage(thread.id, { role: "assistant", content: "world", parts: [] })
  const session = db.getOrCreateAgentSession({
    threadId: thread.id,
    agentId: "claude-code",
    driverKind: "acp",
    workspacePath: dir,
  })
  db.updateAgentSession(session.id, { nativeSessionId: "old-native", lastSyncedRunOrdinal: 1 })
  assert.ok(db.deleteMessagePair(thread.id, u1.id))
  const after = db.getAgentSession(thread.id, "claude-code")
  assert.equal(after?.nativeSessionId, null)
  assert.equal(after?.lastSyncedRunOrdinal, 0)
})

test("subdirectory checkpoint rollback preserves sibling files outside workspace and fails when unlink fails", async (t) => {
  const { execFileSync } = await import("node:child_process")
  const { createCheckpointHooks, rollbackThreadToOrdinal } =
    await import("@/server/agent/recovery/checkpoints")
  const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), "inflo-cp-repo-"))
  try {
    const projectA = path.join(repoDir, "project-a")
    fs.mkdirSync(projectA, { recursive: true })
    fs.writeFileSync(path.join(projectA, "a.txt"), "v1")
    fs.writeFileSync(path.join(repoDir, "other.txt"), "sibling-v1")
    execFileSync("git", ["init"], { cwd: repoDir, stdio: "ignore" })
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repoDir, stdio: "ignore" })
    execFileSync("git", ["config", "user.name", "Test"], { cwd: repoDir, stdio: "ignore" })
    execFileSync("git", ["add", "-A"], { cwd: repoDir, stdio: "ignore" })
    execFileSync("git", ["commit", "-m", "init"], { cwd: repoDir, stdio: "ignore" })

    const hooks = createCheckpointHooks()
    const thread = db.createThread({ space: "code", workspacePath: projectA })
    const r1 = db.createRun({
      threadId: thread.id,
      agentId: "builtin",
      ordinal: 1,
      model: "mock",
      provider: "ollama",
      status: "completed",
    })
    const before1 = await hooks.captureBeforeTurn({
      threadId: thread.id,
      runId: r1.id,
      runOrdinal: 1,
      workspacePath: projectA,
    })
    assert.ok(before1)
    fs.writeFileSync(path.join(projectA, "a.txt"), "v2")
    await hooks.captureAfterTurn({
      ...before1,
      threadId: thread.id,
      runId: r1.id,
      runOrdinal: 1,
      workspacePath: projectA,
    })

    // Add a file in project-a and modify a sibling file outside project-a
    const addedPath = path.join(projectA, "added.txt")
    fs.writeFileSync(addedPath, "extra")
    fs.writeFileSync(path.join(repoDir, "other.txt"), "sibling-v2")

    // Inject unlink failure: rollback must reject and NOT mark run rolled back
    const unlinkMock = t.mock.method(fs, "unlinkSync", (p: fs.PathLike) => {
      if (String(p).endsWith("added.txt")) throw Object.assign(new Error("EPERM"), { code: "EPERM" })
      return fs.rmSync(p)
    })
    await assert.rejects(() => rollbackThreadToOrdinal(thread.id, 1), /Failed to remove files/)
    assert.equal(db.listRunsForThread(thread.id)[0].status, "completed")
    unlinkMock.mock.restore()

    // Normal rollback removes project-a/added.txt while leaving sibling other.txt untouched
    const res = await rollbackThreadToOrdinal(thread.id, 1)
    assert.equal(fs.existsSync(addedPath), false)
    assert.equal(fs.readFileSync(path.join(repoDir, "other.txt"), "utf8"), "sibling-v2")
    assert.ok(res.removedFiles.some((f) => f.endsWith("project-a/added.txt")))
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true })
  }
})

test("workspace file write returns conflict on external modification when expectedMtimeMs is stale", async () => {
  const { writeWorkspaceFileWithConflictCheck } = await import("@/server/workspace/access/workspace-guard")
  const wsDir = fs.mkdtempSync(path.join(os.tmpdir(), "inflo-file-conflict-"))
  try {
    const filePath = path.join(wsDir, "note.txt")
    fs.writeFileSync(filePath, "initial")
    const initialMtime = fs.statSync(filePath).mtimeMs
    const later = new Date(initialMtime + 5000)
    fs.writeFileSync(filePath, "external-edit")
    fs.utimesSync(filePath, later, later)

    const conflictRes = await writeWorkspaceFileWithConflictCheck({
      rawRoot: wsDir,
      relPath: "note.txt",
      content: "stale-draft",
      expectedMtimeMs: initialMtime,
    })
    assert.equal(conflictRes.status, "conflict")
    assert.equal(fs.readFileSync(filePath, "utf8"), "external-edit")

    const forceRes = await writeWorkspaceFileWithConflictCheck({
      rawRoot: wsDir,
      relPath: "note.txt",
      content: "forced-draft",
      expectedMtimeMs: initialMtime,
      force: true,
    })
    assert.equal(forceRes.status, "saved")
    assert.equal(fs.readFileSync(filePath, "utf8"), "forced-draft")
  } finally {
    fs.rmSync(wsDir, { recursive: true, force: true })
  }
})

test("rollback after compaction retains all turns after compaction boundary and restores clear ordinal", async () => {
  const thread = db.createThread()
  let turn2AsstId = ""
  for (let i = 1; i <= 10; i++) {
    const r = db.createRun({
      threadId: thread.id,
      agentId: "builtin",
      ordinal: i,
      model: "mock",
      provider: "ollama",
      status: "completed",
    })
    db.addMessage(thread.id, { role: "user", content: `turn-${i}`, parts: [], runId: r.id })
    const asst = db.addMessage(thread.id, { role: "assistant", content: `ans-${i}`, parts: [], runId: r.id })
    if (i === 2) turn2AsstId = asst.id
  }
  const session = seedTranscript(thread.id)
  const entries = db.listTranscriptEntries(thread.id, session.id)
  const boundary = entries.find((entry) => entry.messageId === turn2AsstId)!
  const compaction = db.appendTranscriptEntry({
    threadId: thread.id,
    sessionId: session.id,
    runOrdinal: 8,
    entryType: "compaction",
    content: {
      compactedThroughMessageId: turn2AsstId,
      compactedThroughEntryId: boundary.id,
      keepFromSequence: boundary.sequence + 1,
      compactedThroughOrdinal: 2,
      summaryText: "summary through turn 2",
      estimatedTokens: 20,
    },
  })
  db.saveThreadCompaction({
    threadId: thread.id,
    transcriptEntryId: compaction.id,
    compactedThroughMessageId: turn2AsstId,
    compactedThroughOrdinal: 2,
    summaryText: "summary through turn 2",
    estimatedTokens: 20,
  })
  db.updateThread(thread.id, { contextClearedAfterOrdinal: 10 })

  db.commitRollbackTransaction(thread.id, 9)
  const after = db.getThreadWithMessages(thread.id)!
  assert.equal(after.contextClearedAfterOrdinal, 0)
  const rebuilt = project(thread.id).canonicalMessages
  const serialized = JSON.stringify(rebuilt)
  assert.match(serialized, /summary through turn 2/)
  for (const n of [3, 4, 5, 6, 7, 8, 9]) assert.match(serialized, new RegExp(`turn-${n}`))
  assert.doesNotMatch(serialized, /turn-1"|turn-2"|turn-10/)
})

test("listThreads ignores rolled-back messages for lastMessageAt ordering", () => {
  const thread = db.createThread()
  const r1 = db.createRun({
    threadId: thread.id,
    agentId: "builtin",
    ordinal: 1,
    model: "mock",
    provider: "ollama",
    status: "completed",
  })
  db.addMessage(thread.id, {
    role: "user",
    content: "turn1",
    parts: [],
    runId: r1.id,
    createdAt: "2026-01-01T00:00:00.000Z",
  })
  const r2 = db.createRun({
    threadId: thread.id,
    agentId: "builtin",
    ordinal: 2,
    model: "mock",
    provider: "ollama",
    status: "completed",
  })
  db.addMessage(thread.id, {
    role: "user",
    content: "turn2",
    parts: [],
    runId: r2.id,
    createdAt: "2026-01-02T00:00:00.000Z",
  })
  db.commitRollbackTransaction(thread.id, 1)
  const listed = db.listThreads().find((t) => t.id === thread.id)
  assert.equal(listed?.lastMessageAt, "2026-01-01T00:00:00.000Z")
})

test("forced-queue /goal for a disabled agent does not abort an active run and auth command errors are not swallowed", async (t) => {
  const { getAgentAuthService } = await import("@/server/agent/auth/auth-service")
  const unknownLogout = await getAgentAuthService().tryHandlePromptCommand(
    "nonexistent-agent",
    "/logout",
    false,
    true
  )
  assert.equal(unknownLogout.handled, false)

  const threadId = db.createThread({ space: "code", workspacePath: dir }).id
  const release = Promise.withResolvers<void>()
  t.mock.method(backend, "startTurn", async (input: TurnStartInput) => {
    await Promise.race([
      release.promise,
      new Promise<void>((resolve) => input.signal.addEventListener("abort", () => resolve(), { once: true })),
    ])
    return { status: input.signal.aborted ? "cancelled" : "completed" }
  })

  const active = await start({ ...turn(threadId, "working"), space: "code", workspacePath: dir })
  const res = await manager.dispatchTurn({
    ...turn(threadId, "/goal ship it"),
    space: "code",
    workspacePath: dir,
    agentId: "disabled-ext-agent",
    forceQueue: true,
  })
  assert.equal(res.status, "queued")
  assert.equal(active.abortController.signal.aborted, false)
  release.resolve()
  await active.done
})

test("rollback rejects when thread workspace changed after checkpoint instead of overwriting the new project", async () => {
  const { execFileSync } = await import("node:child_process")
  const { createCheckpointHooks, rollbackThreadToOrdinal } =
    await import("@/server/agent/recovery/checkpoints")
  const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), "inflo-cp-switch-"))
  try {
    const dirA = path.join(repoDir, "A")
    const dirB = path.join(repoDir, "B")
    fs.mkdirSync(dirA, { recursive: true })
    fs.mkdirSync(dirB, { recursive: true })
    fs.writeFileSync(path.join(dirA, "test.txt"), "a-v1")
    fs.writeFileSync(path.join(dirB, "file.txt"), "b-v1")
    execFileSync("git", ["init"], { cwd: repoDir, stdio: "ignore" })
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repoDir, stdio: "ignore" })
    execFileSync("git", ["config", "user.name", "Test"], { cwd: repoDir, stdio: "ignore" })
    execFileSync("git", ["add", "-A"], { cwd: repoDir, stdio: "ignore" })
    execFileSync("git", ["commit", "-m", "init"], { cwd: repoDir, stdio: "ignore" })

    const hooks = createCheckpointHooks()
    const thread = db.createThread({ space: "code", workspacePath: dirA })
    const r1 = db.createRun({
      threadId: thread.id,
      agentId: "builtin",
      ordinal: 1,
      model: "mock",
      provider: "ollama",
      status: "completed",
    })
    const before1 = await hooks.captureBeforeTurn({
      threadId: thread.id,
      runId: r1.id,
      runOrdinal: 1,
      workspacePath: dirA,
    })
    assert.ok(before1)
    fs.writeFileSync(path.join(dirA, "test.txt"), "a-v2")
    await hooks.captureAfterTurn({
      ...before1,
      threadId: thread.id,
      runId: r1.id,
      runOrdinal: 1,
      workspacePath: dirA,
    })

    // Switch thread workspace to B and edit B/file.txt
    db.updateThread(thread.id, { workspacePath: dirB })
    fs.writeFileSync(path.join(dirB, "file.txt"), "b-v2")

    await assert.rejects(() => rollbackThreadToOrdinal(thread.id, 0), /workspace changed/i)
    assert.equal(fs.readFileSync(path.join(dirB, "file.txt"), "utf8"), "b-v2")
    assert.equal(fs.readFileSync(path.join(dirA, "test.txt"), "utf8"), "a-v2")
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true })
  }
})

test("concurrent workspace file writes with the same expectedMtimeMs serialize and reject the second with conflict", async () => {
  const { writeWorkspaceFileWithConflictCheck } = await import("@/server/workspace/access/workspace-guard")
  const wsDir = fs.mkdtempSync(path.join(os.tmpdir(), "inflo-concurrent-write-"))
  try {
    const filePath = path.join(wsDir, "shared.txt")
    fs.writeFileSync(filePath, "base")
    const baseMtime = fs.statSync(filePath).mtimeMs

    const [first, second] = await Promise.all([
      writeWorkspaceFileWithConflictCheck({
        rawRoot: wsDir,
        relPath: "shared.txt",
        content: "writer-1",
        expectedMtimeMs: baseMtime,
      }),
      writeWorkspaceFileWithConflictCheck({
        rawRoot: wsDir,
        relPath: "shared.txt",
        content: "writer-2",
        expectedMtimeMs: baseMtime,
      }),
    ])
    const statuses = [first.status, second.status].sort()
    assert.deepEqual(statuses, ["conflict", "saved"])
    assert.equal(fs.readFileSync(filePath, "utf8"), first.status === "saved" ? "writer-1" : "writer-2")
  } finally {
    fs.rmSync(wsDir, { recursive: true, force: true })
  }
})

test("automatic compaction excludes precreated messages and preserves the transcript through rollback", async (t) => {
  const { runEpochCompaction } = await import("@/server/agent/builtin/compaction/compaction")
  const thread = db.createThread()
  db.getOrCreateAgentSession({
    threadId: thread.id,
    agentId: "builtin",
    driverKind: "builtin",
    workspacePath: null,
  })
  for (let i = 1; i <= 6; i++) {
    const r = db.createRun({
      threadId: thread.id,
      agentId: "builtin",
      ordinal: i,
      model: "mock-runtime",
      provider: "ollama",
      status: "completed",
    })
    db.addMessage(thread.id, { role: "user", content: `turn-${i}-prompt`, parts: [], runId: r.id })
    db.addMessage(thread.id, {
      role: "assistant",
      content: `turn-${i}-reply`,
      parts: [],
      runId: r.id,
    })
  }

  seedTranscript(thread.id)

  // Precreate Turn 7 messages just like RunManager does before calling run-turn.ts
  const r7 = db.createRun({
    threadId: thread.id,
    agentId: "builtin",
    ordinal: 7,
    model: "mock-runtime",
    provider: "ollama",
    status: "running",
  })
  db.addMessage(thread.id, { role: "user", content: "turn-7-prompt", parts: [], runId: r7.id })
  db.addMessage(thread.id, { role: "assistant", content: "", parts: [], runId: r7.id })

  mockChat(t, async () => ({ content: "Summary of turns 1-2" }))
  const compacted = await runEpochCompaction({
    threadId: thread.id,
    provider: "ollama",
    keepRecentTokens: 32,
    modelId: "mock-runtime",
  })
  assert.ok(compacted)
  assert.equal(compacted.compactedThroughOrdinal, 2)

  // Roll back to turn 6 and verify turns 3..6 are all retained (turn 3 is NOT dropped)
  db.commitRollbackTransaction(thread.id, 6)
  const serialized = JSON.stringify(project(thread.id).canonicalMessages)
  for (const n of [3, 4, 5, 6]) assert.match(serialized, new RegExp(`turn-${n}-prompt`))
  assert.doesNotMatch(serialized, /turn-1-prompt|turn-2-prompt|turn-7-prompt/)
})

test("migrating legacy context_cleared_after_ordinal backfills history so subsequent clear and rollback restores prior boundary", () => {
  const legacyDb = new DatabaseSync(":memory:")
  try {
    legacyDb.exec(`
      CREATE TABLE threads (
        id TEXT PRIMARY KEY, title TEXT NOT NULL, space TEXT NOT NULL DEFAULT 'chat',
        context_cleared_after_ordinal INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      INSERT INTO threads (id, title, space, context_cleared_after_ordinal, created_at, updated_at)
      VALUES ('t-legacy', 'Legacy', 'chat', 2, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
    `)
    db.initializeDatabase(legacyDb)
    db.initializeDatabase(legacyDb)
    const migrated = legacyDb
      .prepare("SELECT context_clear_ordinals_json FROM threads WHERE id = 't-legacy'")
      .get() as { context_clear_ordinals_json: string }
    assert.equal(migrated.context_clear_ordinals_json, "[2]")
  } finally {
    legacyDb.close()
  }

  // Exercise full clear(2) -> clear(7) -> rollback(5) restores 2 on the live DB
  const thread = db.createThread()
  db.getDb()
    .prepare(
      "UPDATE threads SET context_cleared_after_ordinal = 2, context_clear_ordinals_json = '[]' WHERE id = ?"
    )
    .run(thread.id)
  db.updateThread(thread.id, { contextClearedAfterOrdinal: 7 })
  db.commitRollbackTransaction(thread.id, 5)
  assert.equal(db.getThreadById(thread.id)?.contextClearedAfterOrdinal, 2)
})

test("long conversation compaction summarizes all older turns across multiple passes without dropping turns", async (t) => {
  const { runEpochCompaction } = await import("@/server/agent/builtin/compaction/compaction")
  const thread = db.createThread()
  db.getOrCreateAgentSession({
    threadId: thread.id,
    agentId: "builtin",
    driverKind: "builtin",
    workspacePath: null,
  })
  const pad = "x".repeat(2600)
  for (let i = 1; i <= 16; i++) {
    const r = db.createRun({
      threadId: thread.id,
      agentId: "builtin",
      ordinal: i,
      model: "mock-runtime",
      provider: "ollama",
      status: "completed",
    })
    db.addMessage(thread.id, { role: "user", content: `TURN_${i}_USER ${pad}`, parts: [], runId: r.id })
    db.addMessage(thread.id, { role: "assistant", content: `TURN_${i}_ASST ${pad}`, parts: [], runId: r.id })
  }

  seedTranscript(thread.id)
  const requests = mockChat(t, async (n) => ({ content: `Merged summary pass ${n}` }))
  const compacted = await runEpochCompaction({
    threadId: thread.id,
    provider: "ollama",
    keepRecentTokens: 5900,
    modelId: "mock-runtime",
  })
  assert.ok(compacted)
  assert.equal(compacted.compactedThroughOrdinal, 12)
  assert.ok(requests.length >= 2, `expected multi-pass compaction, got ${requests.length} pass(es)`)
  const allSummarizerPrompts = requests.map((r) => JSON.stringify(r)).join("\n")
  for (let i = 1; i <= 12; i++) {
    assert.match(allSummarizerPrompts, new RegExp(`TURN_${i}_USER`))
    assert.match(allSummarizerPrompts, new RegExp(`TURN_${i}_ASST`))
  }
  const savedTranscript = JSON.stringify(project(thread.id).canonicalMessages)
  for (let i = 13; i <= 16; i++) {
    assert.match(savedTranscript, new RegExp(`TURN_${i}_USER`))
  }
})

test("concurrent workspace saves through a direct path and a junction/symlink share the canonical write lock", async () => {
  const { writeWorkspaceFileWithConflictCheck } = await import("@/server/workspace/access/workspace-guard")
  const wsDir = fs.mkdtempSync(path.join(os.tmpdir(), "inflo-junction-lock-"))
  try {
    const folder = path.join(wsDir, "folder")
    const alias = path.join(wsDir, "alias")
    fs.mkdirSync(folder, { recursive: true })
    const filePath = path.join(folder, "file.txt")
    fs.writeFileSync(filePath, "initial")
    fs.symlinkSync(folder, alias, process.platform === "win32" ? "junction" : "dir")

    for (let attempt = 0; attempt < 3; attempt++) {
      const mtime = fs.statSync(filePath).mtimeMs
      const [direct, aliased] = await Promise.all([
        writeWorkspaceFileWithConflictCheck({
          rawRoot: wsDir,
          relPath: "folder/file.txt",
          content: `direct-${attempt}`,
          expectedMtimeMs: mtime,
        }),
        writeWorkspaceFileWithConflictCheck({
          rawRoot: wsDir,
          relPath: "alias/file.txt",
          content: `alias-${attempt}`,
          expectedMtimeMs: mtime,
        }),
      ])
      assert.deepEqual([direct.status, aliased.status].sort(), ["conflict", "saved"])
    }
  } finally {
    fs.rmSync(wsDir, { recursive: true, force: true })
  }
})

test("repeated compaction skips redundant runs and preserves long existing summaries past 3000 chars", async (t) => {
  const { runEpochCompaction } = await import("@/server/agent/builtin/compaction/compaction")
  const thread = db.createThread()
  db.getOrCreateAgentSession({
    threadId: thread.id,
    agentId: "builtin",
    driverKind: "builtin",
    workspacePath: null,
  })
  const addTurn = (ord: number) => {
    const r = db.createRun({
      threadId: thread.id,
      agentId: "builtin",
      ordinal: ord,
      model: "mock-runtime",
      provider: "ollama",
      status: "completed",
    })
    db.addMessage(thread.id, { role: "user", content: `turn-${ord}-u`, parts: [], runId: r.id })
    db.addMessage(thread.id, { role: "assistant", content: `turn-${ord}-a`, parts: [], runId: r.id })
  }
  for (let i = 1; i <= 6; i++) addTurn(i)
  seedTranscript(thread.id)

  const longSummary = `${"summary-body ".repeat(260)}TAIL_MARKER_3400`
  const requests = mockChat(t, async (n) => ({ content: n === 1 ? longSummary : "Merged summary v2" }))

  const first = await runEpochCompaction({
    threadId: thread.id,
    provider: "ollama",
    keepRecentTokens: 24,
    modelId: "mock-runtime",
  })
  assert.ok(first)
  assert.equal(first.compactedThroughOrdinal, 2)
  assert.equal(requests.length, 1)

  // Immediate repeat with no new turns must skip redundant compaction
  const redundant = await runEpochCompaction({
    threadId: thread.id,
    provider: "ollama",
    keepRecentTokens: 24,
    modelId: "mock-runtime",
  })
  assert.equal(redundant, null)
  assert.equal(requests.length, 1)

  addTurn(7)
  seedTranscript(thread.id, 7)

  const second = await runEpochCompaction({
    threadId: thread.id,
    provider: "ollama",
    keepRecentTokens: 24,
    modelId: "mock-runtime",
  })
  assert.ok(second)
  assert.equal(second.compactedThroughOrdinal, 3)
  assert.equal(requests.length, 2)
  assert.match(JSON.stringify(requests[1]), /TAIL_MARKER_3400/)
  assert.match(JSON.stringify(requests[1]), /turn-3-u/)
})

test("context lists saved documents and usage reads the ledger without starting a model turn", async () => {
  const threadId = db.createThread().id
  const file = await ingestChatAttachment("active.md", Buffer.from("attached"), threadId)
  db.promoteChatAttachments({ threadId, fileIds: [file.id] })
  for (const command of ["/context", "/usage"]) {
    const result = await manager.dispatchTurn({ ...turn(threadId, command), modelId: "" })
    assert.equal(result.status, "command_handled")
    if (command === "/context") assert.match(result.message, /active\.md/)
    else {
      assert.match(result.message, /Recorded usage: 0 requests/)
      assert.doesNotMatch(result.message, /active\.md/)
    }
  }
  assert.deepEqual(db.getThreadWithMessages(threadId)?.messages, [])
})
test("request cost migration preserves earlier ledger rows across repeated initialization", () => {
  const old = new DatabaseSync(":memory:")
  try {
    db.initializeDatabase(old)
    old.exec("ALTER TABLE agent_request_usage DROP COLUMN cache_miss_rate_usd")
    old.exec(
      "PRAGMA foreign_keys=OFF; INSERT INTO agent_request_usage(id,thread_id,run_ordinal,request_sequence,purpose,provider,requested_model,cost_usd,created_at) VALUES ('old','thread',1,1,'main','p','m',1,'2026-01-01')"
    )
    db.initializeDatabase(old)
    db.initializeDatabase(old)
    const row = old.prepare("SELECT cost_usd, cache_miss_rate_usd FROM agent_request_usage").get()
    assert.equal(row?.cost_usd, 1)
    assert.equal(row?.cache_miss_rate_usd, null)
  } finally {
    old.close()
  }
})

test("legacy runs migrate repeatedly without reclassifying historical failures", () => {
  const old = new DatabaseSync(":memory:")
  try {
    db.initializeDatabase(old)
    old.exec("ALTER TABLE runs DROP COLUMN failed_before_output")
    old.exec(
      "PRAGMA foreign_keys=OFF; INSERT INTO runs(id,thread_id,ordinal,agent_id,provider,model,status,created_at) VALUES ('old','thread',1,'builtin','p','m','failed','2026-01-01')"
    )
    db.initializeDatabase(old)
    db.initializeDatabase(old)
    assert.equal(
      old.prepare("SELECT failed_before_output FROM runs WHERE id='old'").get()?.failed_before_output,
      0
    )
  } finally {
    old.close()
  }
})

function historyTurn(
  threadId: string,
  content: string,
  status: "completed" | "failed" | "cancelled",
  failedBeforeOutput = false
) {
  const agentId = status === "completed" ? "builtin" : "external"
  const run = db.createRun({ threadId, agentId, provider: "test", model: "test", status, failedBeforeOutput })
  const user = db.addMessage(threadId, { role: "user", content, parts: [], runId: run.id, agentId })
  db.addMessage(threadId, {
    role: "assistant",
    content: "reply " + content,
    parts: [],
    runId: run.id,
    agentId,
  })
  return user
}

test("only failed starts disappear from handoffs and rebuilt transcripts", async () => {
  const { createContextHandoffHooks, extractHistoricalItems } =
    await import("@/server/agent/recovery/handoff")
  const threadId = db.createThread().id
  historyTurn(threadId, "baseline", "completed")
  const session = db.getOrCreateAgentSession({
    threadId,
    agentId: "builtin",
    driverKind: "builtin",
    workspacePath: null,
  })
  seedTranscript(threadId)
  db.updateAgentSession(session.id, { lastSyncedRunOrdinal: 1 })
  const failed = historyTurn(threadId, "dropped", "failed")
  db.updateRun(failed.runId!, { failedBeforeOutput: true })
  assert.equal(db.getRun(failed.runId!)?.failedBeforeOutput, true)
  const handoff = await createContextHandoffHooks().prepareForTurn({
    threadId,
    runId: "next",
    runOrdinal: 3,
    targetAgentId: "builtin",
    targetBackend: backend,
    targetModelId: "test",
    userContent: "resume",
    attachedFiles: [],
    workspacePath: null,
  })
  assert.equal(handoff.handoffId, null)
  assert.equal(handoff.promptText, "resume")
  historyTurn(threadId, "partial", "failed")
  historyTurn(threadId, "stopped", "cancelled")
  const messages = db.getThreadWithMessages(threadId)!.messages!
  assert.deepEqual(
    messages.filter((m) => m.runFailedBeforeOutput).map((m) => m.content),
    ["dropped", "reply dropped"]
  )
  for (const items of [
    extractHistoricalItems(messages, { excludeRunId: "next", minOrdinalExclusive: 0 }),
    convertHistoryToPiMessages(messages.filter((message) => !message.runFailedBeforeOutput)),
  ]) {
    const json = JSON.stringify(items)
    assert.doesNotMatch(json, /dropped/)
    for (const word of ["baseline", "partial", "stopped"]) assert.ok(json.includes(word))
  }
})

test("deleting only failed starts preserves session state and compactions", () => {
  for (const remove of [db.deleteMessagePairWithMeta, db.truncateThreadFromMessageWithMeta]) {
    for (const status of ["failed", "cancelled"] as const) {
      const threadId = db.createThread().id
      const first = historyTurn(threadId, "baseline", "completed")
      const session = db.getOrCreateAgentSession({
        threadId,
        agentId: "builtin",
        driverKind: "builtin",
        workspacePath: null,
      })
      seedTranscript(threadId)
      db.updateAgentSession(session.id, {
        lastSyncedRunOrdinal: 1,
        nativeSessionId: "native",
        deliveredAttachments: { nativeSessionId: "native", attachments: [{ id: "file", name: "file" }] },
      })
      db.saveThreadCompaction({
        threadId,
        compactedThroughMessageId: first.id,
        compactedThroughOrdinal: 1,
        summaryText: "summary",
        estimatedTokens: 5,
      })
      const before = db.getAgentSession(threadId, "builtin")
      const summary = db.getLatestCompaction(threadId)
      const dropped = historyTurn(threadId, "dropped", "failed", true)
      assert.equal(remove(threadId, dropped.id)?.sessionsInvalidated, false)
      assert.deepEqual(db.getAgentSession(threadId, "builtin"), before)
      assert.deepEqual(db.getLatestCompaction(threadId), summary)
      const valid = historyTurn(threadId, "valid", status)
      assert.equal(remove(threadId, valid.id)?.sessionsInvalidated, true)
      const after = db.getAgentSession(threadId, "builtin")!
      assert.equal(project(threadId).activeEntries.length, 2)
      assert.equal(after.nativeSessionId, null)
      assert.equal(after.lastSyncedRunOrdinal, 0)
      assert.equal(db.getLatestCompaction(threadId), null)
    }
  }
})

test("a dropped built-in prompt leaves the session idle and a mixed truncation invalidates it", async (t) => {
  const threadId = db.createThread().id
  t.mock.method(backend, "startTurn", async () => ({
    status: "failed",
    promptDropped: true,
    errorMessage: "provider unavailable",
  }))
  const run = await start(turn(threadId))
  await run.done
  assert.equal(db.getRun(run.runId)?.failedBeforeOutput, true)
  assert.equal(db.getAgentSession(threadId, "builtin")?.status, "idle")
  const user = db.getThreadWithMessages(threadId)!.messages![0]
  assert.equal(user.runFailedBeforeOutput, true)
  db.addMessage(threadId, { role: "user", content: "unlinked", parts: [] })
  assert.equal(db.truncateThreadFromMessageWithMeta(threadId, user.id)?.sessionsInvalidated, true)
})

test("overflow compacts once and resumes the persisted user input without duplication", async (t) => {
  const { id } = db.createThread()
  const session = seedTranscript(id)
  for (const text of ["obsolete", "x".repeat(18000)])
    db.appendTranscriptEntry({
      threadId: id,
      sessionId: session.id,
      entryType: "user_input",
      content: { userText: text, renderedText: text },
    })
  const requests: string[] = []
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    if (url.endsWith("/api/show")) return Response.json({ capabilities: ["completion", "tools"] })
    requests.push(String(init.body))
    if (requests.length === 1)
      return Response.json({ error: "maximum context length exceeded" }, { status: 400 })
    return Response.json({
      message: { role: "assistant", content: requests.length === 2 ? "short summary" : "success" },
      done: true,
    })
  })
  const run = await start(turn(id, "retry this once"))
  await run.done
  assert.equal(run.status, "completed")
  assert.equal(requests.length, 3)
  assert.match(requests[1], /obsolete/)
  assert.match(requests[2], /short summary/)
  assert.equal(requests[2].split("retry this once").length, 2)
  assert.equal(
    db
      .listTranscriptEntries(id, session.id)
      .filter((e) => e.entryType === "user_input" && e.content.userText === "retry this once").length,
    1
  )
})

test("handoff_applied is emitted immediately after run_started so streaming turns display the divider", async (t) => {
  const { id } = db.createThread()
  const rawManager = manager as unknown as {
    handoffHooks: Parameters<typeof manager.registerHandoffHooks>[0] | null
  }
  const previousHooks = rawManager.handoffHooks
  manager.registerHandoffHooks({
    prepareForTurn: async ({ userContent }) => ({
      promptText: `[handoff]\n${userContent}`,
      inlineContextLength: 10,
      handoffId: "h-order-1",
      injectedNatively: false,
      divider: {
        fromAgentName: "OpenCode",
        toAgentName: "Built-in Agent",
        strategy: "delta_since_target_last_seen",
        coveredTurns: 1,
        omittedItems: 0,
      },
    }),
    buildResumeFallback: async () => null,
    markAccepted: () => {},
    markDropped: () => {},
  })
  t.mock.method(backend, "startTurn", async (input: TurnStartInput) => {
    const assistantMessageId = input.assistantMessageId || "assistant-1"
    input.emit({
      type: "run_started",
      runId: input.runId,
      messageId: assistantMessageId,
      model: input.modelId || "mock-runtime",
      provider: input.provider || "ollama",
      agentId: input.agentId,
      runOrdinal: input.runOrdinal,
    })
    input.emit({ type: "text_delta", delta: "hi" })
    return { status: "completed" as const, assistantMessage: { id: assistantMessageId, content: "hi" } }
  })
  try {
    const run = await start(turn(id, "check handoff ordering"))
    await run.done
    const types = run.events.map((entry) => entry.event.type)
    const runStartedIdx = types.indexOf("run_started")
    const handoffIdx = types.indexOf("handoff_applied")
    const deltaIdx = types.indexOf("text_delta")
    assert.equal(runStartedIdx, 0)
    assert.equal(handoffIdx, 1)
    assert.ok(deltaIdx > handoffIdx)
  } finally {
    rawManager.handoffHooks = previousHooks
  }
})
