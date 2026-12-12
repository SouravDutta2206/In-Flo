import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

// Isolate SQLite DB in a temporary directory and avoid network model downloads in unit tests
const tmpDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "inflo-rag-test-"))
process.env.INFLO_DATA_DIR = tmpDataDir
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

test("document tools search attachments and enabled banks even when an inactive bank ID is supplied", async () => {
  const { createDocumentBank, deleteDocumentBank } = await import("@/server/db")
  const { indexChatAttachment, indexFileIntoBank, deleteChatAttachment } = await import("@/server/rag/documents")
  const { createDocumentTools } = await import("@/server/tools/knowledge")
  const { CitationRegistry } = await import("@/server/agent/runtime-store")
  const inactive = createDocumentBank("Inactive bank")
  const enabled = createDocumentBank("Enabled bank")
  const query = "Static knowledge cutoff"
  const attachment = await indexChatAttachment("proposal.txt", Buffer.from(`${query} in the attached proposal.`))
  try {
    await indexFileIntoBank(inactive.id, "inactive.txt", Buffer.from(`${query} in the inactive bank.`))
    await indexFileIntoBank(enabled.id, "enabled.txt", Buffer.from(`${query} in the enabled bank.`))

    const citations = new CitationRegistry()
    const [list, search] = createDocumentTools({ selectedBankIds: [], attachedFiles: [attachment], citations })
    const listing = JSON.stringify(await list.execute("list", {}))
    assert.match(listing, /proposal\.txt/)
    assert.doesNotMatch(listing, /Inactive bank|Enabled bank/)

    await search.execute("default", { query })
    await search.execute("explicit", { query, bank_ids: [inactive.id] })
    assert.deepEqual(Object.values(citations.getAll()).map((source) => source.title), ["proposal.txt"])

    const enabledCitations = new CitationRegistry()
    const [, scopedSearch] = createDocumentTools({
      selectedBankIds: [enabled.id], attachedFiles: [attachment], citations: enabledCitations,
    })
    await scopedSearch.execute("mixed", { query, bank_ids: [inactive.id, enabled.id] })
    assert.deepEqual(Object.values(enabledCitations.getAll()).map((source) => source.title).sort(), ["enabled.txt", "proposal.txt"])
  } finally {
    deleteChatAttachment(attachment.id)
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
  return Buffer.from(`${pdf}xref\n0 6\n0000000000 65535 f \n${offsets.join("")}trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`)
}

test("selected PDF pages get stable source numbers even when retrieval misses them or repeats a page", async () => {
  const { CitationRegistry } = await import("@/server/agent/runtime-store")
  const { createDocumentBank, deleteDocumentBank } = await import("@/server/db")
  const { formatRagContext, indexFileIntoBank, queryDocuments, registerPdfSources } = await import("@/server/rag/documents")
  const { citationsForRetrieval, serializeCitation } = await import("@/lib/composer-citation")
  const bank = createDocumentBank("Papers")
  try {
    const pdf = createTestPdf("BT /F1 14 Tf 20 260 Td (An indexed passage with context.) Tj ET\n")
    const { file } = await indexFileIntoBank(bank.id, "report.pdf", pdf)
    const selected = serializeCitation({
      kind: "pdf", documentId: file.id, relativePath: file.name, page: 1, text: "indexed passage",
    })
    const workspace = serializeCitation({
      kind: "pdf", workspaceRoot: "D:/Work", relativePath: file.name, page: 37, text: "Unindexed selection",
    })
    const prompt = `Compare ${workspace} with ${selected} and ${workspace}`
    const citations = new CitationRegistry()
    const instructions = registerPdfSources(prompt, citations)
    assert.match(instructions, /pdf-citation-1 → \[1\], pdf-citation-2 → \[2\], pdf-citation-3 → \[1\]/)
    assert.match(citationsForRetrieval(prompt), /Unindexed selection with indexed passage/)
    const [hit] = await queryDocuments({ bankIds: [bank.id], query: "indexed passage" })
    const nextPage = { ...hit, page: 2, url: "bank://Papers/report.pdf#page=2" }
    const context = formatRagContext([hit, hit, nextPage], citations)
    assert.deepEqual(context.match(/\[\d+\]/g), ["[2]", "[2]", "[3]"])
    const sources = citations.getAll()
    assert.deepEqual(Object.values(sources).map(source => source.url), [
      "report.pdf#page=37", "bank://Papers/report.pdf#page=1", "bank://Papers/report.pdf#page=2",
    ])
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
    const row = getDb().prepare("SELECT original_pdf FROM document_files WHERE id = ?")
      .get(file.id) as { original_pdf: Uint8Array }
    assert.deepEqual(Buffer.from(row.original_pdf), pdf)
  } finally {
    deleteChatAttachment(file.id)
  }
})

test("dotProduct and embedQuery LRU cache work cleanly", async () => {
  const { dotProduct, embedQuery, clearQueryEmbedCache } = await import("@/server/rag/embeddings")
  clearQueryEmbedCache()

  const a = new Float32Array([0.6, 0.8])
  const b = new Float32Array([0.6, 0.8])
  assert.ok(Math.abs(dotProduct(a, b) - 1.0) < 1e-6)

  const v1 = await embedQuery("refresh token rotation")
  const v2 = await embedQuery("  refresh   token rotation  ")
  assert.equal(v1, v2, "Normalized identical queries should hit LRU cache and return same Float32Array")
})

test("end-to-end indexing, content-hash dedup, FTS5+dense hybrid RRF, and cache invalidation", async () => {
  const { createDocumentBank, deleteDocumentBank } = await import("@/server/db")
  const {
    indexFileIntoBank,
    queryDocuments,
    deleteFileFromBank,
    invalidateVectorCache,
  } = await import("@/server/rag/documents")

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
    [
      "# Frontend Styling",
      "The composer attachment strip collapses after three uploaded documents.",
    ].join("\n"),
    "utf-8"
  )

  const first = await indexFileIntoBank(bank.id, "deploy.md", doc1)
  const dup = await indexFileIntoBank(bank.id, "deploy.md", doc1)
  assert.equal(dup.file.id, first.file.id, "Re-uploading identical content should dedup and reuse fileId")

  await indexFileIntoBank(bank.id, "ui.md", doc2)

  // Query for exact error code (exercises FTS5 BM25 + dense RRF)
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
