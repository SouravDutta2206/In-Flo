import { DatabaseSync } from "node:sqlite"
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

const { documentFilePreview } = await import("@/server/http/document-file-preview")

test("boot skips attachment overrides in memory and only sweeps orphan UUID directories on disk", () => {
  const root = path.join(dir, "override")
  const orphan = path.join(root, crypto.randomUUID())
  const unrelated = path.join(root, "project-backups")
  fs.mkdirSync(orphan, { recursive: true })
  fs.mkdirSync(unrelated)
  fs.writeFileSync(path.join(unrelated, "upload.part"), "preserve")
  const memory = new DatabaseSync(":memory:")
  const disk = new DatabaseSync(path.join(dir, "sweep.db"))
  process.env.INFLO_ATTACHMENTS_DIR = root
  try {
    db.initializeDatabase(memory)
    assert.ok(fs.existsSync(orphan))
    db.initializeDatabase(disk)
    assert.ok(!fs.existsSync(orphan))
    assert.ok(fs.existsSync(path.join(unrelated, "upload.part")))
  } finally {
    delete process.env.INFLO_ATTACHMENTS_DIR
    memory.close()
    disk.close()
  }
})

for (const legacy of [false, true]) {
  test("repeat schema initialization on " + (legacy ? "legacy chat rows" : "empty database"), () => {
    const sql = new DatabaseSync(":memory:")
    try {
      if (legacy)
        sql.exec(`CREATE TABLE document_files (
        id TEXT PRIMARY KEY, bank_id TEXT, thread_id TEXT, name TEXT, tokens INTEGER,
        chunks INTEGER, content_hash TEXT, original_pdf BLOB, uploaded_at TEXT);
        INSERT INTO document_files(id,name,uploaded_at) VALUES ('old','old.pdf','2020-01-01')`)
      for (let i = 0; i < 2; i++) {
        db.initializeDatabase(sql)
        const rows = sql
          .prepare("SELECT storage_ext, attachment_state, page_count, outline_json FROM document_files")
          .all()
        assert.equal(rows.length, legacy ? 1 : 0)
        if (legacy) {
          assert.equal(rows[0].storage_ext, null)
          assert.equal(rows[0].attachment_state, "released")
        }
      }
    } finally {
      sql.close()
    }
  })
}

test("agent session attachment column initializes and migrates idempotently", () => {
  const sql = new DatabaseSync(":memory:")
  try {
    const initialize = () => {
      db.initializeDatabase(sql)
      assert.ok(
        sql
          .prepare("PRAGMA table_info(agent_sessions)")
          .all()
          .some((column) => column.name === "delivered_attachments_json" && column.type === "TEXT")
      )
    }
    initialize()
    sql.exec("ALTER TABLE agent_sessions DROP COLUMN delivered_attachments_json")
    initialize()
    initialize()
  } finally {
    sql.close()
  }
})

test("session attachment snapshots round-trip, reject malformed data and clear on reset and rollback", () => {
  const threadId = db.createThread().id
  const agentId = "test-acp"
  const row = db.getOrCreateAgentSession({ threadId, agentId, driverKind: "acp", workspacePath: null })
  assert.equal(row.deliveredAttachments, null)
  const read = () => db.getAgentSession(threadId, agentId)?.deliveredAttachments
  const deliveredAttachments = { nativeSessionId: "A", attachments: [{ id: "doc", name: "guide.md" }] }
  for (const clear of [
    () => db.resetAgentSessionsForThread(threadId),
    () => db.commitRollbackTransaction(threadId, 0),
  ]) {
    db.updateAgentSession(row.id, { nativeSessionId: "A", deliveredAttachments })
    assert.deepEqual(read(), deliveredAttachments)
    clear()
    assert.equal(read(), null)
  }
  for (const raw of [
    "{",
    '{"nativeSessionId":"","attachments":[]}',
    '{"nativeSessionId":"A","attachments":[null]}',
  ]) {
    db.getDb()
      .prepare("UPDATE agent_sessions SET delivered_attachments_json = ? WHERE id = ?")
      .run(raw, row.id)
    assert.equal(read(), null)
  }
})

