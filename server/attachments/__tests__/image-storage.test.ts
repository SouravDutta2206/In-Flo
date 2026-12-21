import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { NextRequest } from "next/server.js"
import sharp from "sharp"
import { imageMimeTypeFromBytes } from "@/shared/documents/image-mime"

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "inflo-image-storage-"))
process.env.INFLO_DATA_DIR = dir
process.env.INFLO_EMBED_OFFLINE = "1"
delete process.env.INFLO_ATTACHMENTS_DIR

const db = await import("@/server/db")
const { ingestChatImage } = await import("@/server/attachments/ingest-image")
const { ingestChatAttachment } = await import("@/server/attachments/ingest-attachment")
const { GET } = await import("@/app/api/files/[fileId]/route")
const {
  getAttachmentsDir,
  getAttachmentDir,
  deleteAttachmentDirs,
  readImageAttachmentBytes,
  sweepOrphanedAttachmentFiles,
  writeImageAttachmentFile,
} = await import("@/server/attachments/attachment-sidecar")

test.after(() => {
  db.getDb().close()
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
})

function raster() {
  return sharp({ create: { width: 24, height: 16, channels: 3, background: "#2a6496" } })
}

async function stageImage(name: string, scope: { threadId?: string; draftId?: string }) {
  return ingestChatImage({ filename: name, buffer: await raster().png().toBuffer(), ...scope })
}

test("ingestion atomically publishes normalized bytes and saves only metadata in SQLite", async (t) => {
  db.getDb()
  const rename = fs.renameSync
  const atomicPublish = t.mock.method(fs, "renameSync", (from: string, to: string) => {
    assert.equal(path.dirname(from), path.dirname(to))
    assert.match(path.basename(from), /^original\.png\..+\.part$/)
    assert.ok(!fs.existsSync(to))
    assert.equal(imageMimeTypeFromBytes(fs.readFileSync(from)), "image/png")
    rename(from, to)
  })
  const image = await stageImage("original.png", { draftId: "atomic-draft" })
  const expectedPath = path.join(dir, "attachments", image.id, "original.png")
  assert.equal(getAttachmentsDir(), path.join(dir, "attachments"))
  assert.equal(atomicPublish.mock.callCount(), 1)
  assert.equal(atomicPublish.mock.calls[0].arguments[1], expectedPath)
  assert.deepEqual(fs.readdirSync(path.dirname(expectedPath)), ["original.png"])
  const bytes = fs.readFileSync(expectedPath)
  assert.deepEqual(readImageAttachmentBytes(image.id, image.storageExt), bytes)
  const row = db
    .getDb()
    .prepare(
      `SELECT original_pdf, original_document, source_text, chunks, kind, storage_ext,
      mime_type, size_bytes, width, height, attachment_state FROM document_files WHERE id = ?`
    )
    .get(image.id)
  assert.deepEqual(
    { ...row },
    {
      original_pdf: null,
      original_document: null,
      source_text: null,
      chunks: 0,
      kind: "image",
      storage_ext: ".png",
      mime_type: "image/png",
      size_bytes: bytes.length,
      width: 24,
      height: 16,
      attachment_state: "staged",
    }
  )
})

test("a failed atomic write removes the partial file and leaves no readable original", async (t) => {
  const bytes = await raster().png().toBuffer()
  t.mock.method(fs, "renameSync", () => {
    throw new Error("rename failed")
  })
  const fileId = "failed-image-write"
  assert.throws(() => writeImageAttachmentFile(fileId, ".png", bytes), /rename failed/)
  assert.deepEqual(fs.readdirSync(getAttachmentDir(fileId)), [])
  assert.equal(readImageAttachmentBytes(fileId, ".png"), null)
})

test("promotion releases images, activates documents, and leaves original image bytes untouched", async () => {
  const threadId = db.createThread().id
  const draftId = "promotion-draft"
  const image = await stageImage("history.png", { draftId })
  const doc = await ingestChatAttachment("guide.md", Buffer.from("# Guide"), null, draftId)
  const stagedDoc = await ingestChatAttachment("staged.md", Buffer.from("staged"), threadId)
  const original = readImageAttachmentBytes(image.id, image.storageExt)
  assert.ok(original)
  const [promotedImage, promotedDoc] = db.promoteChatAttachments({
    threadId,
    draftId,
    fileIds: [image.id, doc.id],
  })
  assert.equal(promotedImage.attachmentState, "released")
  assert.equal(promotedImage.threadId, threadId)
  assert.equal(promotedImage.draftId, null)
  assert.equal(promotedDoc.attachmentState, "active")
  assert.equal(db.getChatAttachmentMeta(stagedDoc.id)?.attachmentState, "staged")
  assert.deepEqual(
    db.listActiveThreadAttachments(threadId).map(({ id, kind }) => ({ id, kind })),
    [{ id: doc.id, kind: "document" }]
  )
  assert.equal(db.setThreadAttachmentState(threadId, image.id, "active"), null)
  assert.equal(db.getChatAttachmentMeta(image.id)?.attachmentState, "released")
  assert.deepEqual(readImageAttachmentBytes(image.id, image.storageExt), original)
})

test("staged cleanup protects released images and images referenced by the queue", async () => {
  const threadId = db.createThread().id
  const [committed, queued, discard] = await Promise.all(
    ["committed", "queued", "discard"].map((name) => stageImage(`${name}.png`, { threadId }))
  )
  db.promoteChatAttachments({ threadId, fileIds: [committed.id] })
  db.enqueueMessage({ threadId, content: "Use this image", files: [queued] })
  const deleted = db.deleteStagedChatAttachments({ threadId })
  assert.deepEqual(deleted, [discard.id])
  deleteAttachmentDirs(deleted)
  assert.equal(db.getChatAttachmentMeta(discard.id), null)
  assert.ok(!fs.existsSync(getAttachmentDir(discard.id)))
  assert.equal(db.getChatAttachmentMeta(committed.id)?.attachmentState, "released")
  assert.equal(db.getChatAttachmentMeta(queued.id)?.attachmentState, "staged")
  for (const keep of [committed, queued]) assert.ok(readImageAttachmentBytes(keep.id, keep.storageExt))
})

