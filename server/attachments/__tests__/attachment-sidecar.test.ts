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

const disk = await import("@/server/attachments/attachment-sidecar")

test("storage defaults to the data directory and honors the override", () => {
  assert.equal(disk.getAttachmentsDir(), path.join(db.getDataDir(), "attachments"))
  process.env.INFLO_ATTACHMENTS_DIR = path.join(dir, "alternate")
  try {
    assert.equal(disk.getAttachmentsDir(), path.join(dir, "alternate"))
  } finally {
    delete process.env.INFLO_ATTACHMENTS_DIR
  }
})

test("unsafe IDs cannot be written", () => {
  for (const id of ["../escape", "foo/bar", ""]) {
    assert.throws(
      () => disk.writeAttachmentFiles(id, ".md", Buffer.from("x"), null),
      /Invalid attachment fileId/
    )
  }
})

for (const [ext, content] of [
  [".html", "<h1>Orchid</h1>"],
  [".md", "# Orchid"],
]) {
  test("atomic storage and deletion for " + ext, async (t) => {
    const rename = t.mock.method(fs, "renameSync")
    const file = await ingestChatAttachment("flowers" + ext, Buffer.from(content))
    const folder = disk.getAttachmentDir(file.id)
    const expected = ext === ".html" ? ["extracted.md", "original.html"] : ["original.md"]
    assert.deepEqual(fs.readdirSync(folder).sort(), expected)
    const writes = rename.mock.calls.filter((c) => path.dirname(String(c.arguments[1])) === folder)
    assert.deepEqual(writes.map((c) => path.basename(String(c.arguments[1]))).sort(), expected)
    for (const call of writes) assert.match(String(call.arguments[0]), /\.part$/)
    assert.equal(fs.readFileSync(path.join(folder, "original" + ext), "utf8"), content)
    assert.match(disk.readAttachmentPages(file.id, file.name, ext)![0].markdown, /Orchid/)
    disk.deleteAttachmentDir(file.id)
    assert.equal(fs.existsSync(folder), false)
    assert.equal(disk.readAttachmentPages(file.id, file.name, ext), null)
  })
}

test("literal page markers survive serialization without creating phantom pages", () => {
  const pages = [
    { page: 1, kind: "page" as const, markdown: "before\n<!-- inflo:page:99 kind:page -->\nafter" },
    { page: 2, kind: "slide" as const, markdown: "next" },
  ]
  const raw = disk.serializeExtractedPages(pages)
  assert.ok(!raw.includes("<!-- inflo:page:99"))
  assert.deepEqual(disk.parseExtractedPages(raw), pages)
})

test("sweep removes orphan directories and interrupted writes only", () => {
  db.getDb()
  for (const id of ["known", "unknown"]) disk.writeAttachmentFiles(id, ".md", Buffer.from("keep"), null)
  for (const root of [disk.getAttachmentsDir(), disk.getAttachmentDir("known")]) {
    fs.writeFileSync(path.join(root, "temp.part"), "partial")
  }
  assert.equal(disk.sweepOrphanedAttachmentFiles(new Set(["known"])), 3)
  assert.deepEqual(fs.readdirSync(disk.getAttachmentsDir()), ["known"])
  assert.deepEqual(fs.readdirSync(disk.getAttachmentDir("known")), ["original.md"])
  assert.equal(fs.readFileSync(path.join(disk.getAttachmentDir("known"), "original.md"), "utf8"), "keep")
})
