import assert from "node:assert/strict"
import { EventEmitter } from "node:events"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import sharp from "sharp"
import type { TurnStartInput } from "@/server/agent/backend"
import type { PooledAcpSession } from "@/server/agent/acp/sessions/session-pool"
import type { AcpConfigOption } from "@/shared/contracts/agents/configuration"
import type { UploadedFileContext } from "@/shared/contracts/documents"

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "inflo-acp-image-"))
process.env.INFLO_DATA_DIR = dir
process.env.INFLO_EMBED_OFFLINE = "1"
delete process.env.INFLO_ATTACHMENTS_DIR

const db = await import("@/server/db")
const { ingestChatImage } = await import("@/server/attachments/ingest-image")
const { getImageAttachmentDiskPath, readImageAttachmentBytes, writeImageAttachmentFile } =
  await import("@/server/attachments/attachment-sidecar")
const { buildAcpImagePromptParts } = await import("@/server/agent/acp/attachments/build-prompt")
const { parseAcpCapabilities, enrichAcpConfigOptionsVision, resolveActiveAcpModelSupportsImage } =
  await import("@/server/agent/acp/configuration/config-options")
const { AcpBackend } = await import("@/server/agent/acp/acp-backend")
const { AcpClientCallbackManager } = await import("@/server/agent/acp/connection/client-callbacks")
const { getAcpSessionPool, normalizeWorkspacePath } = await import("@/server/agent/acp/sessions/session-pool")
const { steerRun } = await import("@/server/agent/interactions/run-interactions")
const { createContextHandoffHooks } = await import("@/server/agent/recovery/handoff")
const { getModelsDevCatalog } = await import("@/server/llm/catalog/models-dev")

test.after(() => {
  db.getDb().close()
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
})

function raster() {
  return sharp({ create: { width: 32, height: 18, channels: 3, background: "#7e6432" } })
}

test("ACP initialization reads true, false, and absent image prompt capabilities", () => {
  for (const image of [true, false, undefined]) {
    assert.equal(
      parseAcpCapabilities({ agentCapabilities: { promptCapabilities: { image } } }).supportsImagePrompts,
      image === true
    )
  }
  assert.equal(parseAcpCapabilities({}).supportsImagePrompts, false)
})

for (const [supportsImagePrompts, modelSupportsImages, native] of [
  [true, true, true],
  [true, undefined, true],
  [false, true, false],
  [true, false, false],
] as const) {
  test(`ACP prompt with agent vision=${supportsImagePrompts} and model vision=${modelSupportsImages} ${native ? "embeds bytes and paths" : "uses paths only"}`, async () => {
    db.getDb()
    const bytes = await raster().webp().toBuffer()
    const id = crypto.randomUUID()
    // A stale extension and declared MIME must not override the bytes on the wire.
    const diskPath = writeImageAttachmentFile(id, ".png", bytes)
    const image = {
      id,
      name: 'plan & "detail".png',
      storageExt: ".png",
      mimeType: "image/png",
      width: 32,
      height: 18,
    }
    const result = buildAcpImagePromptParts({ images: [image], supportsImagePrompts, modelSupportsImages })
    assert.equal(
      result.imageContextText,
      [
        "<attached_images>",
        `  <image name="plan &amp; &quot;detail&quot;.png" path="${diskPath.replaceAll("&", "&amp;")}" dimensions="32x18" />`,
        "</attached_images>",
      ].join("\n")
    )
    assert.deepEqual(
      result.imageBlocks,
      native ? [{ type: "image", mimeType: "image/webp", data: bytes.toString("base64") }] : []
    )
  })
}

test("native ACP delivery rejects corrupted disk bytes despite image MIME metadata", async () => {
  const image = await ingestChatImage({
    filename: "damaged.png",
    buffer: await raster().png().toBuffer(),
    draftId: "damage",
  })
  fs.writeFileSync(getImageAttachmentDiskPath(image.id, ".png"), "<!doctype html>")
  assert.throws(
    () => buildAcpImagePromptParts({ images: [image], supportsImagePrompts: true }),
    /Invalid or unsupported image format/
  )
})

test("an ACP follow-up with no new images has no image XML or native blocks", () => {
  assert.deepEqual(buildAcpImagePromptParts({ images: [], supportsImagePrompts: true }), {
    imageContextText: null,
    imageBlocks: [],
  })
})

