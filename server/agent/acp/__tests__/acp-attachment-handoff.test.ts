import type { AcpAttachmentSessionState } from "@/server/agent/acp/attachments/acp-document-delivery"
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

const {
  hydrateAcpAttachmentSessionState,
  snapshotAcpAttachmentSessionState,
  injectAcpDocumentDelivery,
  prepareAcpPromptDocuments,
  prepareAcpDocumentDelivery,
} = await import("@/server/agent/acp/attachments/acp-document-delivery")
const { buildAcpAgentInstructions, wrapAcpPromptWithInstructions } =
  await import("@/server/agent/builtin/instructions")
const { AcpClientCallbackManager } = await import("@/server/agent/acp/connection/client-callbacks")
const { getAttachmentDiskPaths, writeAttachmentFiles } =
  await import("@/server/attachments/attachment-sidecar")

async function activate(threadId: string, name: string, body: string) {
  const file = await ingestChatAttachment(name, Buffer.from(body), threadId)
  return db.promoteChatAttachments({ threadId, fileIds: [file.id] })[0]
}

function emptySession(nativeSessionId: string): AcpAttachmentSessionState {
  return {
    nativeSessionId,
    trackedNativeSessionId: null,
    deliveredAttachmentIds: new Set(),
    knownActiveAttachmentIds: new Set(),
    knownActiveAttachmentNames: new Map(),
  }
}

test("ACP restores delivered documents and pending release notices after eviction", async () => {
  const threadId = db.createThread().id
  const agentId = "test-acp"
  const row = db.getOrCreateAgentSession({ threadId, agentId, driverKind: "acp", workspacePath: null })
  const doc = await activate(threadId, "guide.md", "# Guide")
  const active = () => db.listActiveThreadAttachments(threadId)
  const first = emptySession("A")
  prepareAcpDocumentDelivery(first, active()).commitDelivery()
  db.updateAgentSession(row.id, {
    nativeSessionId: "A",
    deliveredAttachments: snapshotAcpAttachmentSessionState(first),
  })
  const persisted = db.getAgentSession(threadId, agentId)?.deliveredAttachments
  const resumed = emptySession("A")
  hydrateAcpAttachmentSessionState(resumed, persisted)
  assert.equal(prepareAcpDocumentDelivery(resumed, active()).prefixText, "")

  const replacement = emptySession("B")
  hydrateAcpAttachmentSessionState(replacement, persisted)
  assert.deepEqual(prepareAcpDocumentDelivery(replacement, active()).toDeliverIds, [doc.id])

  db.setThreadAttachmentState(threadId, doc.id, "released")
  const afterRelease = emptySession("A")
  hydrateAcpAttachmentSessionState(afterRelease, persisted)
  const release = prepareAcpDocumentDelivery(afterRelease, active())
  assert.equal(release.prefixText, "[Note: Previously attached document(s) released by user: guide.md.]")
  release.commitDelivery()
  hydrateAcpAttachmentSessionState(afterRelease, persisted)
  assert.deepEqual(snapshotAcpAttachmentSessionState(afterRelease), { nativeSessionId: "A", attachments: [] })
})

test("ACP handoff retries failed prompts, commits deltas and resets on session replacement", async () => {
  const threadId = db.createThread().id
  const html = await activate(threadId, "guide.html", "<h1>Guide</h1>")
  // ACP consumes disk paths and extracted pages, independent of the binary parser.
  for (const ext of [".docx", ".pdf"]) {
    const id = crypto.randomUUID()
    writeAttachmentFiles(id, ext, Buffer.from("original"), [{ page: 1, kind: "page", markdown: "Guide" }])
    db.saveChatDocumentMeta({
      id,
      threadId,
      name: "guide" + ext,
      storageExt: ext,
      tokens: 2,
      pageCount: 1,
      outline: [],
    })
    db.promoteChatAttachments({ threadId, fileIds: [id] })
  }
  await activate(threadId, "data.json", '{"x":1}')
  await activate(threadId, "notes.md", "# Notes")
  await activate(threadId, "icon.svg", "<svg><text>Icon</text></svg>")
  const session = emptySession("first")
  const active = () => db.listActiveThreadAttachments(threadId)
  const prepare = () => prepareAcpDocumentDelivery(session, active())
  const failed = prepare()
  const retry = prepare()
  assert.equal(retry.prefixText, failed.prefixText)
  assert.deepEqual(
    retry.toDeliverIds,
    active().map((f) => f.id)
  )
  for (const file of active()) {
    const paths = getAttachmentDiskPaths(file.id, file.storageExt!, /\.(html|docx|pdf)$/.test(file.name))
    const line = retry.prefixText.split("\n").find((l) => l.includes('name="' + file.name + '"'))
    assert.ok(line?.includes('path="' + paths.originalPath + '"'))
    if (paths.markdownPath) assert.ok(line?.includes('markdown="' + paths.markdownPath + '"'))
    else assert.ok(!line?.includes("markdown="))
  }
  retry.commitDelivery()
  assert.equal(prepare().prefixText, "")
  const extra = await activate(threadId, "extra.md", "more")
  const delta = prepare()
  assert.deepEqual(delta.toDeliverIds, [extra.id])
  assert.match(delta.prefixText, /extra\.md/)
  assert.equal(delta.prefixText.match(/<document /g)?.length, 1)
  delta.commitDelivery()
  db.setThreadAttachmentState(threadId, html.id, "released")
  const release = prepare()
  assert.equal(release.prefixText, "[Note: Previously attached document(s) released by user: guide.html.]")
  release.commitDelivery()
  assert.equal(prepare().prefixText, "")
  db.setThreadAttachmentState(threadId, html.id, "active")
  const again = prepare()
  assert.deepEqual(again.toDeliverIds, [html.id])
  assert.match(again.prefixText, /guide\.html/)
  again.commitDelivery()
  session.nativeSessionId = "replacement"
  assert.deepEqual(
    prepare().toDeliverIds,
    active().map((f) => f.id)
  )
})

