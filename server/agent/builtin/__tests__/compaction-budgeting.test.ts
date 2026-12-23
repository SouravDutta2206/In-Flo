import assert from "node:assert/strict"
import test from "node:test"
import fs from "node:fs"
import path from "node:path"
import os from "node:os"
import type { Message, AssistantMessage } from "@/server/llm/types"
import { estimateContextTokens } from "@/server/llm/context-estimate"
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "inflo-budget-"))
process.env.INFLO_DATA_DIR = dir
const db = await import("@/server/db")
const {
  runEpochCompaction,
  runEpochCompactionDetailed,
  renderTranscriptEntryForCompaction,
  compactTranscriptForContextWindow,
  shouldCompactTranscript,
} = await import("../compaction/compaction")
test.after(() => {
  db.getDb().close()
  fs.rmSync(dir, { recursive: true, force: true })
})
function fixture() {
  const threadId = db.createThread().id
  const sessionId = db.getOrCreateAgentSession({
    threadId,
    agentId: "builtin",
    driverKind: "builtin",
    workspacePath: null,
  }).id
  const base = { threadId, sessionId, runOrdinal: 1 }
  const user = (userText: string, retrievedEvidence = "") =>
    db.appendTranscriptEntry({
      ...base,
      entryType: "user_input",
      content: { userText, retrievedEvidence, renderedText: retrievedEvidence + userText },
    })
  const entries = () => db.listTranscriptEntries(threadId, sessionId)
  const compact = (keepRecentTokens = 1) =>
    runEpochCompaction({ threadId, provider: "ollama", modelId: "mock-budget", keepRecentTokens })
  return { base, user, entries, compact }
}
test("summary starts with the real request despite long evidence", () => {
  const { user } = fixture()
  const request = "full request ".repeat(300)
  const rendered = renderTranscriptEntryForCompaction(user(request, "x".repeat(9000)))
  assert.ok(rendered.startsWith("USER:\n" + request))
  assert.ok(rendered.length < request.length + 650)
})
test("length stops record usage without replacing the transcript", async (t) => {
  const { base, user, compact, entries } = fixture()
  user("old")
  user("new")
  const before = entries()
  t.mock.method(globalThis, "fetch", async (url: string) =>
    Response.json(
      url.endsWith("/api/show")
        ? { capabilities: ["completion"] }
        : { message: { content: "partial" }, done: true, done_reason: "length" }
    )
  )
  assert.equal(await compact(), null)
  assert.deepEqual(entries(), before)
  assert.equal(
    db.listRequestUsageForThread(base.threadId).find((r) => r.purpose === "compaction")?.stopReason,
    "length"
  )
})
function assistant(files: string[]): AssistantMessage {
  return {
    role: "assistant",
    api: "test",
    provider: "ollama",
    model: "mock-budget",
    timestamp: 1,
    stopReason: "toolUse",
    usage: {
      input: 0,
      output: 0,
      totalTokens: 0,
      cacheRead: 0,
      cacheWrite: 0,
      cost: { input: 0, output: 0, total: 0, cacheRead: 0, cacheWrite: 0 },
    },
    content: files.map((path, i) => ({
      type: "toolCall",
      id: path,
      name: i ? "write_file" : "read_file",
      arguments: { path },
    })),
  }
}
test("cuts before a tool exchange, skips synthetic prompts and carries tracked paths forward", async (t) => {
  const { base, user, compact, entries } = fixture()
  const prompts: string[] = []
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    if (url.endsWith("/api/show")) return Response.json({ capabilities: ["completion"] })
    prompts.push(String(init.body))
    return Response.json({ message: { content: "summary" }, done: true })
  })
  user("old")
  const older = db.appendTranscriptEntry({
    ...base,
    entryType: "assistant_message",
    content: { message: assistant(["a", "b"]) },
  })
  const pair = db.appendTranscriptEntry({
    ...base,
    entryType: "assistant_message",
    content: { message: assistant(["a", "c"]) },
  })
  for (const id of ["a", "c"])
    db.appendTranscriptEntry({
      ...base,
      entryType: "tool_result",
      content: {
        message: {
          role: "toolResult",
          toolCallId: id,
          toolName: "test",
          timestamp: 2,
          isError: false,
          content: [{ type: "text", text: "result" }],
        },
      },
    })
  db.appendTranscriptEntry({
    ...base,
    entryType: "synthetic_continuation",
    content: { text: "synthetic".repeat(200) },
  })
  user("hi")
  assert.ok(await compact(2))
  const first = entries().at(-1)
  assert.ok(first?.entryType === "compaction")
  assert.equal(first.content.keepFromSequence, pair.sequence)
  assert.equal(first.content.compactedThroughEntryId, older.id)
  assert.deepEqual(first.content.trackedFiles, { read: ["a"], modified: ["b"] })
  user("new")
  assert.ok(await compact())
  const second = entries().at(-1)
  assert.ok(second?.entryType === "compaction")
  assert.deepEqual(second.content.trackedFiles, { read: ["a"], modified: ["b", "c"] })
  assert.doesNotMatch(prompts.join(""), /synthetic/)
})
test("provider usage triggers compaction and emergency budgeting reserves tools and images", () => {
  const reply = assistant([])
  reply.usage.totalTokens = 3200
  const current: Message = { role: "user", content: "next", timestamp: 2 }
  assert.ok(shouldCompactTranscript([{ ...current, timestamp: 0 }, reply, current], 4096))
  const messages: Message[] = [
    {
      role: "system",
      content: "rules",
      timestamp: 0,
      toolsAdded: [{ name: "test", description: "d".repeat(4000), parameters: {} }],
    },
    current,
    {
      role: "user",
      timestamp: 3,
      content: [
        { type: "text", text: "[Turn Context]" + "x".repeat(22000) + "User request: keep this" },
        { type: "image", data: "abc", mimeType: "image/png" },
      ],
    },
  ]
  const result = compactTranscriptForContextWindow(messages, 4096)
  assert.ok(estimateContextTokens(result).tokens <= Math.floor(4096 * 0.95))
  assert.match(JSON.stringify(result), /User request: keep this/)
  assert.match(JSON.stringify(result), /image\/png/)
  assert.equal(result[0], messages[0])
})

