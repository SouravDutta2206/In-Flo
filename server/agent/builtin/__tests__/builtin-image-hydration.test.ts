import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import type { ImageContent, Message as PiMessage } from "@/server/llm/types"
import sharp from "sharp"
import type { PersistedImageRefBlock } from "@/server/agent/builtin/builtin-attachments"
import type { DispatchTurnParams } from "@/server/agent/runs/run-contracts"
import {
  MAX_AGGREGATE_IMAGE_BYTES,
  MAX_IMAGE_BYTES,
  MAX_IMAGES_PER_REQUEST,
} from "@/shared/contracts/attachments"
import type { UploadedFileContext } from "@/shared/contracts/documents"

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "inflo-builtin-image-"))
process.env.INFLO_DATA_DIR = dir
process.env.INFLO_EMBED_OFFLINE = "1"
delete process.env.INFLO_ATTACHMENTS_DIR

const db = await import("@/server/db")
const { ingestChatImage } = await import("@/server/attachments/ingest-image")
const { deleteAttachmentDirs, getImageAttachmentDiskPath, readImageAttachmentBytes } =
  await import("@/server/attachments/attachment-sidecar")
const {
  BuiltinAttachmentValidationError,
  MAX_REHYDRATED_IMAGE_TURNS,
  buildBuiltinImageBlocks,
  doesBuiltinModelSupportImages,
  hydrateBuiltinTranscriptImages,
  mergeAndSanitizeBuiltinTranscript,
  validateBuiltinImageAttachments,
} = await import("@/server/agent/builtin/builtin-attachments")
const { renderPiMessageForCompaction, convertHistoryToPiMessages } =
  await import("@/server/agent/builtin/compaction/compaction")
const { getRunManager } = await import("@/server/agent/runs/run-manager")
const { registerBackendResolver } = await import("@/server/agent/backend")
const { BuiltinPiBackend } = await import("@/server/agent/builtin/builtin-backend")

const backend = new BuiltinPiBackend()
registerBackendResolver((id) => (id === backend.id ? backend : null))
const manager = getRunManager()
test.after(async () => {
  await manager.shutdownAll()
  db.getDb().close()
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
})

const visionModel = "gpt-4o"
const textModel = "gpt-3.5-turbo"
const unknownModel = "gpt-4o-unlisted-attachment-test"
const imageError = { constructor: BuiltinAttachmentValidationError, status: 422 }
const png = await sharp({ create: { width: 20, height: 12, channels: 3, background: "#7c3361" } })
  .png()
  .toBuffer()

function stageImage(name: string, scope: { threadId?: string; draftId?: string } = {}) {
  return ingestChatImage({ filename: name, buffer: png, ...scope })
}

function historyUser(ref: PersistedImageRefBlock, timestamp = 1): PiMessage {
  // Canonical image refs are a persistence extension to the Pi wire type.
  return { role: "user", content: [ref], timestamp } as unknown as PiMessage
}

function turn(threadId: string, overrides: Partial<DispatchTurnParams> = {}): DispatchTurnParams {
  return {
    threadId,
    userContent: "Describe the image",
    provider: "openai",
    modelId: visionModel,
    space: "chat",
    enabledToolGroups: [],
    approvalPolicy: "ask",
    workspacePath: null,
    selectedDocumentBanks: [],
    attachedFiles: [],
    ...overrides,
  }
}

test("Built-in capability detection is fail-closed for text models and unlisted vision-like IDs", async () => {
  assert.equal(await doesBuiltinModelSupportImages("openai", visionModel), true)
  assert.equal(await doesBuiltinModelSupportImages("openai", textModel), false)
  assert.equal(await doesBuiltinModelSupportImages("openai", unknownModel), false)
})

