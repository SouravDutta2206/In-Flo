import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

// Isolate SQLite DB in a temporary directory and avoid network model downloads in unit tests
const tmpDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "inflo-rag-test-"))
process.env.INFLO_DATA_DIR = tmpDataDir
delete process.env.INFLO_ATTACHMENTS_DIR
process.env.INFLO_EMBED_OFFLINE = "1"

test.after(async () => {
  try {
    const { getDb } = await import("@/server/db")
    getDb().close()
  } catch {
    // ignore
  }
  try {
    fs.rmSync(tmpDataDir, { recursive: true, force: true })
  } catch {
    // ignore Windows file-handle cleanup timing
  }
})

test("buildChunksFromPages preserves Markdown heading breadcrumbs and ignores fenced code comments", async () => {
  const { buildChunksFromPages } = await import("@/server/rag/documents")
  const md = [
    "# Authentication",
    "Overview of auth.",
    "## OAuth Flow",
    "Use PKCE for native clients.",
    "```bash",
    "# Not a markdown heading",
    "curl https://example.com/token",
    "```",
    "### Token Refresh",
    "Rotate refresh tokens on every use.",
  ].join("\n")

  const { chunks } = buildChunksFromPages("guide.md", [{ page: 1, text: md }])
  assert.equal(chunks.length, 3)
  assert.match(chunks[0].content, /^Section: Authentication\n/)
  assert.match(chunks[1].content, /^Section: Authentication > OAuth Flow\n/)
  assert.match(chunks[1].content, /# Not a markdown heading/)
  assert.match(chunks[2].content, /^Section: Authentication > OAuth Flow > Token Refresh\n/)
  assert.match(chunks[2].embedText, /^guide\.md > Authentication > OAuth Flow > Token Refresh\n/)
})

test("buildChunksFromPages splits code on top-level declarations with file context", async () => {
  const { buildChunksFromPages } = await import("@/server/rag/documents")
  const code = [
    "export function parseToken(raw: string): string {\n  return raw.trim()\n}",
    "export class SessionStore {\n  private map = new Map<string, string>()\n  get(id: string) { return this.map.get(id) }\n}",
  ].join("\n\n")

  const { chunks } = buildChunksFromPages("session.ts", [{ page: 1, text: code }])
  assert.ok(chunks.length >= 1)
  assert.match(chunks[0].embedText, /^File: session\.ts\n/)
  assert.match(chunks[0].content, /parseToken/)
})

test("buildFts5Query sanitizes operators, preserves Unicode tokens, and filters stop words", async () => {
  const { buildFts5Query } = await import("@/server/rag/documents")
  assert.equal(buildFts5Query("how does OAuth2-PKCE work in C++?"), '"oauth2" OR "pkce" OR "work"')
  assert.equal(buildFts5Query("   ???   "), null)
  assert.equal(buildFts5Query("the and or"), '"the" OR "and" OR "or"')
  assert.equal(buildFts5Query("日本語 検索 café हिंदी"), '"日本語" OR "検索" OR "café" OR "हिंदी"')
})

test("concurrent uploads reuse persisted fileId and unscoped uploads do not wipe thread attachments", async () => {
  const { createThread, deleteThread } = await import("@/server/db")
  const { indexChatAttachment, queryDocuments } = await import("@/server/rag/documents")

  const thread = createThread({ title: "Attachment Scope Test", space: "chat" })
  const threadDoc = Buffer.from("Thread-scoped 日本語 ドキュメント content.", "utf-8")
  const unscopedDoc = Buffer.from("Unscoped replacement content.", "utf-8")

  const [a, b] = await Promise.all([
    indexChatAttachment("notes.txt", threadDoc, thread.id),
    indexChatAttachment("notes.txt", threadDoc, thread.id),
  ])
  assert.equal(a.id, b.id, "Concurrent identical uploads should return the same persisted fileId")

  // Uploading same filename without threadId must not delete the thread-scoped attachment
  await indexChatAttachment("notes.txt", unscopedDoc, null)

  const hits = await queryDocuments({
    query: "日本語 ドキュメント",
    fileIds: [a.id],
    topK: 4,
  })
  assert.equal(hits.length, 1)
  assert.match(hits[0].content, /日本語/)

  deleteThread(thread.id)
})

test("clear all only deletes the composer's attachments, even before a thread exists", async (t) => {
  const { createThread, deleteThread, getDb, createDocumentBank, deleteDocumentBank } =
    await import("@/server/db")
  const { indexChatAttachment, clearChatAttachments, deleteChatAttachment, indexFileIntoBank } =
    await import("@/server/rag/documents")
  const saved = createThread()
  const other = createThread()
  const bank = createDocumentBank("Keep")
  const pdf = createTestPdf("\n")
  const retained = await indexChatAttachment("saved.pdf", pdf, saved.id)
  const current = await indexChatAttachment("saved.pdf", pdf, other.id)
  const draft = await indexChatAttachment("draft.pdf", pdf)
  const unrelated = await indexChatAttachment("other.pdf", pdf)
  const bankFile = (await indexFileIntoBank(bank.id, "bank.pdf", pdf)).file
  t.after(() => {
    deleteThread(saved.id)
    deleteThread(other.id)
    deleteDocumentBank(bank.id)
    deleteChatAttachment(draft.id)
    deleteChatAttachment(unrelated.id)
  })
  const exists = (file: { id: string }) =>
    Boolean(getDb().prepare("SELECT original_pdf FROM document_files WHERE id=?").get(file.id))
  clearChatAttachments(null)
  assert.ok([retained, current, draft, unrelated, bankFile].every(exists))
  clearChatAttachments(null, [draft.id, retained.id, bankFile.id])
  assert.equal(exists(draft), false)
  clearChatAttachments(other.id, [current.id, retained.id])
  assert.equal(exists(current), false)
  assert.ok([retained, unrelated, bankFile].every(exists))
  clearChatAttachments(saved.id)
  assert.equal(exists(retained), false)
  assert.ok([unrelated, bankFile].every(exists))
})

test("explicit pages match whole filenames and preserve separately named overlapping files", async (t) => {
  const { createThread, deleteThread } = await import("@/server/db")
  const { indexChatAttachment, queryDocuments } = await import("@/server/rag/documents")
  const thread = createThread()
  t.after(() => deleteThread(thread.id))
  const names = ["report.txt", "annual-report.txt", "Q1 report.txt", "report (2).txt"]
  const files = await Promise.all(
    names.map((name) => indexChatAttachment(name, Buffer.from(name), thread.id))
  )
  const read = async (query: string) =>
    (await queryDocuments({ query, fileIds: files.map((f) => f.id) })).map((hit) => hit.filename)
  assert.deepEqual(await read("Show page 1 of ANNUAL-report.txt."), ["annual-report.txt"])
  assert.deepEqual(await read("Show page 1 of Q1 report.txt"), ["Q1 report.txt"])
  assert.deepEqual(await read("Show page 1 of report (2).txt"), ["report (2).txt"])
  assert.deepEqual((await read("Compare page 1 of annual-report.txt and report.txt")).sort(), [
    "annual-report.txt",
    "report.txt",
  ])
})

test("document tools search enabled banks only while grep_document searches active attachments", async () => {
  const { createDocumentBank, deleteDocumentBank } = await import("@/server/db")
  const { indexFileIntoBank } = await import("@/server/rag/documents")
  const { ingestChatAttachment } = await import("@/server/attachments/ingest-attachment")
  const { deleteAttachmentDir } = await import("@/server/attachments/attachment-sidecar")
  const { deleteStagedChatAttachments } = await import("@/server/db")
  const { createDocumentTools } = await import("@/server/tools/documents/document-tools")
  const { CitationRegistry } = await import("@/server/agent/turns/citation-registry")
  const inactive = createDocumentBank("Inactive bank")
  const enabled = createDocumentBank("Enabled bank")
  const query = "Static knowledge cutoff"
  const attachment = await ingestChatAttachment(
    "proposal.txt",
    Buffer.from(`${query} in the attached proposal.`)
  )
  try {
    await indexFileIntoBank(inactive.id, "inactive.txt", Buffer.from(`${query} in the inactive bank.`))
    await indexFileIntoBank(enabled.id, "enabled.txt", Buffer.from(`${query} in the enabled bank.`))

    const citations = new CitationRegistry()
    const tools = createDocumentTools({
      selectedBankIds: [],
      getAttachedFiles: () => [attachment],
      citations,
    })
    const list = tools.find((t) => t.name === "list_documents")!
    const search = tools.find((t) => t.name === "search_documents")!
    const grep = tools.find((t) => t.name === "grep_document")!

    const listing = JSON.stringify(await list.execute("list", {}))
    assert.match(listing, /proposal\.txt/)
    assert.doesNotMatch(listing, /Inactive bank|Enabled bank/)

    // search_documents is scoped strictly to enabled Document Banks (not chat attachments)
    await search.execute("default", { query })
    await search.execute("explicit", { query, bank_ids: [inactive.id] })
    assert.deepEqual(Object.values(citations.getAll()), [])

    // grep_document searches active chat attachments and cites them
    await grep.execute("grep", { file_id: attachment.id, pattern: "Static knowledge cutoff" })
    assert.deepEqual(
      Object.values(citations.getAll()).map((source) => source.fileId),
      [attachment.id]
    )

    const enabledCitations = new CitationRegistry()
    const scopedTools = createDocumentTools({
      selectedBankIds: [enabled.id],
      getAttachedFiles: () => [attachment],
      citations: enabledCitations,
    })
    const scopedSearch = scopedTools.find((t) => t.name === "search_documents")!
    await scopedSearch.execute("mixed", { query, bank_ids: [inactive.id, enabled.id] })
    assert.deepEqual(
      Object.values(enabledCitations.getAll()).map((source) => source.title),
      ["enabled.txt"]
    )
  } finally {
    deleteAttachmentDir(attachment.id)
    deleteStagedChatAttachments({ fileId: attachment.id })
    deleteDocumentBank(inactive.id)
    deleteDocumentBank(enabled.id)
  }
})

function createTestPdf(contents: string) {
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Count 1 /Kids [3 0 R] >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 300] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    `<< /Length ${contents.length} >>\nstream\n${contents}endstream`,
  ]
  let pdf = "%PDF-1.4\n"
  const offsets = objects.map((object, index) => {
    const offset = pdf.length
    pdf += `${index + 1} 0 obj\n${object}\nendobj\n`
    return `${String(offset).padStart(10, "0")} 00000 n \n`
  })
  const xref = pdf.length
  return Buffer.from(
    `${pdf}xref\n0 6\n0000000000 65535 f \n${offsets.join("")}trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`
  )
}

