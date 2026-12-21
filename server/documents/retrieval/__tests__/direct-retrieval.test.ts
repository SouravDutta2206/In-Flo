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

const { retrieveDirectAttachmentContext, buildCappedOutlinePrompt } =
  await import("@/server/documents/retrieval/direct-retrieval")
const { writeAttachmentFiles, hasAttachmentMarkdownSidecar } =
  await import("@/server/attachments/attachment-sidecar")
const { CitationRegistry } = await import("@/server/agent/turns/citation-registry")
const { buildPiModel } = await import("@/server/llm/adapters/pi-adapter")
const model = buildPiModel("ollama", "test").model
type Options = Parameters<typeof retrieveDirectAttachmentContext>[0]
function retrieve(docs: Options["docs"], query: string, options: Partial<Options> = {}) {
  return retrieveDirectAttachmentContext({
    docs,
    query,
    model,
    apiKey: "",
    citations: new CitationRegistry(),
    completePickerFn: async () => "",
    ...options,
  })
}
async function book() {
  const doc = await ingestChatAttachment("guide.html", Buffer.from("<h1>Guide</h1>"))
  const pages = [
    "Introduction",
    "Lakes",
    "Mountains",
    "# 2.1 Arctic glacier habitat",
    "Appendix",
    "Index",
  ].map((markdown, i) => ({ page: i + 1, kind: "page" as const, markdown }))
  writeAttachmentFiles(doc.id, ".html", Buffer.from("<h1>Guide</h1>"), pages)
  return {
    ...doc,
    pageCount: pages.length,
    outline: pages.map((p) => ({ page: p.page, title: p.markdown, chars: p.markdown.length })),
  }
}

test("explicit page, range and section requests bypass the picker", async () => {
  const doc = await book()
  let calls = 0
  for (const [query, expected] of [
    ["page 2", [2]],
    ["p. 2-3", [2, 3]],
    ["section 2.1", [4]],
  ] as const) {
    const result = await retrieve([doc], query, {
      completePickerFn: async () => {
        calls++
        return "6"
      },
    })
    assert.deepEqual(
      result.selectedPages.map((p) => p.page),
      expected
    )
  }
  assert.equal(calls, 0)
})