test("ACP callbacks allow only read access to current active thread files outside workspace", async () => {
  const threadId = db.createThread().id
  const file = await activate(threadId, "scope.html", "<p>Scoped content</p>")
  const paths = getAttachmentDiskPaths(file.id, ".html", true)
  const workspace = path.join(dir, "workspace")
  fs.mkdirSync(workspace)
  const manager = new AcpClientCallbackManager(workspace)
  const outside = path.join(dir, "private.txt")
  fs.writeFileSync(outside, "private")
  const turn = {
    runId: "test",
    approvalPolicy: "ask" as const,
    signal: new AbortController().signal,
    emit: () => {},
  }
  manager.setActiveTurn({ ...turn, threadId: db.createThread().id })
  await assert.rejects(manager.readTextFile({ path: paths.originalPath }))
  manager.setActiveTurn({ ...turn, threadId })
  await assert.rejects(manager.readTextFile({ path: outside }))
  for (const target of [paths.originalPath, paths.markdownPath!]) {
    const read = await manager.readTextFile({ path: target })
    assert.match(read.content, /Scoped content/)
    await assert.rejects(manager.writeTextFile({ path: target, content: "forbidden" }))
  }
  db.setThreadAttachmentState(threadId, file.id, "released")
  for (const target of [paths.originalPath, paths.markdownPath!])
    await assert.rejects(manager.readTextFile({ path: target }))
})

test("ACP handoff injects <attached_documents> after history and inside <user_request>", () => {
  const handoffPrefix =
    "Provider context handoff (full_thread_summary).\n\n[Historical user]\nhi\n\nUser message:\n"
  const fullPrompt = `${handoffPrefix}explain page faults`
  const deliveryPrefix = `<attached_documents note="Active">\n  <document name="DesignUnixOs.pdf" pages="484" path="/tmp/a.pdf" markdown="/tmp/a.md" />\n</attached_documents>`
  const injected = injectAcpDocumentDelivery(fullPrompt, deliveryPrefix, handoffPrefix.length)
  const wrapped = wrapAcpPromptWithInstructions({
    prompt: injected,
    instructions: buildAcpAgentInstructions({ harness: "Codex", workspacePath: dir }),
  })
  const instrIdx = wrapped.text.indexOf("<in_flo_instructions>")
  const reqIdx = wrapped.text.indexOf("<user_request>")
  const handoffIdx = wrapped.text.indexOf("Provider context handoff", reqIdx)
  const docsIdx = wrapped.text.indexOf("<attached_documents", reqIdx)
  const userIdx = wrapped.text.indexOf("User message:\nexplain page faults", reqIdx)
  assert.ok(instrIdx >= 0 && reqIdx > instrIdx)
  assert.ok(handoffIdx > reqIdx)
  assert.ok(docsIdx > handoffIdx)
  assert.ok(userIdx > docsIdx)
  assert.match(wrapped.text, /Attached documents/)
})

test("native ACP commands defer both documents and releases until an ordinary prompt succeeds", async () => {
  const threadId = db.createThread().id
  const session = emptySession("native")
  const previous = await activate(threadId, "old.md", "old")
  prepareAcpDocumentDelivery(session, [previous]).commitDelivery()
  db.setThreadAttachmentState(threadId, previous.id, "released")
  const next = await activate(threadId, "new.md", "new")
  const command = prepareAcpPromptDocuments(session, threadId, " /status", 0, false)
  assert.deepEqual(command, { prompt: " /status", delivery: null })
  const rejected = prepareAcpPromptDocuments(session, threadId, "read", 0, false)
  assert.deepEqual(rejected.delivery?.toDeliverIds, [next.id])
  const replacement = prepareAcpPromptDocuments(session, threadId, "/status\nfollow up", 0, true)
  assert.deepEqual(replacement.delivery?.newlyReleasedIds, [previous.id])
  assert.match(replacement.prompt, /new\.md/)
  replacement.delivery?.commitDelivery()
  assert.equal(prepareAcpPromptDocuments(session, threadId, "again", 0, false).prompt, "again")
})