test("draft resolution and promotion require the exact owner", async () => {
  const threadId = db.createThread().id
  const file = await ingestChatAttachment("draft.md", Buffer.from("text"), null, "B")
  const input = { threadId, fileIds: [file.id] }
  for (const draftId of ["A", null]) {
    assert.deepEqual(db.resolveThreadAttachments({ ...input, draftId }), [])
    assert.deepEqual(db.promoteChatAttachments({ ...input, draftId }), [])
  }
  assert.equal(db.resolveThreadAttachments({ ...input, draftId: "B" })[0].attachmentState, "staged")
  assert.equal(db.promoteChatAttachments({ ...input, draftId: "B" })[0].threadId, threadId)
  assert.equal(db.getChatAttachmentMeta(file.id)?.draftId, null)
})

test("queue binding only claims submitted draft files and PATCH cannot change staged state", async () => {
  const threadId = db.createThread().id
  const [file, sibling, foreign] = await Promise.all(
    ["A", "A", "B"].map((draftId) => ingestChatAttachment("draft.md", Buffer.from("text"), null, draftId))
  )
  db.bindDraftAttachmentsToThread({ threadId, draftId: "A", fileIds: [file.id, foreign.id] })
  const input = { threadId, fileIds: [file.id, sibling.id, foreign.id] }
  const resolved = db.resolveThreadAttachments(input)
  assert.deepEqual(
    resolved.map((f) => f.id),
    [file.id]
  )
  assert.equal(resolved[0].draftId, null)
  assert.equal(db.setThreadAttachmentState(threadId, file.id, "active"), null)
  assert.equal(db.setThreadAttachmentState(threadId, file.id, "released"), null)
  assert.equal(db.getChatAttachmentMeta(file.id)?.attachmentState, "staged")
  assert.equal(db.promoteChatAttachments(input)[0].attachmentState, "active")
})

test("resending an attachment returns its metadata without reactivating a released document", async () => {
  const threadId = db.createThread().id
  const file = await ingestChatAttachment("history.md", Buffer.from("text"), threadId)
  const input = { threadId, fileIds: [file.id] }
  db.promoteChatAttachments(input)
  db.setThreadAttachmentState(threadId, file.id, "released")
  for (const draftId of [null, "other"]) {
    const [record] = db.promoteChatAttachments({ ...input, draftId })
    assert.equal(record.id, file.id)
    assert.equal(record.attachmentState, "released")
    assert.deepEqual(db.listActiveThreadAttachments(threadId), [])
  }
})

test("cleanup removes only unprotected staged uploads", async () => {
  const threadId = db.createThread().id
  const [active, released, queued, held, discard] = await Promise.all(
    ["active", "released", "queued", "held", "discard"].map((name) =>
      ingestChatAttachment(name + ".md", Buffer.from(name), threadId)
    )
  )
  assert.deepEqual(db.listActiveThreadAttachments(threadId), [])
  db.promoteChatAttachments({ threadId, fileIds: [active.id, released.id] })
  db.setThreadAttachmentState(threadId, released.id, "released")
  db.enqueueMessage({ threadId, content: "pending", files: [queued] })
  assert.deepEqual(db.deleteStagedChatAttachments({ threadId, protectedFileIds: new Set([held.id]) }), [
    discard.id,
  ])
  assert.equal(db.getChatAttachmentMeta(discard.id), null)
  assert.deepEqual(
    [active, released, queued, held].map((f) => db.getChatAttachmentMeta(f.id)?.attachmentState),
    ["active", "released", "staged", "staged"]
  )
})