test("a running ACP session sends only the newly steered image, then sends no images on a text follow-up", async (t) => {
  const threadId = db.createThread({ space: "code", workspacePath: dir }).id
  const backend = new AcpBackend("acp:codex")
  const session = db.getOrCreateAgentSession({
    threadId,
    agentId: backend.id,
    driverKind: "acp",
    workspacePath: dir,
  })
  db.updateAgentSession(session.id, { nativeSessionId: "test-native-session" })
  const initial = await ingestChatImage({
    threadId,
    filename: "initial.png",
    buffer: await raster().png().toBuffer(),
  })
  db.promoteChatAttachments({ threadId, fileIds: [initial.id] })
  const steered = await ingestChatImage({
    threadId,
    filename: "steered.png",
    buffer: await raster().negate().png().toBuffer(),
  })

  type PromptPart = { type: "text"; text: string } | { type: "image"; mimeType: string; data: string }
  const prompts: PromptPart[][] = []
  const firstSent = Promise.withResolvers<void>()
  const firstReply = Promise.withResolvers<{ stopReason: string }>()
  const transport = {
    async request(method: string, params: { prompt: PromptPart[] }) {
      assert.equal(method, "session/prompt")
      prompts.push(params.prompt)
      if (prompts.length === 1) {
        firstSent.resolve()
        return firstReply.promise
      }
      return { stopReason: "end_turn" }
    },
    async notify(method: string) {
      assert.equal(method, "session/cancel")
      firstReply.resolve({ stopReason: "cancelled" })
    },
  }
  const child = Object.assign(new EventEmitter(), { exitCode: null, signalCode: null, killed: false })
  // Only the external transport and child lifecycle are faked. Prompt routing uses the real ACP backend.
  const pooled: PooledAcpSession = {
    key: `${threadId}:${backend.id}`,
    threadId,
    agentId: backend.id,
    workspacePath: dir,
    normalizedWorkspacePath: normalizeWorkspacePath(dir),
    process: { child, getStderrTail: () => "" } as PooledAcpSession["process"],
    connection: { agent: transport } as unknown as PooledAcpSession["connection"],
    callbacks: new AcpClientCallbackManager(dir),
    nativeSessionId: "test-native-session",
    capabilities: parseAcpCapabilities({ agentCapabilities: { promptCapabilities: { image: true } } }),
    initResponse: {},
    nativeInstructionsDelivered: true,
    lastDeliveredInstructions: null,
    deliveredAttachmentIds: new Set(),
    knownActiveAttachmentIds: new Set(),
    knownActiveAttachmentNames: new Map(),
    trackedNativeSessionId: null,
    advertisedAuthMethods: new Set(),
    configOptions: [],
    availableCommands: [],
    usesLegacyModeMethod: false,
    configOptionUpdates: 0,
    activeTurn: false,
    suppressingLoadReplay: false,
    onSessionUpdate: null,
    idleGeneration: 0,
    idleTimer: null,
    pinnedSinceMs: null,
    lastActivityAt: 0,
    closed: false,
  }
  t.mock.method(getAcpSessionPool(), "get", (requestedThread: string, agentId: string) => {
    assert.equal(requestedThread, threadId)
    assert.equal(agentId, backend.id)
    return pooled
  })
  t.after(() => {
    if (pooled.idleTimer) clearTimeout(pooled.idleTimer)
  })
  function input(userContent: string, attachedFiles: UploadedFileContext[]): TurnStartInput {
    const run = db.createRun({ threadId, agentId: backend.id, provider: "acp", model: "default" })
    return {
      threadId,
      runId: run.id,
      runOrdinal: run.ordinal,
      agentId: backend.id,
      provider: "acp",
      modelId: "default",
      space: "code",
      workspacePath: dir,
      approvalPolicy: "ask",
      userContent,
      promptText: userContent,
      builtinOptions: { enabledToolGroups: [], selectedDocumentBanks: [], attachedFiles },
      signal: new AbortController().signal,
      emit: () => {},
    }
  }
  const turn = input("Use the initial image", [initial])
  const running = backend.startTurn(turn)
  try {
    await Promise.race([
      firstSent.promise,
      running.then(({ status, errorMessage }) => {
        assert.fail(`ACP turn ended before its first prompt (${status}): ${errorMessage}`)
      }),
    ])
    assert.equal(
      (await steerRun(turn.runId, { content: "Use the steered image", files: [steered] })).status,
      "queued"
    )
  } finally {
    firstReply.resolve({ stopReason: "end_turn" })
    const result = await running
    assert.equal(result.status, "completed", result.errorMessage)
  }
  const next = await backend.startTurn(input("Text follow-up", []))
  assert.equal(next.status, "completed", next.errorMessage)
  assert.equal(prompts.length, 3)
  for (const [index, file] of [initial, steered].entries()) {
    const bytes = readImageAttachmentBytes(file.id, file.storageExt)
    assert.ok(bytes)
    const [text, image] = prompts[index]
    assert.ok(text?.type === "text")
    assert.match(text.text, /<attached_images>/)
    assert.ok(text.text.includes(getImageAttachmentDiskPath(file.id, ".png")))
    const other = index === 0 ? steered : initial
    assert.ok(!text.text.includes(getImageAttachmentDiskPath(other.id, ".png")))
    assert.deepEqual(image, { type: "image", mimeType: "image/png", data: bytes.toString("base64") })
    assert.equal(prompts[index].length, 2)
  }
  assert.deepEqual(prompts[2], [{ type: "text", text: "Text follow-up" }])
})