test("selected PDF pages get stable source numbers even when retrieval misses them or repeats a page", async () => {
  const { CitationRegistry } = await import("@/server/agent/turns/citation-registry")
  const { createDocumentBank, deleteDocumentBank } = await import("@/server/db")
  const { formatRagContext, indexFileIntoBank, queryDocuments, registerPdfSources } =
    await import("@/server/rag/documents")
  const { serializeCitation } = await import("@/shared/chat/composer-citation")
  const bank = createDocumentBank("Papers")
  try {
    const pdf = createTestPdf("BT /F1 14 Tf 20 260 Td (An indexed passage with context.) Tj ET\n")
    const { file } = await indexFileIntoBank(bank.id, "report.pdf", pdf)
    const selected = serializeCitation({
      kind: "pdf",
      documentId: file.id,
      relativePath: file.name,
      page: 1,
      text: "indexed passage",
    })
    const workspace = serializeCitation({
      kind: "pdf",
      workspaceRoot: "D:/Work",
      relativePath: file.name,
      page: 37,
      text: "Unindexed selection",
    })
    const prompt = `Compare ${workspace} with ${selected} and ${workspace}`
    const citations = new CitationRegistry()
    const instructions = registerPdfSources(prompt, citations)
    assert.match(instructions, /pdf-citation-1 → \[1\], pdf-citation-2 → \[2\], pdf-citation-3 → \[1\]/)
    assert.equal(citations.getAll()["1"].pdf?.page, 37)
    const [hit] = await queryDocuments({ bankIds: [bank.id], query: "indexed passage" })
    const nextPage = { ...hit, page: 2, url: "bank://Papers/report.pdf#page=2" }
    const context = formatRagContext([hit, hit, nextPage], citations)
    assert.deepEqual(context.match(/\[\d+\]/g), ["[2]", "[2]", "[3]"])
    const sources = citations.getAll()
    assert.deepEqual(
      Object.values(sources).map((source) => source.url),
      ["report.pdf#page=37", "bank://Papers/report.pdf#page=1", "bank://Papers/report.pdf#page=2"]
    )
    assert.equal(sources["2"].snippet, "indexed passage")
  } finally {
    deleteDocumentBank(bank.id)
  }
})