test("emergency budgeting folds accumulated system patches instead of failing after edits", () => {
  const patches: Message[] = Array.from({ length: 6 }, (_, i) => ({
    role: "system",
    content: "",
    sections: { project_instructions: `rev-${i} ` + "a".repeat(15_000) },
    timestamp: i,
  }))
  const messages: Message[] = [...patches, { role: "user", content: "hello", timestamp: 10 }]
  const result = compactTranscriptForContextWindow(messages, 32_768)
  assert.equal(result.length, messages.length)
})

test("compaction respects context_edit replacements instead of resurrecting original text", async (t) => {
  const { base, user, compact } = fixture()
  const original = user("ORIGINAL_SECRET")
  db.appendTranscriptEntry({
    ...base,
    entryType: "context_edit",
    content: { action: "replace", targetEntryId: original.id, replacementText: "EDITED_SAFE" },
  })
  user("recent")
  let summaryPrompt = ""
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    if (url.endsWith("/api/show")) return Response.json({ capabilities: ["completion"] })
    summaryPrompt = String(init.body)
    return Response.json({ message: { content: "summary" }, done: true })
  })
  assert.ok(await compact(1))
  assert.match(summaryPrompt, /EDITED_SAFE/)
  assert.doesNotMatch(summaryPrompt, /ORIGINAL_SECRET/)
})