test("a long page is sliced around its strongest BM25 chunk", async () => {
  const doc = await book()
  const padding = "background ".repeat(350)
  const markdown = `Opal\n\n${padding}\n\n\n  # Opal crystal\n\nDetails\n\n${padding}`
  writeAttachmentFiles(doc.id, ".html", Buffer.from("<p>Guide</p>"), [{ page: 1, kind: "page", markdown }])
  const result = await retrieve([doc], "opal crystal", { model: { ...model, contextWindow: 2000 } })
  assert.match(result.text, /\n\.\.\.\[truncated\]\n/)
  assert.match(result.text, /# Opal crystal/)
  assert.match(result.text, /\n\.\.\.\[truncated\]$/)
  assert.ok(result.text.length < 2100)
})

test("a strong single-chunk match expands across both page boundaries", async () => {
  const doc = await book()
  const result = await retrieve([doc], "Arctic glacier habitat")
  assert.deepEqual(
    result.selectedPages.map((p) => p.page),
    [3, 4, 5]
  )
})

for (const ext of ["html", "pdf", "md", "json", "toml"]) {
  test("phrase ranking and follow-up carryover for ." + ext, async () => {
    const make = async (words: string) => {
      const body = words + " " + "z".repeat(1100)
      if (ext === "pdf") {
        // Start at extraction output so ranking is independent of PDF parsing.
        const id = crypto.randomUUID()
        writeAttachmentFiles(id, ".pdf", Buffer.from("%PDF-1.7"), [{ page: 1, kind: "page", markdown: body }])
        return db.chatDocumentMetaToAttachment(
          db.saveChatDocumentMeta({
            id,
            name: "sample.pdf",
            storageExt: ".pdf",
            tokens: 280,
            pageCount: 1,
            outline: [],
          })
        )
      }
      const content =
        ext === "html"
          ? "<p>" + body + "</p>"
          : ext === "json"
            ? JSON.stringify({ body })
            : ext === "toml"
              ? 'body = "' + body + '"'
              : body
      const doc = await ingestChatAttachment("sample." + ext, Buffer.from(content))
      assert.equal(hasAttachmentMarkdownSidecar(doc.id), ext === "html")
      return doc
    }
    const loose = await make("quartz blue crystal")
    const exact = await make("blue quartz crystal")
    const docs = [loose, exact]
    const ranked = await retrieve(docs, "blue quartz", { model: { ...model, contextWindow: 2000 } })
    assert.deepEqual(ranked.selectedPages, [{ fileId: exact.id, page: 1 }])
    const other = await make("unrelated material")
    const follow = await retrieve([other, exact], "why?", {
      previousQuery: "blue quartz crystal",
      completePickerFn: async () => "F1:p1",
    })
    assert.ok(follow.selectedPages.some((p) => p.fileId === exact.id))
    const control = await retrieve([other, exact], "why?", { completePickerFn: async () => "F1:p1" })
    assert.deepEqual(control.selectedPages, [{ fileId: other.id, page: 1 }])
  })
}

test("heading beats the same term in body text under a one-page budget", async () => {
  const filler = "z".repeat(1100)
  const body = await ingestChatAttachment("body.md", Buffer.from("Opal\n\n" + filler))
  const heading = await ingestChatAttachment(
    "heading.html",
    Buffer.from("<h1>Opal</h1><p>" + filler + "</p>")
  )
  const result = await retrieve([body, heading], "opal", {
    model: { ...model, contextWindow: 2000 },
    completePickerFn: async () => "F1:p1",
  })
  assert.deepEqual(result.selectedPages, [{ fileId: heading.id, page: 1 }])
})

test("picker interprets single and multi-file replies and caps large outlines", async () => {
  const a = await book(),
    b = await book()
  const single = await retrieve([a], "overview", { completePickerFn: async () => "5, 6" })
  assert.deepEqual(
    single.selectedPages.map((p) => p.page),
    [5, 6]
  )
  const outline = Array.from({ length: 500 }, (_, i) => ({
    page: i + 1,
    title: "Topic ".repeat(15) + i,
    chars: 100,
  }))
  const docs = [a, b].map((d) => ({ ...d, outline }))
  const capped = buildCappedOutlinePrompt(
    docs.map((doc) => ({
      doc,
      pages: Array.from({ length: 6 }, (_, i) => ({ page: i + 1, kind: "page", markdown: "" })),
    }))
  )
  assert.ok(capped.length <= 7000 && capped.length > 6000)
  assert.match(capped, /F2:p1/)
  let prompt = ""
  const multi = await retrieve(docs, "overview", {
    completePickerFn: async ({ userPrompt }) => {
      prompt = userPrompt
      return "F1:p2, F2:p1"
    },
  })
  assert.equal(prompt.split("\n\nQuestion:")[0], capped)
  assert.deepEqual(multi.selectedPages, [
    { fileId: a.id, page: 2 },
    { fileId: b.id, page: 1 },
  ])
})

test("failed and malformed picker replies use opening pages", async () => {
  const doc = await book()
  for (const completePickerFn of [
    async () => {
      throw new Error("offline")
    },
    async () => "unknown",
  ]) {
    const result = await retrieve([doc], "overview", { completePickerFn })
    assert.deepEqual(
      result.selectedPages.map((p) => p.page),
      [1, 2, 3]
    )
  }
})

test("citation identity includes file ID even for same-name documents", async () => {
  const docs = [await book(), await book()]
  const citations = new CitationRegistry()
  for (let i = 0; i < 2; i++) await retrieve(docs, "page 2", { citations })
  assert.deepEqual(
    Object.values(citations.getAll()).map((s) => s.fileId),
    docs.map((d) => d.id)
  )
  assert.equal(citations.add({ title: "same", url: "different" }, { key: "file:" + docs[0].id + ":2" }), "1")
})

test("long uninterrupted paragraphs and tables retain late BM25 matches", async () => {
  const doc = await book()
  for (const padding of ["background ".repeat(1100), "| background | other |\n".repeat(500)]) {
    const markdown = padding + " opal crystal " + padding
    writeAttachmentFiles(doc.id, ".html", Buffer.from("book"), [{ page: 1, kind: "page", markdown }])
    const result = await retrieve([doc], "opal crystal", { model: { ...model, contextWindow: 2000 } })
    assert.match(result.text, /opal crystal/)
    assert.ok(result.text.length < 2100)
  }
})