test("validates vision capability, Deep Research, image count, and aggregate bytes before sending", async () => {
  const file = await stageImage("validate.png", { draftId: "validation" })
  const input = { provider: "openai", modelId: visionModel, space: "chat" as const, images: [file] }
  await validateBuiltinImageAttachments(input)
  for (const modelId of [textModel, unknownModel]) {
    await assert.rejects(validateBuiltinImageAttachments({ ...input, modelId }), {
      ...imageError,
      message: /doesn't support images/,
    })
  }
  await assert.rejects(validateBuiltinImageAttachments({ ...input, deepResearch: true }), {
    ...imageError,
    message: /Deep Research/,
  })
  assert.equal(MAX_IMAGES_PER_REQUEST, 8)
  const images = Array.from({ length: 9 }, (_, i) => ({ ...file, id: `count-${i}` }))
  await assert.rejects(validateBuiltinImageAttachments({ ...input, images }), {
    ...imageError,
    message: /at most 8 images/,
  })
  const largeImages = Array.from({ length: MAX_AGGREGATE_IMAGE_BYTES / MAX_IMAGE_BYTES }, (_, i) => ({
    ...file,
    id: `size-${i}`,
    sizeBytes: MAX_IMAGE_BYTES,
  }))
  await validateBuiltinImageAttachments({ ...input, images: largeImages })
  await assert.rejects(validateBuiltinImageAttachments({ ...input, images: [...largeImages, file] }), {
    ...imageError,
    message: /Combined image size/,
  })
})

test("provider blocks use sniffed MIME and reject damaged disk bytes despite valid metadata", async () => {
  const file = await stageImage("damaged.png", { draftId: "corrupted" })
  const claimedJpeg = { ...file, mimeType: "image/jpeg" }
  const valid = buildBuiltinImageBlocks([claimedJpeg])
  assert.equal(valid.imageBlocks[0].mimeType, "image/png")
  assert.equal(valid.imageRefs[0].mimeType, "image/png")
  fs.writeFileSync(getImageAttachmentDiskPath(file.id, ".png"), "<html>not an image</html>")
  assert.throws(() => buildBuiltinImageBlocks([file]), { ...imageError, message: /Invalid image attachment/ })
})

test("vision to text to vision hydration preserves immutable canonical refs and restores identical bytes", async () => {
  const file = await stageImage("history.png", { draftId: "switch" })
  const { imageBlocks, imageRefs } = buildBuiltinImageBlocks([file])
  const canonicalMessages = [historyUser(imageRefs[0])]
  const snapshot = structuredClone(canonicalMessages)
  const opts = { canonicalMessages, currentTurnImageCount: 0, currentTurnImageBytes: 0 }
  const vision = hydrateBuiltinTranscriptImages({ ...opts, modelSupportsImages: true })
  assert.deepEqual(vision.providerMessages, [{ role: "user", content: imageBlocks, timestamp: 1 }])
  assert.equal(vision.hydratedImageCount, 1)
  assert.equal(vision.hydratedImageBytes, file.sizeBytes)
  const text = hydrateBuiltinTranscriptImages({ ...opts, modelSupportsImages: false })
  assert.deepEqual(text.providerMessages, [
    {
      role: "user",
      content: [{ type: "text", text: `[Attached image: history.png (20x12, id: ${file.id}) — omitted]` }],
      timestamp: 1,
    },
  ])
  assert.equal(text.hydratedImageCount, 0)
  assert.equal(text.hydratedImageBytes, 0)
  assert.deepEqual(hydrateBuiltinTranscriptImages({ ...opts, modelSupportsImages: true }), vision)
  assert.deepEqual(canonicalMessages, snapshot)
})

test("hydration favors the newest five user turns and reserves current and steer count and bytes first", async () => {
  const files = await Promise.all(
    Array.from({ length: 7 }, (_, i) => stageImage(`history-${i}.png`, { draftId: "budget" }))
  )
  const built = buildBuiltinImageBlocks(files)
  const canonicalMessages = built.imageRefs.map((ref, i) => historyUser(ref, i))
  const snapshot = structuredClone(canonicalMessages)
  const imageSize = files[0].sizeBytes!
  assert.ok(files.every((file) => file.sizeBytes === imageSize))
  assert.equal(MAX_REHYDRATED_IMAGE_TURNS, 5)
  const opts = { canonicalMessages, modelSupportsImages: true }
  for (const [reservedCount, reservedBytes, expected] of [
    [0, 0, 5],
    [MAX_IMAGES_PER_REQUEST - 2, 0, 2],
    [1, MAX_AGGREGATE_IMAGE_BYTES - imageSize * 3, 3],
  ]) {
    const hydrated = hydrateBuiltinTranscriptImages({
      ...opts,
      currentTurnImageCount: reservedCount,
      currentTurnImageBytes: reservedBytes,
    })
    assert.equal(hydrated.hydratedImageCount, expected)
    assert.equal(hydrated.hydratedImageBytes, expected * imageSize)
    assert.deepEqual(
      hydrated.providerMessages,
      files.map((file, i) => ({
        role: "user",
        timestamp: i,
        content: [
          i >= files.length - expected
            ? built.imageBlocks[i]
            : {
                type: "text",
                text: `[Attached image: ${file.name} (20x12, id: ${file.id}) — omitted; call view_image with this id to inspect]`,
              },
        ],
      }))
    )
    const steer = await stageImage("steer.png", { draftId: "budget" })
    assert.doesNotThrow(() =>
      buildBuiltinImageBlocks([steer], {
        existingCount: hydrated.hydratedImageCount,
        existingBytes: hydrated.hydratedImageBytes,
      })
    )
    if (reservedCount > 1) {
      assert.throws(
        () =>
          buildBuiltinImageBlocks(files.slice(0, reservedCount + 1), {
            existingCount: hydrated.hydratedImageCount,
            existingBytes: hydrated.hydratedImageBytes,
          }),
        imageError
      )
    }
    if (reservedBytes > 0) {
      assert.throws(
        () =>
          buildBuiltinImageBlocks([steer], {
            existingCount: hydrated.hydratedImageCount + reservedCount,
            existingBytes: hydrated.hydratedImageBytes + reservedBytes,
          }),
        imageError
      )
    }
  }
  assert.deepEqual(canonicalMessages, snapshot)
})