test("attachment parts reload and rollback preserves active files until clear", async () => {
  const threadId = db.createThread().id
  const files = await Promise.all(
    ["a", "b"].map((name) => ingestChatAttachment(name + ".md", Buffer.from(name), threadId))
  )
  const fileIds = files.map((f) => f.id)
  db.promoteChatAttachments({ threadId, fileIds })
  const parts = db.buildAttachmentMessageParts(files)
  db.addMessage(threadId, { role: "user", content: "Read these", parts })
  assert.deepEqual(
    db.getThreadWithMessages(threadId)?.messages?.[0].parts,
    files.map((f) => ({ type: "attachment", fileId: f.id, kind: "document", name: f.name, pageCount: 1 }))
  )
  db.commitRollbackTransaction(threadId, 0)
  assert.equal(db.getThreadWithMessages(threadId)?.messages?.length, 0)
  assert.deepEqual(new Set(db.listActiveThreadAttachments(threadId).map((f) => f.id)), new Set(fileIds))
  assert.equal(db.releaseAllThreadAttachments(threadId), 2)
  assert.deepEqual(db.listActiveThreadAttachments(threadId), [])
  for (const id of fileIds) assert.equal(db.getChatAttachmentMeta(id)?.attachmentState, "released")
})

test("legacy previews cannot fall back to database content", () => {
  db.getDb().exec(
    "INSERT INTO document_files(id,name,uploaded_at,source_text) VALUES ('legacy','old.md','2020','private')"
  )
  for (const query of ["", "raw=1"])
    assert.equal(documentFilePreview("legacy", new URLSearchParams(query)).status, 404)
})

for (const ext of ["html", "svg"]) {
  test(ext + " previews are inert and raw responses are sandboxed", async () => {
    const content = ext === "html" ? "<h1>Example</h1>" : "<svg><text>Example</text></svg>"
    const file = await ingestChatAttachment("example." + ext, Buffer.from(content))
    const raw = documentFilePreview(file.id, new URLSearchParams("raw=1"))
    assert.equal(raw.headers.get("Cache-Control"), "private, no-store")
    assert.equal(raw.headers.get("Content-Security-Policy"), "sandbox")
    assert.equal(await raw.text(), content)
    const preview = await documentFilePreview(file.id, new URLSearchParams()).json()
    assert.equal(preview.kind, "code")
    assert.equal(preview.content, content)
  })
}

test("an explicit empty selection never clears a whole draft or thread", async () => {
  const threadId = db.createThread().id
  const draftId = "empty-selection"
  const staged = await ingestChatAttachment("thread.md", Buffer.from("a"), threadId)
  const draft = await ingestChatAttachment("draft.md", Buffer.from("b"), null, draftId)
  assert.deepEqual(db.deleteStagedChatAttachments({ threadId, fileIds: [] }), [])
  assert.deepEqual(db.deleteStagedChatAttachments({ draftId, fileIds: [] }), [])
  assert.deepEqual(db.deleteStagedChatAttachments({ threadId }), [staged.id])
  assert.deepEqual(db.deleteStagedChatAttachments({ draftId }), [draft.id])
})

test("uploads warn when text or stripped HTML yields no readable pages", async () => {
  for (const [name, body] of [
    ["empty.txt", "  \n "],
    ["empty.html", "<nav>menu</nav><script>x()</script>"],
  ]) {
    const file = await ingestChatAttachment(name, Buffer.from(body))
    assert.equal(file.pageCount, 0)
    assert.match(file.warnings?.join(" ") ?? "", /no readable text/i)
  }
})

test("cancelling a queued turn reclaims only staged documents without remaining references", async () => {
  const threadId = db.createThread().id
  const [shared, unique, steered] = await Promise.all(
    ["shared", "unique", "steered"].map((name) =>
      ingestChatAttachment(name + ".md", Buffer.from(name), threadId)
    )
  )
  const first = db.enqueueMessage({ threadId, content: "first", files: [unique, shared, steered] })
  const second = db.enqueueMessage({ threadId, content: "second", files: [shared] })
  const cancel = (id: string) => {
    const removed = db.removeQueuedMessage(threadId, id)
    assert.ok(removed)
    return db.deleteStagedChatAttachments({
      threadId,
      fileIds: removed.files.map((file) => file.id),
      protectedFileIds: new Set([steered.id]),
    })
  }
  assert.deepEqual(cancel(first.id), [unique.id])
  assert.equal(db.removeQueuedMessage(threadId, first.id), null)
  assert.deepEqual(cancel(second.id), [shared.id])
  assert.equal(db.getChatAttachmentMeta(steered.id)?.attachmentState, "staged")
})
