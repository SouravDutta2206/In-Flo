import type { TestContext } from "node:test"
import type { DispatchTurnParams } from "@/server/agent/runs/run-contracts"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "inflo-attachments-"))
process.env.INFLO_DATA_DIR = dir
process.env.INFLO_EMBED_OFFLINE = "1"
delete process.env.INFLO_ATTACHMENTS_DIR
const db = await import("@/server/db")
const { ingestChatAttachment } = await import("@/server/attachments/ingest-attachment")

test.after(() => {
  db.getDb().close()
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
})

const { getRunManager } = await import("@/server/agent/runs/run-manager")
const { registerBackendResolver } = await import("@/server/agent/backend")
const { BuiltinPiBackend } = await import("@/server/agent/builtin/builtin-backend")
const { steerRun, removeSteerFromRun } = await import("@/server/agent/interactions/run-interactions")
const { indexFileIntoBank } = await import("@/server/rag/documents")
const { resolveAttachmentReadMode } = await import("@/shared/documents/attachment-mode")
const backend = new BuiltinPiBackend()
registerBackendResolver((id) => (id === backend.id ? backend : null))
const manager = getRunManager()

async function start(threadId: string, options: Partial<DispatchTurnParams> = {}) {
  const result = await manager.dispatchTurn({
    threadId,
    userContent: "Read page 1 about giraffe habitat",
    modelId: "mock-local",
    provider: "ollama",
    space: "chat",
    enabledToolGroups: ["documents"],
    approvalPolicy: "ask",
    workspacePath: null,
    selectedDocumentBanks: [],
    attachedFiles: [],
    attachmentReadMode: "auto",
    ...options,
  })
  assert.equal(result.status, "started")
  return result.liveRun
}

function capture(
  t: TestContext,
  reply: (n: number) => Promise<object> = async () => ({ content: "OK [1]" })
) {
  const prompts: string[] = []
  t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input)
    if (url.endsWith("/api/show")) return Response.json({ capabilities: ["completion", "tools"] })
    const body = JSON.parse(input instanceof Request ? await input.text() : String(init?.body))
    prompts.push(
      body.messages
        .map((m: { content: unknown }) =>
          typeof m.content === "string" ? m.content : JSON.stringify(m.content)
        )
        .join("\n")
    )
    if (url.endsWith("/chat/completions")) {
      const chunk = {
        id: "mock",
        object: "chat.completion.chunk",
        model: "mock-cloud",
        created: 1,
        choices: [{ index: 0, delta: { role: "assistant", content: "OK" }, finish_reason: "stop" }],
      }
      return new Response("data: " + JSON.stringify(chunk) + "\n\ndata: [DONE]\n\n", {
        headers: { "Content-Type": "text/event-stream" },
      })
    }
    assert.ok(url.endsWith("/api/chat"))
    return Response.json({ message: { role: "assistant", ...(await reply(prompts.length)) }, done: true })
  })
  return prompts
}

test("auto follows provider and explicit modes override it", () => {
  assert.equal(resolveAttachmentReadMode("auto", "ollama"), "direct")
  assert.equal(resolveAttachmentReadMode("auto", "openai"), "tools")
  assert.equal(resolveAttachmentReadMode("tools", "ollama"), "tools")
  assert.equal(resolveAttachmentReadMode("direct", "openai"), "direct")
})