test("a removed image hydrates as an omitted placeholder without consuming budget", async () => {
  const file = await stageImage("removed.png", { draftId: "gone" })
  const canonical = historyUser(buildBuiltinImageBlocks([file]).imageRefs[0])
  deleteAttachmentDirs([file.id])
  const hydrated = hydrateBuiltinTranscriptImages({
    canonicalMessages: [canonical],
    modelSupportsImages: true,
    currentTurnImageCount: 0,
    currentTurnImageBytes: 0,
  })
  assert.deepEqual(hydrated, {
    providerMessages: [
      {
        role: "user",
        content: [{ type: "text", text: `[Attached image: removed.png (20x12, id: ${file.id}) — omitted]` }],
        timestamp: 1,
      },
    ],
    hydratedImageCount: 0,
    hydratedImageBytes: 0,
  })
  assert.match(JSON.stringify(canonical), /"type":"image_ref"/)
})

test("transcript merge maps identical bytes by message identity and removes system messages and tool images", async () => {
  const files = await Promise.all(
    ["first.png", "second.png"].map((name) => stageImage(name, { draftId: "merge" }))
  )
  const [first, second] = files.map((file) => buildBuiltinImageBlocks([file]))
  assert.deepEqual(first.imageBlocks, second.imageBlocks)
  const system: PiMessage = { role: "system", content: "Provider-specific instructions", timestamp: 0 }
  const user = (image: ImageContent, timestamp: number): PiMessage => ({
    role: "user",
    content: [image],
    timestamp,
  })
  const firstUser = user(first.imageBlocks[0], 1)
  const secondUser = user(second.imageBlocks[0], 2)
  const sentImageRefsByMessage = new WeakMap<object, PersistedImageRefBlock[]>([
    [firstUser, first.imageRefs],
    [secondUser, second.imageRefs],
  ])
  const firstTranscript = mergeAndSanitizeBuiltinTranscript({
    canonicalInitialMessages: [],
    newMessages: [system, firstUser],
    sentImageRefsByMessage,
  })
  const snapshot = structuredClone(firstTranscript)
  const toolResult: PiMessage = {
    role: "toolResult",
    toolName: "test_tool",
    toolCallId: "test-call",
    content: [{ type: "text", text: "tool output" }, first.imageBlocks[0]],
    isError: false,
    timestamp: 3,
  }
  const secondTranscript = mergeAndSanitizeBuiltinTranscript({
    canonicalInitialMessages: firstTranscript,
    newMessages: [system, secondUser, toolResult],
    sentImageRefsByMessage,
  })
  assert.deepEqual(secondTranscript, [
    historyUser(first.imageRefs[0]),
    historyUser(second.imageRefs[0], 2),
    {
      ...toolResult,
      content: [
        { type: "text", text: "tool output" },
        {
          type: "text",
          text: "[1 tool image omitted from persisted history]",
        },
      ],
    },
  ])
  assert.deepEqual(firstTranscript, snapshot)
  assert.equal(secondTranscript[0], firstTranscript[0])
  assert.ok(!JSON.stringify(secondTranscript).includes(first.imageBlocks[0].data))
})