function preview(fileId: string, query = "") {
  return GET(new NextRequest(`http://localhost/api/files/${fileId}?${query}`), {
    params: Promise.resolve({ fileId }),
  })
}

test("preview uses normalized TIFF output and enforces draft and thread ownership for JSON and raw requests", async () => {
  const threadId = db.createThread().id
  const otherThread = db.createThread().id
  const draftId = "tiff-draft"
  const image = await ingestChatImage({
    filename: "scan.tiff",
    buffer: await raster().tiff().toBuffer(),
    draftId,
  })
  assert.equal(image.storageExt, ".jpg")
  const bytes = readImageAttachmentBytes(image.id, image.storageExt)
  assert.ok(bytes)
  assert.equal(imageMimeTypeFromBytes(bytes), "image/jpeg")

  async function assertHidden(scopes: string[]) {
    for (const scope of scopes) {
      const rawQuery = new URLSearchParams(scope)
      rawQuery.set("raw", "1")
      assert.equal((await preview(image.id, scope)).status, 404)
      assert.equal((await preview(image.id, rawQuery.toString())).status, 404)
    }
  }

  async function assertVisible(scope: string) {
    const response = await preview(image.id, scope)
    assert.equal(response.status, 200)
    const metadata = await response.json()
    const rawUrl = `/api/files/${image.id}?raw=1&${scope}`
    assert.deepEqual(metadata, {
      name: "scan.tiff",
      relativePath: "scan.tiff",
      documentId: image.id,
      kind: "image",
      size: bytes!.length,
      width: 24,
      height: 16,
      mimeType: "image/jpeg",
      rawUrl,
      downloadUrl: `${rawUrl}&download=1`,
    })
    const raw = await preview(image.id, new URL(rawUrl, "http://localhost").searchParams.toString())
    assert.equal(raw.status, 200)
    assert.equal(raw.headers.get("Content-Type"), "image/jpeg")
    assert.equal(raw.headers.get("X-Content-Type-Options"), "nosniff")
    assert.equal(raw.headers.get("Cache-Control"), "private, no-store")
    assert.deepEqual(Buffer.from(await raw.arrayBuffer()), bytes)
  }

  await assertHidden(["", "draftId=other", `threadId=${threadId}`])
  await assertVisible(`draftId=${draftId}`)
  db.promoteChatAttachments({ threadId, draftId, fileIds: [image.id] })
  await assertHidden(["", `draftId=${draftId}`, `threadId=${otherThread}`])
  await assertVisible(`threadId=${threadId}`)
})

test("thread deletion removes both staged and released image directories", async () => {
  const threadId = db.createThread().id
  const staged = await stageImage("staged.png", { threadId })
  const released = await stageImage("released.png", { threadId })
  db.promoteChatAttachments({ threadId, fileIds: [released.id] })
  const fileIds = db.listThreadAttachmentIds(threadId)
  assert.deepEqual(new Set(fileIds), new Set([staged.id, released.id]))
  assert.ok(fileIds.every((id) => fs.existsSync(getAttachmentDir(id))))
  assert.equal(db.deleteThread(threadId), true)
  for (const id of fileIds) {
    assert.equal(db.getChatAttachmentMeta(id), null)
    assert.ok(!fs.existsSync(getAttachmentDir(id)))
  }
  deleteAttachmentDirs(fileIds)
})

test("prune and orphan sweep remove abandoned image directories and partials while preserving committed bytes", async () => {
  const threadId = db.createThread().id
  const keep = await stageImage("keep.png", { threadId })
  db.promoteChatAttachments({ threadId, fileIds: [keep.id] })
  const abandoned = await stageImage("abandoned.png", { draftId: "abandoned-draft" })
  const bytes = readImageAttachmentBytes(keep.id, keep.storageExt)
  assert.ok(bytes)
  const orphanId = crypto.randomUUID()
  assert.equal(
    writeImageAttachmentFile(orphanId, ".png", bytes),
    path.join(getAttachmentDir(orphanId), "original.png")
  )
  const partials = [
    path.join(getAttachmentsDir(), "upload.part"),
    path.join(getAttachmentDir(keep.id), "original.png.retry.part"),
  ]
  for (const partial of partials) fs.writeFileSync(partial, bytes.subarray(0, 10))
  const siblingStore = path.join(dir, "other-store")
  fs.mkdirSync(siblingStore)
  const unrelatedPartial = path.join(siblingStore, "keep.part")
  fs.writeFileSync(unrelatedPartial, "separate store")

  assert.ok(db.pruneAbandonedStagedAttachments().includes(abandoned.id))
  assert.equal(db.getChatAttachmentMeta(abandoned.id), null)
  const known = db.getDb().prepare("SELECT id FROM document_files").all() as { id: string }[]
  assert.ok(sweepOrphanedAttachmentFiles(new Set(known.map(({ id }) => id))) >= 4)
  for (const removed of [...partials, getAttachmentDir(orphanId), getAttachmentDir(abandoned.id)]) {
    assert.ok(!fs.existsSync(removed), removed)
  }
  assert.equal(db.getChatAttachmentMeta(keep.id)?.attachmentState, "released")
  assert.deepEqual(readImageAttachmentBytes(keep.id, keep.storageExt), bytes)
  assert.equal(fs.readFileSync(unrelatedPartial, "utf8"), "separate store")
})