for (const [provider, mode] of [
  ["openai", "auto"],
  ["ollama", "tools"],
] as const) {
  test(provider + " with " + mode + " exposes attachment metadata only", async (t) => {
    const threadId = db.createThread().id
    if (provider === "openai")
      db.updateProviderSettings({ provider, apiKey: "mock-only", models: ["mock-cloud"] })
    const file = await ingestChatAttachment(
      "guide.md",
      Buffer.from("# Guide\n\n" + "Introduction ".repeat(25) + "PRIVATE_BODY"),
      threadId
    )
    const prompts = capture(t)
    const run = await start(threadId, {
      provider,
      modelId: provider === "openai" ? "mock-cloud" : "mock-local",
      attachmentReadMode: mode,
      attachedFiles: [file],
    })
    await run.done
    assert.equal(run.status, "completed")
    assert.match(prompts[0], /\[Turn Context\][\s\S]*<attached_document /)
    assert.ok(prompts[0].includes(file.id))
    assert.doesNotMatch(prompts.join(""), /PRIVATE_BODY|### Attached Document Excerpts/)
  })
}

test("Ollama auto includes direct excerpts and preserves independent bank retrieval and citations", async (t) => {
  const threadId = db.createThread().id
  const bank = db.createDocumentBank("Wildlife")
  await indexFileIntoBank(bank.id, "bank.txt", Buffer.from("Giraffe habitat includes savanna grasslands."))
  const file = await ingestChatAttachment(
    "chat.md",
    Buffer.from("Giraffe habitat includes open woodlands."),
    threadId
  )
  const prompts = capture(t, async () => ({ content: "Both [1] [2]" }))
  const run = await start(threadId, {
    attachedFiles: [file],
    selectedDocumentBanks: [{ id: bank.id, name: bank.name }],
  })
  await run.done
  assert.equal(run.status, "completed")
  assert.match(prompts[0], /### Indexed Document Context \(RAG\)[\s\S]*savanna grasslands/)
  assert.match(prompts[0], /### Attached Document Excerpts\s+\[2\][\s\S]*open woodlands/)
  const sources = db.getThreadWithMessages(threadId)?.messages?.at(-1)?.sources
  assert.match(sources?.["1"]?.title ?? "", /bank\.txt/)
  assert.equal(sources!["2"].fileId, file.id)
})

test("mid-run staging stays hidden until delivery, removed steers remain staged", async (t) => {
  const threadId = db.createThread().id
  const started = Promise.withResolvers<void>(),
    finish = Promise.withResolvers<void>()
  const prompts = capture(t, async (n) => {
    if (n === 1) {
      started.resolve()
      await finish.promise
    }
    if (n === 2) return { tool_calls: [{ function: { name: "list_documents", arguments: {} } }] }
    return { content: "OK" }
  })
  const run = await start(threadId, { attachmentReadMode: "tools" })
  await Promise.race([
    started.promise,
    run.done.then(() => {
      throw new Error("Run ended before first request")
    }),
  ])
  const upload = (name: string) => ingestChatAttachment(name + ".md", Buffer.from("# " + name), threadId)
  try {
    const hidden = await upload("unsent")
    const removed = await upload("removed")
    const extra = await upload("delivered")
    await steerRun(run.runId, { content: "ignore", files: [removed], steerId: "discard" })
    assert.equal(removeSteerFromRun(run.runId, "discard"), "removed")
    await steerRun(run.runId, { content: "Read this", files: [extra] })
    assert.deepEqual(db.listActiveThreadAttachments(threadId), [])
    finish.resolve()
    await run.done
    assert.equal(run.status, "completed")
    assert.deepEqual(
      db.listActiveThreadAttachments(threadId).map((f) => f.id),
      [extra.id]
    )
    for (const f of [hidden, removed]) assert.equal(db.getChatAttachmentMeta(f.id)?.attachmentState, "staged")
    assert.doesNotMatch(prompts.join(""), /unsent\.md|removed\.md/)
    assert.doesNotMatch(prompts[0], /delivered\.md/)
    assert.ok(prompts[1].includes('<attached_document id="' + extra.id + '"'))
    assert.match(prompts[2], /delivered\.md \(file_id:/)
    const steer = db
      .getThreadWithMessages(threadId)
      ?.messages?.find((m) => m.role === "user" && m.content === "Read this")
    assert.ok(steer?.parts?.some((p) => p.type === "attachment" && p.fileId === extra.id))
  } finally {
    finish.resolve()
    await run.done
  }
})