test("PDF indexing retains the original and identical legacy uploads restore it in place", async () => {
  const { createDocumentBank, deleteDocumentBank, getDb } = await import("@/server/db")
  const { indexFileIntoBank } = await import("@/server/rag/documents")
  const bank = createDocumentBank("PDF originals")
  const pdf = createTestPdf("BT /F1 14 Tf 20 260 Td (A PDF with indexed text.) Tj ET\n")
  const expected = Buffer.from(pdf)
  try {
    const { file } = await indexFileIntoBank(bank.id, "report.pdf", pdf)
    const db = getDb()
    const original = db.prepare("SELECT original_pdf FROM document_files WHERE id = ?")
    const readBytes = () => Buffer.from((original.get(file.id) as { original_pdf: Uint8Array }).original_pdf)
    assert.deepEqual(readBytes(), expected)
    assert.ok(file.chunks > 0)
    db.prepare("UPDATE document_files SET original_pdf = NULL WHERE id = ?").run(file.id)
    const restored = await indexFileIntoBank(bank.id, "report.pdf", pdf)
    assert.equal(restored.file.id, file.id)
    assert.deepEqual(readBytes(), expected)
  } finally {
    deleteDocumentBank(bank.id)
  }
})

test("a PDF attachment with no text can still be opened and deduplicated", async () => {
  const { getDb } = await import("@/server/db")
  const { deleteChatAttachment, indexChatAttachment } = await import("@/server/rag/documents")
  const pdf = createTestPdf("\n")
  const file = await indexChatAttachment("empty-page.pdf", pdf)
  try {
    assert.equal(file.chunks, 0)
    assert.equal((await indexChatAttachment("empty-page.pdf", pdf)).id, file.id)
    const row = getDb().prepare("SELECT original_pdf FROM document_files WHERE id = ?").get(file.id) as {
      original_pdf: Uint8Array
    }
    assert.deepEqual(Buffer.from(row.original_pdf), pdf)
  } finally {
    deleteChatAttachment(file.id)
  }
})