test("emergency budgeting preserves genuine user or steering task over synthetic continuations", () => {
  const bigTool: Message = {
    role: "toolResult",
    toolCallId: "t1",
    toolName: "read_file",
    content: [{ type: "text", text: "z".repeat(25_000) }],
    isError: false,
    timestamp: 2,
  }
  const steer: Message = {
    role: "user",
    content: "[Turn Context]\n" + "e".repeat(10_000) + "\n---\nUser steering message:\nKEEP_THIS_STEER_END",
    timestamp: 3,
  }
  const synthetic: Message = {
    role: "user",
    content:
      "Your previous response was cut off by the output length limit before finishing. Continue directly from where you stopped and complete the task.",
    timestamp: 4,
  }
  const result = compactTranscriptForContextWindow(
    [{ role: "system", content: "sys", timestamp: 0 }, bigTool, steer, synthetic],
    4096
  )
  assert.match(JSON.stringify(result), /KEEP_THIS_STEER_END/)
})

test("compaction preserves both ends of long user requests, retries transient chunks, and reports detailed failures", async (t) => {
  const { base, user } = fixture()
  const longReq = "START_GOAL " + "m".repeat(7000) + " END_ACCEPTANCE_CRITERIA"
  const rendered = renderTranscriptEntryForCompaction(user(longReq))
  assert.match(rendered, /START_GOAL/)
  assert.match(rendered, /END_ACCEPTANCE_CRITERIA/)

  user("recent")
  let attempts = 0
  t.mock.method(globalThis, "fetch", async (url: string) => {
    if (url.endsWith("/api/show")) return Response.json({ capabilities: ["completion"] })
    attempts += 1
    if (attempts === 1) return Response.json({ error: "503 service unavailable" }, { status: 503 })
    return Response.json({ message: { content: "truncated" }, done: true, done_reason: "length" })
  })
  const failed = await runEpochCompactionDetailed({
    threadId: base.threadId,
    provider: "ollama",
    modelId: "mock-budget",
    keepRecentTokens: 1,
  })
  assert.equal(attempts, 2)
  assert.equal(failed.status, "failed")
  if (failed.status === "failed") assert.match(failed.reason, /output token limit/i)
})

test("split-turn compaction appends deterministic file lists excluding failed writes and search patterns", async (t) => {
  const { base, user, entries } = fixture()
  const prompts: string[] = []
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    if (url.endsWith("/api/show")) return Response.json({ capabilities: ["completion"] })
    prompts.push(String(init.body))
    return Response.json({ message: { content: "summary body" }, done: true })
  })

  user("turn 1")
  const t1Msg = assistant(["read-only.ts", "edited.ts"])
  t1Msg.content.push(
    { type: "toolCall", id: "grep1", name: "grep_search", arguments: { pattern: "NOT_A_FILE" } },
    { type: "toolCall", id: "badWrite", name: "write_file", arguments: { path: "failed.ts" } }
  )
  db.appendTranscriptEntry({ ...base, entryType: "assistant_message", content: { message: t1Msg } })
  db.appendTranscriptEntry({
    ...base,
    entryType: "tool_result",
    content: {
      message: {
        role: "toolResult",
        toolCallId: "badWrite",
        toolName: "write_file",
        timestamp: 2,
        isError: true,
        content: [{ type: "text", text: "denied" }],
      },
    },
  })
  user("turn 2 active")
  db.appendTranscriptEntry({
    ...base,
    entryType: "assistant_message",
    content: { message: assistant(["edited.ts", "also-edited.ts"]) },
  })
  db.appendTranscriptEntry({
    ...base,
    entryType: "assistant_message",
    content: { message: assistant(["recent-only.ts"]) },
  })

  const outcome = await runEpochCompactionDetailed({
    threadId: base.threadId,
    provider: "ollama",
    modelId: "mock-budget",
    keepRecentTokens: 1,
  })
  assert.equal(outcome.status, "compacted")
  assert.equal(prompts.length, 2)
  assert.match(prompts[1], /in-progress turn prefix/i)
  const compactionEntry = entries().at(-1)
  assert.ok(compactionEntry?.entryType === "compaction")
  assert.deepEqual(compactionEntry.content.trackedFiles, {
    read: ["read-only.ts"],
    modified: ["also-edited.ts", "edited.ts"],
  })
  assert.match(compactionEntry.content.summaryText, /<tracked-files>/)
  assert.doesNotMatch(compactionEntry.content.summaryText, /NOT_A_FILE|failed\.ts/)
})