test("OpenCode resolves known vision and text models while preserving unknown capability", async (t) => {
  const vision = "test-provider/vision"
  const text = "test-provider/text"
  const unknown = "custom-provider/local-model"
  const missingInput = "test-provider/missing-input"
  const catalogFetch = t.mock.method(globalThis, "fetch", async (url: string) => {
    assert.equal(url, "https://models.dev/api.json")
    return Response.json({
      "test-provider": {
        models: {
          vision: { modalities: { input: ["text", "image"] } },
          text: { modalities: { input: ["text"] } },
          "missing-input": { modalities: { output: ["text"] } },
        },
      },
    })
  })
  await getModelsDevCatalog({ forceRefresh: true })
  const choices = [vision, text, unknown, missingInput].map((value) => ({ value, name: value }))
  const config: AcpConfigOption = {
    id: "model",
    name: "Model",
    category: "model",
    currentValue: vision,
    options: choices,
  }
  const [enriched] = await enrichAcpConfigOptionsVision("opencode", [config])
  assert.deepEqual(enriched.options, [
    { ...choices[0], supportsImage: true },
    { ...choices[1], supportsImage: false },
    choices[2],
    choices[3],
  ])
  for (const [currentValue, expected] of [
    [vision, true],
    [text, false],
    [unknown, undefined],
    [missingInput, undefined],
  ] as const) {
    for (const option of [config, enriched]) {
      assert.equal(
        await resolveActiveAcpModelSupportsImage(
          { authDriver: "opencode" },
          {
            configOptions: [{ ...option, currentValue }],
          },
          vision
        ),
        expected
      )
    }
  }
  assert.equal(
    await resolveActiveAcpModelSupportsImage({ authDriver: "opencode" }, { configOptions: [] }, vision),
    true
  )
  for (const authDriver of ["codex", "claude"]) {
    assert.deepEqual(await enrichAcpConfigOptionsVision(authDriver, [config]), [config])
    assert.equal(
      await resolveActiveAcpModelSupportsImage({ authDriver }, { configOptions: [enriched] }, vision),
      undefined
    )
  }
  assert.equal(catalogFetch.mock.callCount(), 1)
})