test("offline inference returns no vector instead of caching a lexical substitute", async () => {
  const { dotProduct, embedQuery, clearQueryEmbedCache } = await import("@/server/rag/embeddings/embeddings")
  clearQueryEmbedCache()

  const a = new Float32Array([0.6, 0.8])
  const b = new Float32Array([0.6, 0.8])
  assert.ok(Math.abs(dotProduct(a, b) - 1.0) < 1e-6)

  const v1 = await embedQuery("refresh token rotation")
  const v2 = await embedQuery("  refresh   token rotation  ")
  assert.equal(v1, undefined)
  assert.equal(v2, undefined)
})

test("end-to-end indexing, content-hash dedup, offline BM25, and cache invalidation", async () => {
  const { createDocumentBank, deleteDocumentBank } = await import("@/server/db")
  const { indexFileIntoBank, queryDocuments, deleteFileFromBank, invalidateVectorCache } =
    await import("@/server/rag/documents")

  const bank = createDocumentBank("Engineering Docs")

  const doc1 = Buffer.from(
    [
      "# Deployment Guide",
      "Always run database migrations before starting the Next.js server.",
      "## Error Codes",
      "ERR_SQLITE_BUSY_SNAPSHOT indicates a concurrent write lock timeout.",
    ].join("\n"),
    "utf-8"
  )
  const doc2 = Buffer.from(
    ["# Frontend Styling", "The composer attachment strip collapses after three uploaded documents."].join(
      "\n"
    ),
    "utf-8"
  )

  const first = await indexFileIntoBank(bank.id, "deploy.md", doc1)
  const dup = await indexFileIntoBank(bank.id, "deploy.md", doc1)
  assert.equal(dup.file.id, first.file.id, "Re-uploading identical content should dedup and reuse fileId")

  await indexFileIntoBank(bank.id, "ui.md", doc2)

  // Query for exact error code
  const results = await queryDocuments({
    query: "ERR_SQLITE_BUSY_SNAPSHOT lock timeout",
    bankIds: [bank.id],
    topK: 4,
  })
  assert.ok(results.length >= 1)
  assert.equal(results[0].filename, "deploy.md")
  assert.match(results[0].content, /ERR_SQLITE_BUSY_SNAPSHOT/)
  assert.match(results[0].url, /^bank:\/\/Engineering Docs\/deploy\.md#page=1$/)

  // Delete file and confirm cache invalidation + FTS5 trigger cleanup
  deleteFileFromBank(bank.id, "deploy.md")
  const afterDelete = await queryDocuments({
    query: "ERR_SQLITE_BUSY_SNAPSHOT",
    bankIds: [bank.id],
    topK: 4,
  })
  assert.ok(afterDelete.every((r) => r.filename !== "deploy.md"))

  deleteDocumentBank(bank.id)
  invalidateVectorCache({ bankId: bank.id })
})

test("long Markdown keeps heading ancestry, fences and table headers across the old 4000-character boundary", async () => {
  const { buildChunksFromPages } = await import("@/server/rag/ingestion/chunking")
  const { extractDocumentPages, cleanPdfPages } = await import("@/server/documents/extraction/document-pages")
  const text =
    "# Guide\n" +
    "Paragraph. ".repeat(450) +
    "\n## Config\n```ts\nconst limit = 10\n```\n" +
    "| Option | Default |\n|---|---|\n" +
    "| max_connections | 10 |\n".repeat(80)
  const pages = await extractDocumentPages("guide.md", Buffer.from(text))
  assert.equal(pages.length, 1)
  const { chunks } = buildChunksFromPages("guide.md", pages)
  assert.ok(chunks.some((c) => c.content.includes("```ts\nconst limit = 10\n```")))
  const tables = chunks.filter((c) => c.content.includes("max_connections"))
  assert.ok(tables.length > 1)
  assert.ok(tables.every((c) => c.content.startsWith("Section: Guide > Config\n| Option | Default |")))
  const pdf = cleanPdfPages([
    ["Header", "First", "Footer"],
    [""],
    ["Header", "Third", "Footer"],
    ["Header", "Fourth", "Footer"],
  ])
  assert.deepEqual(pdf, [
    { page: 1, text: "First" },
    { page: 3, text: "Third" },
    { page: 4, text: "Fourth" },
  ])
})

test("selections never swallow question terms, and follow-ups use only the previous subject", async () => {
  const { prepareQuery } = await import("@/server/rag/retrieval/search")
  const { serializeCitation } = await import("@/shared/chat/composer-citation")
  const quote = serializeCitation({
    kind: "pdf",
    documentId: "book",
    relativePath: "book.pdf",
    page: 9,
    text: "Transformer ".repeat(200),
  })
  const query = prepareQuery(quote + " How does this differ from recurrent networks?")
  assert.equal(query.primary, "How does this differ from recurrent networks?")
  assert.match(query.secondary, /Transformer/)
  assert.match(prepareQuery("Explain this " + quote).primary, /Transformer/)
  assert.equal(prepareQuery("What are its limits?", "Explain caching").secondary, "Explain caching")
  assert.equal(prepareQuery("What is gravity?", "Explain caching").secondary, "")
})

test("selected pages, adjacent exceptions and page ranges stay scoped, budgeted and individually citable", async () => {
  const { createDocumentBank, getDb, deleteDocumentBank } = await import("@/server/db")
  const { indexFileIntoBank, queryDocuments, formatRagContext } = await import("@/server/rag/documents")
  const { CitationRegistry } = await import("@/server/agent/turns/citation-registry")
  const { serializeCitation } = await import("@/shared/chat/composer-citation")
  const bank = createDocumentBank("Contracts")
  try {
    const pdf = createTestPdf("BT /F1 12 Tf 20 240 Td (Written notice required.) Tj ET\n")
    const { file } = await indexFileIntoBank(bank.id, "terms.pdf", pdf)
    const db = getDb()
    db.prepare(
      `INSERT INTO document_chunks (id,file_id,bank_id,filename,page,chunk_index,content,embedding)
      SELECT 'exception',file_id,bank_id,filename,2,1,'Except in cases of fraud.',embedding FROM document_chunks WHERE file_id=?`
    ).run(file.id)
    const search = (query: string, tokenBudget = 2500) =>
      queryDocuments({ bankIds: [bank.id], query, tokenBudget })
    const quote = serializeCitation({
      kind: "pdf",
      documentId: file.id,
      relativePath: file.name,
      page: 1,
      text: "Written notice",
    })
    const hits = await search(quote + " Explain")
    assert.deepEqual(
      hits.map((h) => h.page),
      [1, 2]
    )
    const registry = new CitationRegistry()
    formatRagContext(hits, registry)
    assert.equal(registry.getAll()["2"].pdf?.page, 2)
    assert.deepEqual(
      (await search("pages 1-2")).map((h) => h.page),
      [1, 2]
    )
    assert.deepEqual(
      (await search("What does page 2 say?")).map((h) => h.page),
      [2]
    )
    assert.deepEqual(await search("page 37"), [])
    assert.deepEqual(await search("nonexistentquasar"), [])
    assert.deepEqual(await queryDocuments({ query: quote, fileIds: [file.id] }), [])
    const tiny = await search("written notice", 27)
    assert.equal(tiny.length, 1)
    assert.ok(formatRagContext(tiny, new CitationRegistry()).length <= 27 * 3.5)
    db.prepare("UPDATE document_chunks SET content=? WHERE file_id=? AND page=1").run(
      "long passage ".repeat(60),
      file.id
    )
    const comparison = await search("Compare pages 1 and 2", 120)
    assert.deepEqual(
      comparison.map((hit) => hit.page),
      [1, 2]
    )
    assert.match(comparison[1].content, /fraud/)
    assert.ok(formatRagContext(comparison, new CitationRegistry()).length <= 120 * 3.5)
    await indexFileIntoBank(bank.id, "other.pdf", pdf)
    const pair = await search("Compare page 1 of terms.pdf and other.pdf", 120)
    assert.deepEqual(pair.map((hit) => hit.filename).sort(), ["other.pdf", "terms.pdf"])
    const followUp = await queryDocuments({
      bankIds: [bank.id],
      query: "What about page 2?",
      previous: "Read the agreement",
      priorFileIds: [file.id],
    })
    assert.deepEqual(
      followUp.map((hit) => hit.page),
      [2]
    )
  } finally {
    deleteDocumentBank(bank.id)
  }
})

test("neighbors merge without overlap and same-name files remain independently searchable", async () => {
  const { createDocumentBank, deleteDocumentBank } = await import("@/server/db")
  const { indexFileIntoBank, queryDocuments } = await import("@/server/rag/documents")
  const banks = [createDocumentBank("Red"), createDocumentBank("Blue")]
  try {
    const text = "preceding ".repeat(60) + "unique overlap marker " + "surrounding ".repeat(50)
    for (const bank of banks) await indexFileIntoBank(bank.id, "report.txt", Buffer.from(text))
    const hits = await queryDocuments({
      query: "Compare unique overlap marker",
      bankIds: banks.map((b) => b.id),
    })
    assert.equal(hits.length, 2)
    assert.notEqual(hits[0].fileId, hits[1].fileId)
    assert.ok(hits.every((hit) => hit.content === text.trim()))
  } finally {
    banks.forEach((b) => deleteDocumentBank(b.id))
  }
})

test("read and outline tools reject out-of-scope IDs and paginate within the enabled file", async () => {
  const { indexChatAttachment, deleteChatAttachment } = await import("@/server/rag/documents")
  const { createDocumentTools } = await import("@/server/tools/documents/document-tools")
  const { CitationRegistry } = await import("@/server/agent/turns/citation-registry")
  const file = await indexChatAttachment(
    "outline.md",
    Buffer.from(Array.from({ length: 12 }, (_, i) => "# Part " + i + "\nbody " + i).join("\n"))
  )
  const other = await indexChatAttachment("private.txt", Buffer.from("Private data"))
  try {
    const citations = new CitationRegistry()
    const tools = createDocumentTools({ selectedBankIds: [], attachedFiles: [file], citations })
    const execute = async (name: string, file_id: string, offset = 0) =>
      JSON.stringify((await tools.find((t) => t.name === name)!.execute("test", { file_id, offset })).content)
    for (const name of ["read_document", "get_document_outline"]) {
      assert.match(await execute(name, other.id), /unavailable/)
    }
    assert.match(await execute("get_document_outline", file.id), /offset 11 .*Part 11/)
    assert.match(await execute("read_document", file.id), /Continue with offset 10/)
    assert.match(await execute("read_document", file.id, 10), /body 11/)
    assert.equal(Object.keys(citations.getAll()).length, 1)
  } finally {
    deleteChatAttachment(file.id)
    deleteChatAttachment(other.id)
  }
})

test("versioned migration rebuilds from retained originals and preserves IDs without fabricating vectors", async () => {
  const { getDb } = await import("@/server/db")
  const { indexChatAttachment, deleteChatAttachment, queryDocuments } = await import("@/server/rag/documents")
  const { INDEX_VERSION, scheduleIndexRefresh } = await import("@/server/rag/ingestion/indexing")
  const file = await indexChatAttachment("legacy.txt", Buffer.from("Original evidence"))
  const db = getDb()
  try {
    db.prepare("UPDATE document_files SET index_version=0,embedding_model='legacy' WHERE id=?").run(file.id)
    db.prepare("UPDATE document_chunks SET content='stale',embedding=x'00000000' WHERE file_id=?").run(
      file.id
    )
    await scheduleIndexRefresh(file.id)
    const row = db
      .prepare(
        `SELECT index_version,embedding_model,length(embedding) AS size
      FROM document_files f JOIN document_chunks c ON c.file_id=f.id WHERE f.id=?`
      )
      .get(file.id)
    assert.deepEqual({ ...row }, { index_version: INDEX_VERSION, embedding_model: null, size: 0 })
    assert.equal(
      (await queryDocuments({ fileIds: [file.id], query: "original" }))[0].content,
      "Original evidence"
    )
    db.prepare("UPDATE document_files SET index_version=0,source_text=NULL WHERE id=?").run(file.id)
    await scheduleIndexRefresh(file.id)
    assert.equal((await queryDocuments({ fileIds: [file.id], query: "original" }))[0].fileId, file.id)
    const restored = await indexChatAttachment(file.name, Buffer.from("Original evidence"))
    assert.equal(restored.id, file.id)
  } finally {
    deleteChatAttachment(file.id)
  }
})

test("punctuated identifiers outrank token-equivalent distractors even after long instructions", async () => {
  const { createDocumentBank, deleteDocumentBank } = await import("@/server/db")
  const { indexFileIntoBank, queryDocuments } = await import("@/server/rag/documents")
  const bank = createDocumentBank("Identifiers")
  try {
    await indexFileIntoBank(bank.id, "one.txt", Buffer.from("ERR-42 ERR-42 ERR-42"))
    await indexFileIntoBank(bank.id, "two.txt", Buffer.from("Resolver failed with ERR_42"))
    const prefix =
      "Explain exactly which issue caused our running application unexpected failures during the last scheduled deployment including possible causes related services obvious warnings expected behavior and any relevant recommendations regarding "
    const [best] = await queryDocuments({ bankIds: [bank.id], query: prefix + "ERR_42" })
    assert.equal(best.filename, "two.txt")
  } finally {
    deleteDocumentBank(bank.id)
  }
})

test("agent turn shares source IDs across automatic retrieval, optional page reads and persisted replies", async (t) => {
  const { runAgentTurn } = await import("@/server/agent/builtin/run-turn")
  const { createThread, deleteThread, getThreadWithMessages } = await import("@/server/db")
  const { ingestChatAttachment } = await import("@/server/attachments/ingest-attachment")
  const { serializeCitation } = await import("@/shared/chat/composer-citation")
  const thread = createThread({ space: "chat" })
  t.after(() => deleteThread(thread.id))
  const selected = await ingestChatAttachment(
    "report.pdf",
    createTestPdf("BT /F1 12 Tf 20 240 Td (Shipping takes five days.) Tj ET\n"),
    thread.id
  )
  const extra = await ingestChatAttachment(
    "exception.txt",
    Buffer.from("Rush orders arrive tomorrow."),
    thread.id
  )
  const quote = serializeCitation({
    kind: "pdf",
    relativePath: selected.name,
    documentId: selected.id,
    page: 1,
    text: "Shipping takes five days.",
  })
  const requests: string[] = []
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    if (url.endsWith("/api/show")) return Response.json({ capabilities: ["completion", "tools"] })
    assert.ok(url.endsWith("/api/chat"))
    const body = JSON.parse(String(init.body))
    requests.push(body.messages.at(-1).content)
    const message =
      requests.length === 1
        ? { tool_calls: [{ function: { name: "read_document", arguments: { file_id: extra.id, page: 1 } } }] }
        : { content: "Standard shipping takes five days [1]. Rush orders arrive tomorrow [2]." }
    return Response.json({ message: { role: "assistant", ...message }, done: true })
  })
  const result = await runAgentTurn({
    threadId: thread.id,
    userContent: "Explain shipping timeline " + quote,
    modelId: "test-docs",
    provider: "ollama",
    space: "chat",
    enabledToolGroups: ["documents"],
    approvalPolicy: "ask",
    workspacePath: null,
    selectedDocumentBanks: [],
    attachedFiles: [selected, extra],
    signal: new AbortController().signal,
    emit() {},
  })
  assert.equal(result.status, "completed")
  assert.equal(requests.length, 2)
  assert.match(requests[0], /pdf-citation-1 → \[1\]/)
  assert.match(requests[0], /\[1\] Source: report\.pdf/)
  assert.doesNotMatch(requests[0], /Rush orders/)
  assert.match(requests[1], /\[2\] Source: exception\.txt/)
  const reloaded = getThreadWithMessages(thread.id)
  assert.equal(reloaded?.title, "Explain shipping timeline")
  assert.equal(reloaded?.messages?.[0].content, "Explain shipping timeline " + quote)
  const saved = reloaded?.messages?.at(-1)
  assert.equal(saved?.sources?.["1"].pdf?.page, 1)
  assert.equal(saved?.sources?.["1"].selected, true)
  assert.equal(saved?.sources?.["2"].fileId, extra.id)
})