test("compaction reconstructs refs from persisted user parts and renders image labels without base64", async () => {
  const threadId = db.createThread().id
  const file = await stageImage("diagram.png", { threadId })
  db.promoteChatAttachments({ threadId, fileIds: [file.id] })
  db.addMessage(threadId, {
    role: "user",
    content: "Explain this diagram",
    parts: [{ type: "attachment", kind: "image", fileId: file.id, name: "diagram.png" }],
  })
  const persisted = db.getThreadWithMessages(threadId)?.messages
  assert.ok(persisted)
  const [message] = convertHistoryToPiMessages(persisted, threadId)
  const { imageRefs, imageBlocks } = buildBuiltinImageBlocks([file])
  assert.deepEqual(message.content, [{ type: "text", text: "Explain this diagram" }, imageRefs[0]])
  const input = renderPiMessageForCompaction(message)
  assert.match(input, /\[Attached image: diagram\.png \(20x12\)\]/)
  assert.ok(!input.includes(imageBlocks[0].data))
})

function assertStaged(file: UploadedFileContext, owner: { threadId: string | null; draftId: string | null }) {
  const meta = db.getChatAttachmentMeta(file.id)
  assert.equal(meta?.attachmentState, "staged")
  assert.equal(meta?.threadId, owner.threadId)
  assert.equal(meta?.draftId, owner.draftId)
}

test("RunManager rejects unsupported image turns and Deep Research before any persistence", async () => {
  const threadId = db.createThread().id
  const draftId = "not-promoted"
  const file = await stageImage("pending.png", { draftId })
  for (const overrides of [{ modelId: textModel }, { modelId: unknownModel }, { deepResearch: true }]) {
    await assert.rejects(
      manager.dispatchTurn(turn(threadId, { draftId, attachedFiles: [file], ...overrides })),
      imageError
    )
    assert.deepEqual(db.listRunsForThread(threadId), [])
    assert.deepEqual(db.getThreadWithMessages(threadId)?.messages, [])
    assert.deepEqual(db.listQueuedMessages(threadId), [])
    assertStaged(file, { threadId: null, draftId })
  }
})

test("an unsupported queued image turn is requeued in order and holds the queue", async (t) => {
  const logged = t.mock.method(console, "error", () => {})
  for (const targetModel of [textModel, unknownModel]) {
    const threadId = db.createThread().id
    const file = await stageImage("queued.png", { threadId })
    db.enqueueMessage({
      threadId,
      content: "Use queued image",
      files: [file],
      targetProvider: "openai",
      targetModel,
    })
    db.enqueueMessage({ threadId, content: "Following turn" })
    const before = db.listQueuedMessages(threadId)
    assert.equal(await manager.drainNextQueued(threadId), false)
    assert.equal(db.isThreadQueueHeld(threadId), true)
    assert.deepEqual(db.listQueuedMessages(threadId), before)
    assert.deepEqual(db.listRunsForThread(threadId), [])
    assert.deepEqual(db.getThreadWithMessages(threadId)?.messages, [])
    assertStaged(file, { threadId, draftId: null })
    const error = logged.mock.calls.at(-1)?.arguments[1]
    assert.ok(error instanceof BuiltinAttachmentValidationError)
    assert.equal(error.status, 422)
  }
})

test("an image steer against an unsupported active model fails with 422 without falling back to the queue", async (t) => {
  const release = Promise.withResolvers<void>()
  const finished: Promise<void>[] = []
  t.mock.method(backend, "startTurn", async () => {
    await release.promise
    return { status: "completed" }
  })
  try {
    for (const modelId of [textModel, unknownModel]) {
      const threadId = db.createThread().id
      const first = await manager.dispatchTurn(turn(threadId, { modelId }))
      assert.equal(first.status, "started")
      finished.push(first.liveRun.done)
      const draftId = "steer-draft"
      const file = await stageImage("steer.png", { draftId })
      const messages = db.getThreadWithMessages(threadId)?.messages
      await assert.rejects(
        manager.dispatchTurn(turn(threadId, { draftId, attachedFiles: [file] })),
        imageError
      )
      assert.equal(manager.getActiveRunForThread(threadId)?.runId, first.runId)
      assert.equal(db.listRunsForThread(threadId).length, 1)
      assert.deepEqual(db.getThreadWithMessages(threadId)?.messages, messages)
      assert.deepEqual(db.listQueuedMessages(threadId), [])
      assertStaged(file, { threadId: null, draftId })
    }
  } finally {
    release.resolve()
    await Promise.all(finished)
  }
})