test("Built-in to ACP handoff includes disk paths from the newest five image-bearing user turns", async () => {
  const threadId = db.createThread({ space: "code", workspacePath: dir }).id
  const png = await raster().png().toBuffer()
  const files = []
  for (let i = 0; i < 6; i++) {
    const image = await ingestChatImage({ filename: `historical-${i}.png`, buffer: png, threadId })
    files.push(image)
    db.promoteChatAttachments({ threadId, fileIds: [image.id] })
    const run = db.createRun({
      threadId,
      agentId: "builtin",
      provider: "openai",
      model: "gpt-4o",
      status: "completed",
    })
    db.addMessage(threadId, {
      role: "user",
      content: `Historical request ${i}`,
      agentId: "builtin",
      runId: run.id,
      parts: [{ type: "attachment", kind: "image", fileId: image.id, name: image.name }],
    })
  }
  for (let i = 0; i < 5; i++) {
    db.addMessage(threadId, { role: "user", content: `Text-only history ${i}`, parts: [] })
  }
  const paths = files.map((image) => getImageAttachmentDiskPath(image.id, ".png"))
  fs.rmSync(paths[3])
  const backend = new AcpBackend("acp:codex")
  const target = db.createRun({ threadId, agentId: backend.id, provider: "acp", model: "default" })
  const handoff = await createContextHandoffHooks().prepareForTurn({
    threadId,
    runId: target.id,
    runOrdinal: target.ordinal,
    targetAgentId: backend.id,
    targetBackend: backend,
    targetModelId: "default",
    userContent: "Continue",
    attachedFiles: [],
    workspacePath: dir,
  })
  assert.ok(handoff.handoffId)
  const imageXml = handoff.promptText.match(/<attached_images>\n([\s\S]*?)\n<\/attached_images>/)?.[1]
  assert.ok(imageXml)
  assert.deepEqual(
    [...imageXml.matchAll(/path="([^"]+)"/g)].map((match) => match[1]),
    [paths[1], paths[2], paths[4], paths[5]]
  )
  assert.equal(imageXml.match(/dimensions="32x18"/g)?.length, 4)
  const normalized = readImageAttachmentBytes(files[1].id, files[1].storageExt)
  assert.ok(normalized)
  assert.ok(!handoff.promptText.includes(normalized.toString("base64")))
  assert.doesNotMatch(handoff.promptText, /data:image\/|;base64,/)
})

test("OpenCode resolves openrouter/<subprovider>/<model> and Pi static catalog fallbacks", async () => {
  const config: AcpConfigOption = {
    id: "model",
    name: "Model",
    category: "model",
    currentValue: "openrouter/test-provider/text",
    options: [
      { value: "openrouter/test-provider/text", name: "OR Text" },
      { value: "openrouter/test-provider/vision", name: "OR Vision" },
      { value: "openai/gpt-4o", name: "GPT-4o (Pi fallback)" },
    ],
  }
  const [enriched] = await enrichAcpConfigOptionsVision("opencode", [config])
  assert.equal(enriched.options[0]?.supportsImage, false)
  assert.equal(enriched.options[1]?.supportsImage, true)
  assert.equal(enriched.options[2]?.supportsImage, true)
})

test("buildAcpImagePromptParts falls back to path-only when batch exceeds inline image budget", async () => {
  const threadId = db.createThread({ space: "code", workspacePath: dir }).id
  const png = await raster().png().toBuffer()
  const images = []
  for (let i = 0; i < 9; i++) {
    images.push(await ingestChatImage({ filename: `batch-${i}.png`, buffer: png, threadId }))
  }
  const result = buildAcpImagePromptParts({
    images,
    supportsImagePrompts: true,
    modelSupportsImages: true,
  })
  assert.ok(result.imageContextText?.includes("<attached_images>"))
  assert.equal(result.imageContextText?.match(/<image /g)?.length, 9)
  assert.deepEqual(result.imageBlocks, [])
})

test("first ACP to Built-in handoff injects inline without duplicating text and credits the real prior agent after failed retries", async () => {
  const threadId = db.createThread({ space: "code", workspacePath: dir }).id
  const acpRun = db.createRun({
    threadId,
    agentId: "acp:opencode",
    provider: "acp",
    model: "opencode/deepseek-v4.1-flash-free",
    status: "completed",
  })
  db.addMessage(threadId, {
    role: "user",
    content: "Analyze this layout",
    agentId: "acp:opencode",
    runId: acpRun.id,
    parts: [{ type: "text", text: "Analyze this layout" }],
  })
  db.addMessage(threadId, {
    role: "assistant",
    content: "The layout works well for desktop.",
    agentId: "acp:opencode",
    runId: acpRun.id,
    parts: [{ type: "text", text: "The layout works well for desktop." }],
  })
  // Simulate failed Built-in retry before the successful Built-in attempt
  db.createRun({
    threadId,
    agentId: "builtin",
    provider: "nvidia",
    model: "test-model",
    status: "failed",
  })
  const target = db.createRun({
    threadId,
    agentId: "builtin",
    provider: "gemini",
    model: "gemini-2.5-pro",
  })
  const handoff = await createContextHandoffHooks().prepareForTurn({
    threadId,
    runId: target.id,
    runOrdinal: target.ordinal,
    targetAgentId: "builtin",
    targetBackend: {
      id: "builtin",
      kind: "builtin",
      getCapabilities: async () => ({
        supportsPersistentSession: false,
        supportsNativeResume: false,
        supportsSessionLoad: false,
        supportsMidTurnSteer: true,
        supportsModelSwitchInSession: true,
        supportsModeSwitchInSession: true,
        supportsNativeHistoryInjection: true,
        supportsNativeRollback: false,
        supportedPermissionModes: [],
      }),
      startTurn: async () => ({ status: "completed" }),
      cancelTurn: async () => {},
      rollbackSession: async () => true,
    },
    targetModelId: "gemini-2.5-pro",
    userContent: "Will this work on mobile?",
    attachedFiles: [],
    workspacePath: dir,
  })
  assert.ok(handoff.handoffId)
  assert.equal(handoff.injectedNatively, false)
  assert.match(handoff.promptText.slice(0, handoff.inlineContextLength), /The layout works well for desktop/)
  assert.equal(handoff.promptText.slice(handoff.inlineContextLength), "Will this work on mobile?")
  assert.equal(handoff.divider?.fromAgentName, "OpenCode")
  assert.equal(handoff.divider?.toAgentName, "Built-in Agent")
  assert.equal(handoff.divider?.strategy, "full_thread_summary")
})