test("Office attachments retain original bytes on disk and reopen in the same viewer without RAG chunks", async (t) => {
  const { default: JSZip } = await import("jszip")
  const { ingestChatAttachment } = await import("@/server/attachments/ingest-attachment")
  const { deleteAttachmentDir } = await import("@/server/attachments/attachment-sidecar")
  const { createDocumentBank, deleteDocumentBank, deleteStagedChatAttachments, getDb } =
    await import("@/server/db")
  const { indexFileIntoBank } = await import("@/server/rag/documents")
  const { documentFilePreview } = await import("@/server/http/document-file-preview")
  const zip = new JSZip()
  zip.file(
    "word/document.xml",
    '<w:document xmlns:w="urn:word"><w:body><w:p><w:r><w:t>Golden kiwi</w:t></w:r></w:p></w:body></w:document>'
  )
  const bytes = await zip.generateAsync({ type: "nodebuffer" })
  const file = await ingestChatAttachment("fruit.docx", bytes)
  t.after(() => {
    deleteStagedChatAttachments({ fileId: file.id })
    deleteAttachmentDir(file.id)
  })
  assert.equal((await documentFilePreview(file.id, new URLSearchParams()).json()).kind, "docx")
  const raw = documentFilePreview(file.id, new URLSearchParams("raw=1"))
  assert.equal(raw.headers.get("Cache-Control"), "private, no-store")
  assert.deepEqual(Buffer.from(await raw.arrayBuffer()), bytes)
  assert.equal(
    getDb().prepare("SELECT COUNT(*) AS cnt FROM document_chunks WHERE file_id=?").get(file.id)?.cnt,
    0
  )

  const indexed = await ingestChatAttachment("fruit.csv", Buffer.from("fruit,count\nkiwi,3\n"))
  t.after(() => {
    deleteStagedChatAttachments({ fileId: indexed.id })
    deleteAttachmentDir(indexed.id)
  })
  assert.equal((await documentFilePreview(indexed.id, new URLSearchParams()).json()).kind, "csv")

  const indexedJson = await ingestChatAttachment("fruit.json", Buffer.from('{"fruit":"kiwi"}'))
  t.after(() => {
    deleteStagedChatAttachments({ fileId: indexedJson.id })
    deleteAttachmentDir(indexedJson.id)
  })
  const jsonPreview = await documentFilePreview(indexedJson.id, new URLSearchParams()).json()
  assert.equal(jsonPreview.kind, "code")
  assert.equal(jsonPreview.language, "json")

  // Document Bank Office files continue indexing into document_chunks and previewing via DB BLOBs.
  const bank = createDocumentBank("Office Bank")
  t.after(() => deleteDocumentBank(bank.id))
  const { file: bankFile } = await indexFileIntoBank(bank.id, "bank-fruit.docx", bytes)
  assert.equal((await documentFilePreview(bankFile.id, new URLSearchParams()).json()).kind, "docx")
  assert.ok(
    getDb()
      .prepare("SELECT 1 FROM document_chunks WHERE file_id=? AND content LIKE ?")
      .get(bankFile.id, "%Golden kiwi%")
  )
})

