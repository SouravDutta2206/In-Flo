import type { UploadedFileContext } from "@/shared/contracts/documents"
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

const { createDocumentTools } = await import("@/server/tools/documents/document-tools")
const { CitationRegistry } = await import("@/server/agent/turns/citation-registry")
const { writeAttachmentFiles, hasAttachmentMarkdownSidecar } =
  await import("@/server/attachments/attachment-sidecar")

function harness(files: UploadedFileContext[]) {
  const citations = new CitationRegistry()
  const tools = createDocumentTools({ selectedBankIds: [], getAttachedFiles: () => files, citations })
  async function call(name: string, file_id: string, args: Record<string, unknown> = {}) {
    const tool = tools.find((t) => t.name === name)!
    const result = await tool.execute("call", { file_id, ...args })
    const block = result.content[0]
    assert.equal(block.type, "text")
    return { text: block.text, details: result.details as Record<string, unknown> }
  }
  return { call, citations }
}

test("grep uses literal OR terms, case, two lines on either side and uncapped totals on plain text", async () => {
  const file = await ingestChatAttachment(
    "logs.txt",
    Buffer.from("outside\na\nb\nA.B\nc\nd\noutside\nAxB\na.b\nOther")
  )
  assert.equal(hasAttachmentMarkdownSidecar(file.id), false)
  const { call, citations } = harness([file])
  const grep = (pattern: string, opts = {}) => call("grep_document", file.id, { pattern, ...opts })
  assert.equal((await grep("z".repeat(30000))).text, `No matches for "${"z".repeat(200)}" in logs.txt.`)
  const first = await grep("A.B", { case_sensitive: true })
  assert.equal(first.details.totalMatches, 1)
  assert.ok(first.text.includes("a\nb\nA.B\nc\nd"))
  assert.doesNotMatch(first.text, /outside/)
  assert.equal((await grep("A.B", { case_sensitive: false })).details.totalMatches, 2)
  const limited = await grep("A.B|Other", { max_matches: 1 })
  assert.equal(limited.details.count, 1)
  assert.equal(limited.details.totalMatches, 3)
  assert.match(limited.text, /Showing 1 of 3/)
  assert.equal(citations.getAll()["1"].fileId, file.id)
  assert.equal(citations.add({ title: "same", url: "different" }, { key: "file:" + file.id + ":1" }), "1")
  assert.equal(Object.keys(citations.getAll()).length, 1)
})

test("grep centers long matching lines, bounds context and reports the output budget", async () => {
  const file = await ingestChatAttachment("log.html", Buffer.from("<p>log</p>"))
  const padding = "x".repeat(1500)
  const markdown = Array.from({ length: 30 }, () => [padding, padding + "Needle" + padding, padding])
    .flat()
    .join("\n")
  writeAttachmentFiles(file.id, ".html", Buffer.from("<p>log</p>"), [{ page: 1, kind: "page", markdown }])
  const { call } = harness([file])
  const { text, details } = await call("grep_document", file.id, { pattern: "needle", max_matches: 50 })
  assert.equal(details.totalMatches, 30)
  assert.ok(Number(details.count) >= 1 && Number(details.count) < 30)
  assert.match(text, /\.\.\.x+Needlex+\.\.\./)
  assert.ok(text.split("\n").every((line) => line.length <= 500))
  assert.ok(text.length <= 20_000)
  assert.match(text, /character budget/i)
})

test("outline paginates stored titles independently of file contents", async () => {
  const file = await ingestChatAttachment("outline.md", Buffer.from("original"))
  const entries = Array.from({ length: 81 }, (_, i) => ({
    page: i + 1,
    title: "Stored " + (i + 1),
    chars: 7,
  }))
  db.getDb()
    .prepare("UPDATE document_files SET outline_json=? WHERE id=?")
    .run(JSON.stringify(entries), file.id)
  const { call } = harness([file])
  const first = await call("get_document_outline", file.id)
  assert.equal(first.details.count, 80)
  assert.match(first.text, /Stored 80/)
  assert.doesNotMatch(first.text, /Stored 81/)
  assert.match(first.text, /Continue with offset 80/)
  const last = await call("get_document_outline", file.id, { offset: 80 })
  assert.equal(last.details.count, 1)
  assert.match(last.text, /Stored 81/)
  assert.match(last.text, /End of outline/)
})

for (const split of [true, false]) {
  test(
    "read_document resumes " + (split ? "between pages" : "within a long page") + " with stable citations",
    async () => {
      const file = await ingestChatAttachment("book.html", Buffer.from("<p>Book</p>"))
      const body = "x".repeat(split ? 19000 : 20000)
      const pages = split ? [body, "y".repeat(1000) + "TAIL"] : [body + "TAIL"]
      writeAttachmentFiles(
        file.id,
        ".html",
        Buffer.from("<p>Book</p>"),
        pages.map((markdown, i) => ({ page: i + 1, kind: "page", markdown }))
      )
      const { call, citations } = harness([file])
      const first = await call("read_document", file.id)
      assert.ok(first.text.length <= 20000)
      const consumed = first.text.match(/x+/)?.[0].length
      assert.ok(consumed && consumed > 18000)
      assert.doesNotMatch(first.text, /TAIL/)
      assert.equal(first.details.next_page, split ? 2 : 1)
      assert.equal(first.details.next_offset, split ? undefined : consumed)
      assert.equal(citations.getAll()["1"].fileId, file.id)
      const last = await call("read_document", file.id, {
        start_page: first.details.next_page,
        offset: first.details.next_offset,
      })
      assert.match(last.text, /TAIL/)
      assert.equal(consumed + (last.text.match(/x+/)?.[0].length ?? 0), body.length)
      assert.ok(last.text.includes(split ? "[2] Source" : "[1] Source"))
      assert.equal(last.details.next_page, undefined)
      assert.equal(Object.keys(citations.getAll()).length, split ? 2 : 1)
    }
  )
}

test("live tool access follows steer delivery and release even with stale caller state", async () => {
  const threadId = db.createThread().id
  const file = await ingestChatAttachment("late.md", Buffer.from("Confidential"), threadId)
  const files: UploadedFileContext[] = []
  const { call } = harness(files)
  const read = () => call("read_document", file.id)
  assert.match((await read()).text, /File unavailable/)
  db.promoteChatAttachments({ threadId, fileIds: [file.id] })
  files.push(file)
  assert.match((await read()).text, /Confidential/)
  db.setThreadAttachmentState(threadId, file.id, "released")
  assert.equal((await read()).text, 'Attachment "late.md" was released by the user.')
})

test("read_document counts every source header and separator before adding short pages", async () => {
  const file = await ingestChatAttachment("pages.html", Buffer.from("<p>book</p>"))
  const pages = Array.from({ length: 800 }, (_, i) => ({
    page: i + 1,
    kind: "page" as const,
    markdown: "row",
  }))
  writeAttachmentFiles(file.id, ".html", Buffer.from("book"), pages)
  const { call, citations } = harness([file])
  const { text, details } = await call("read_document", file.id)
  assert.ok(text.length <= 20000)
  assert.equal(details.next_page, Number(details.count) + 1)
  assert.equal(Object.keys(citations.getAll()).length, details.count)
})