test("doesBuiltinModelSupportImages warms live OpenRouter modalities on cold start", async (t) => {
  const g = globalThis as unknown as {
    __infloLiveModelInputModalities?: Map<string, Array<"text" | "image">>
    __infloModelCatalogCache?: unknown
  }
  const prevMods = g.__infloLiveModelInputModalities
  const prevCache = g.__infloModelCatalogCache
  g.__infloLiveModelInputModalities = undefined
  g.__infloModelCatalogCache = undefined
  t.mock.method(globalThis, "fetch", async (url: string | URL) => {
    const href = String(url)
    if (href.includes("openrouter.ai/api/v1/models")) {
      return Response.json({
        data: [
          {
            id: "acme/live-vision-only",
            name: "Live Vision",
            architecture: { input_modalities: ["text", "image"], output_modalities: ["text"] },
          },
          {
            id: "acme/live-text-only",
            name: "Live Text",
            architecture: { input_modalities: ["text"], output_modalities: ["text"] },
          },
        ],
      })
    }
    return new Response(null, { status: 404 })
  })
  try {
    assert.equal(await doesBuiltinModelSupportImages("openrouter", "acme/live-vision-only"), true)
    assert.equal(await doesBuiltinModelSupportImages("openrouter", "acme/live-text-only"), false)
    assert.equal(await doesBuiltinModelSupportImages("openrouter", "acme/not-in-live"), false)
  } finally {
    g.__infloLiveModelInputModalities = prevMods
    g.__infloModelCatalogCache = prevCache
  }
})

test("consecutive real Built-in turns persist each user image once across vision and text-only prompts", async (t) => {
  type WireMessage = { role: string; content: string; images?: string[] }
  const prompts: WireMessage[][] = []
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    if (url.endsWith("/api/show")) {
      const { model } = JSON.parse(String(init.body))
      return Response.json({
        capabilities: model === "test-vision" ? ["completion", "vision"] : ["completion"],
      })
    }
    assert.ok(url.endsWith("/api/chat"), url)
    prompts.push(JSON.parse(String(init.body)).messages)
    return Response.json({ message: { role: "assistant", content: "Seen." }, done: true })
  })
  const threadId = db.createThread().id
  const [first, second] = await Promise.all(
    ["first.png", "second.png"].map((name) => stageImage(name, { threadId }))
  )
  const data = readImageAttachmentBytes(first.id, first.storageExt)?.toString("base64")
  assert.ok(data)
  for (const [index, modelId, file] of [
    [1, "test-vision", first],
    [2, "test-text", undefined],
    [3, "test-vision", second],
  ] as const) {
    const result = await manager.dispatchTurn(
      turn(threadId, {
        provider: "ollama",
        modelId,
        userContent: `request ${index}`,
        attachedFiles: file ? [file] : [],
      })
    )
    assert.equal(result.status, "started")
    await result.liveRun.done
    assert.equal(db.listRunsForThread(threadId).at(-1)?.status, "completed")
    const session = db.getAgentSession(threadId, backend.id)!
    const history = db.listTranscriptEntries(threadId, session.id).filter((entry) => entry.role !== "system")
    const transcript = JSON.stringify(history)
    assert.ok(!transcript.includes(data))
    assert.deepEqual(
      history.map(({ role }) => role),
      Array.from({ length: index }, () => ["user", "assistant"]).flat()
    )
    const ids = [...transcript.matchAll(/"type":"image_ref","fileId":"([^"]+)"/g)].map((match) => match[1])
    assert.deepEqual(ids, index === 3 ? [first.id, second.id] : [first.id])
  }
  const users = prompts.map((messages) => messages.filter(({ role }) => role === "user"))
  assert.deepEqual(
    users.map((messages) => messages.map(({ images }) => images)),
    [[[data]], [undefined, undefined], [[data], undefined, [data]]]
  )
  assert.match(
    users[0][0].content,
    new RegExp(`<attached_images>[\\s\\S]*<image id="${first.id}" name="first\\.png" dimensions="20x12" />`)
  )
  assert.match(
    users[1][0].content,
    new RegExp(`\\[Attached image: first\\.png \\(20x12, id: ${first.id}\\) — omitted\\]`)
  )
})