test("document package migration preserves prior text and PDF rows on repeated initialization", async () => {
  const { DatabaseSync } = await import("node:sqlite")
  const { initializeDatabase } = await import("@/server/db/schema/initialize")
  const db = new DatabaseSync(":memory:")
  try {
    db.exec(
      "CREATE TABLE document_files (id TEXT PRIMARY KEY, bank_id TEXT, thread_id TEXT, name TEXT NOT NULL, tokens INTEGER DEFAULT 0, chunks INTEGER DEFAULT 0, content_hash TEXT, original_pdf BLOB, source_text TEXT, uploaded_at TEXT NOT NULL)"
    )
    db.prepare(
      "INSERT INTO document_files(id,name,original_pdf,source_text,uploaded_at) VALUES(?,?,?,?,?)"
    ).run("pdf", "original.pdf", Buffer.from("prior PDF"), null, "2025")
    db.prepare(
      "INSERT INTO document_files(id,name,original_pdf,source_text,uploaded_at) VALUES(?,?,?,?,?)"
    ).run("text", "original.txt", null, "prior text", "2025")
    initializeDatabase(db)
    initializeDatabase(db)
    const rows = db
      .prepare("SELECT id,original_pdf,original_document,source_text FROM document_files ORDER BY id")
      .all()
    assert.equal(rows.length, 2)
    assert.equal(Buffer.from(rows[0].original_pdf as Uint8Array).toString(), "prior PDF")
    assert.equal(rows[1].source_text, "prior text")
    assert.ok(rows.every((row) => row.original_document === null))
  } finally {
    db.close()
  }
})