test("Built-in rebuild after pair deletion skips a redundant handoff divider when Built-in already owns the latest turn", async () => {
  const threadId = db.createThread({ space: "code", workspacePath: dir }).id
  const acpRun = db.createRun({
    threadId,
    agentId: "acp:opencode",
    provider: "acp",
    model: "opencode/deepseek-v4.1-flash-free",
    status: "completed",
  })
  db.addMessage(threadId, {
    role: "user",
    content: "Initial ACP turn",
    agentId: "acp:opencode",
    runId: acpRun.id,
    parts: [{ type: "text", text: "Initial ACP turn" }],
  })
  db.addMessage(threadId, {
    role: "assistant",
    content: "ACP reply",
    agentId: "acp:opencode",
    runId: acpRun.id,
    parts: [{ type: "text", text: "ACP reply" }],
  })
  const builtinRun = db.createRun({
    threadId,
    agentId: "builtin",
    provider: "gemini",
    model: "gemini-2.5-pro",
    status: "completed",
  })
  db.addMessage(threadId, {
    role: "user",
    content: "Built-in follow-up",
    agentId: "builtin",
    runId: builtinRun.id,
    parts: [{ type: "text", text: "Built-in follow-up" }],
  })
  db.addMessage(threadId, {
    role: "assistant",
    content: "Built-in reply",
    agentId: "builtin",
    runId: builtinRun.id,
    parts: [{ type: "text", text: "Built-in reply" }],
  })
  // Simulate invalidated Built-in session after deleting a later failed message pair.
  const session = db.getOrCreateAgentSession({
    threadId,
    agentId: "builtin",
    driverKind: "builtin",
    workspacePath: dir,
  })
  db.updateAgentSession(session.id, { lastSyncedRunOrdinal: 0 })

  const nextRun = db.createRun({
    threadId,
    agentId: "builtin",
    provider: "gemini",
    model: "gemini-2.5-pro",
  })
  const handoff = await createContextHandoffHooks().prepareForTurn({
    threadId,
    runId: nextRun.id,
    runOrdinal: nextRun.ordinal,
    targetAgentId: "builtin",
    targetBackend: {
      id: "builtin",
      kind: "builtin",
      getCapabilities: async () => ({
        supportsPersistentSession: false,
        supportsNativeResume: false,
        supportsSessionLoad: false,
        supportsMidTurnSteer: true,
        supportsModelSwitchInSession: true,
        supportsModeSwitchInSession: true,
        supportsNativeHistoryInjection: true,
        supportsNativeRollback: false,
        supportedPermissionModes: [],
      }),
      startTurn: async () => ({ status: "completed" }),
      cancelTurn: async () => {},
      rollbackSession: async () => true,
    },
    targetModelId: "gemini-2.5-pro",
    userContent: "Retry after deletion",
    attachedFiles: [],
    workspacePath: dir,
  })
  assert.equal(handoff.handoffId, null)
  assert.equal(handoff.divider, undefined)
  assert.equal(handoff.promptText, "Retry after deletion")
})
