import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { after, before, test } from "node:test"
import sharp from "sharp"

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "inflo-image-tools-"))
const workspaceDir = path.join(dir, "workspace")
fs.mkdirSync(workspaceDir, { recursive: true })
process.env.INFLO_DATA_DIR = path.join(dir, "data")
delete process.env.INFLO_ATTACHMENTS_DIR
process.env.INFLO_EMBED_OFFLINE = "1"

let db: typeof import("@/server/db")
let ingestChatImage: typeof import("@/server/attachments/ingest-image").ingestChatImage
let createImageViewTool: typeof import("@/server/tools/documents/image-tools").createImageViewTool
let assembleBuiltinTools: typeof import("@/server/agent/builtin/tool-assembly").assembleBuiltinTools
let buildBuiltinSystemPrompt: typeof import("@/server/agent/builtin/instructions").buildBuiltinSystemPrompt
let CitationRegistry: typeof import("@/server/agent/turns/citation-registry").CitationRegistry
let formatAttachedImagesXml: typeof import("@/server/agent/builtin/builtin-attachments").formatAttachedImagesXml

before(async () => {
  db = await import("@/server/db")
  ;({ ingestChatImage } = await import("@/server/attachments/ingest-image"))
  ;({ createImageViewTool } = await import("@/server/tools/documents/image-tools"))
  ;({ assembleBuiltinTools } = await import("@/server/agent/builtin/tool-assembly"))
  ;({ buildBuiltinSystemPrompt } = await import("@/server/agent/builtin/instructions"))
  ;({ CitationRegistry } = await import("@/server/agent/turns/citation-registry"))
  ;({ formatAttachedImagesXml } = await import("@/server/agent/builtin/builtin-attachments"))
  db.getDb()
})

after(() => {
  try {
    db.getDb().close()
  } catch {}
  fs.rmSync(dir, { recursive: true, force: true })
})

const makePng = (width = 40, height = 24) =>
  sharp({
    create: { width, height, channels: 4, background: { r: 24, g: 120, b: 220, alpha: 1 } },
  })
    .png()
    .toBuffer()

test("formatAttachedImagesXml emits ACP-compatible XML with id, name, and dimensions", () => {
  const xml = formatAttachedImagesXml([
    { id: "id-1", name: 'bug "v2" <1>.png', width: 1024, height: 768 },
    { id: "id-2", name: "plain.webp" },
  ])
  assert.equal(
    xml,
    [
      "<attached_images>",
      '  <image id="id-1" name="bug &quot;v2&quot; &lt;1&gt;.png" dimensions="1024x768" />',
      '  <image id="id-2" name="plain.webp" />',
      "</attached_images>",
    ].join("\n")
  )
})

test("view_image loads thread-owned attachment by file_id, blocks cross-thread access, and rejects text-only models", async () => {
  const threadA = db.createThread({ space: "chat" }).id
  const threadB = db.createThread({ space: "chat" }).id
  const img = await ingestChatImage({ filename: "chart.png", buffer: await makePng(), threadId: threadA })
  db.promoteChatAttachments({ threadId: threadA, fileIds: [img.id] })

  const visionTool = createImageViewTool({
    threadId: threadA,
    space: "chat",
    workspacePath: null,
    modelSupportsImages: true,
  })
  const ok = await visionTool.execute("c1", { file_id: img.id })
  assert.notEqual(ok.isError, true)
  assert.equal(ok.content.length, 2)
  assert.equal(ok.content[0]?.type, "text")
  assert.equal(ok.content[1]?.type, "image")
  assert.equal((ok.content[1] as { mimeType: string }).mimeType, "image/png")

  const otherThreadTool = createImageViewTool({
    threadId: threadB,
    space: "chat",
    workspacePath: null,
    modelSupportsImages: true,
  })
  const denied = await otherThreadTool.execute("c2", { file_id: img.id })
  assert.equal(denied.isError, true)

  const textOnlyTool = createImageViewTool({
    threadId: threadA,
    space: "chat",
    workspacePath: null,
    modelSupportsImages: false,
  })
  const rejected = await textOnlyTool.execute("c3", { file_id: img.id })
  assert.equal(rejected.isError, true)
  assert.equal(rejected.content.length, 1)
})

test("view_image reads and normalizes workspace images in Code space while enforcing workspace boundaries and rejecting SVG", async () => {
  const threadId = db.createThread({ space: "code", workspacePath: workspaceDir }).id
  fs.mkdirSync(path.join(workspaceDir, "assets"), { recursive: true })
  const bigPng = await makePng(2400, 1200)
  fs.writeFileSync(path.join(workspaceDir, "assets", "hero.png"), bigPng)
  fs.writeFileSync(path.join(workspaceDir, "assets", "icon.svg"), "<svg></svg>")
  const outsideFile = path.join(dir, "outside.png")
  fs.writeFileSync(outsideFile, await makePng())

  const codeTool = createImageViewTool({
    threadId,
    space: "code",
    workspacePath: workspaceDir,
    modelSupportsImages: true,
  })

  const loaded = await codeTool.execute("c1", { path: "assets/hero.png" })
  assert.notEqual(loaded.isError, true)
  assert.equal(loaded.content[1]?.type, "image")
  const details = loaded.details as { width: number; height: number; path: string }
  assert.equal(details.path, "assets/hero.png")
  assert.equal(details.width, 2048)
  assert.equal(details.height, 1024)

  const svgRes = await codeTool.execute("c2", { path: "assets/icon.svg" })
  assert.equal(svgRes.isError, true)
  assert.match((svgRes.content[0] as { text: string }).text, /read_file/)

  const escapeRes = await codeTool.execute("c3", { path: "../outside.png" })
  assert.equal(escapeRes.isError, true)
  assert.match((escapeRes.content[0] as { text: string }).text, /Access denied/)

  const chatTool = createImageViewTool({
    threadId,
    space: "chat",
    workspacePath: workspaceDir,
    modelSupportsImages: true,
  })
  const chatPathRes = await chatTool.execute("c4", { path: "assets/hero.png" })
  assert.equal(chatPathRes.isError, true)
})

test("assembleBuiltinTools and buildBuiltinSystemPrompt omit view_image for text-only models", () => {
  const base = {
    threadId: "t1",
    space: "code" as const,
    runId: "r1",
    workspacePath: workspaceDir,
    tavilyKey: "",
    selectedBankIds: [],
    citations: new CitationRegistry(),
    onSourcesUpdated: () => {},
    onPlanUpdate: () => {},
    onAskUser: () => {},
    onAskUserAnswered: () => {},
    onHtmlRender: () => {},
  }
  const textTools = assembleBuiltinTools({ ...base, modelSupportsImages: false }).map((t) => t.name)
  const visionTools = assembleBuiltinTools({ ...base, modelSupportsImages: true }).map((t) => t.name)
  assert.ok(!textTools.includes("view_image"))
  assert.ok(visionTools.includes("view_image"))

  const textPrompt = buildBuiltinSystemPrompt({
    space: "code",
    workspacePath: workspaceDir,
    systemDate: "2026-12-22",
    enabledToolGroups: [],
    modelSupportsImages: false,
  })
  const visionPrompt = buildBuiltinSystemPrompt({
    space: "code",
    workspacePath: workspaceDir,
    systemDate: "2026-12-22",
    enabledToolGroups: [],
    modelSupportsImages: true,
  })
  assert.ok(!textPrompt.includes("view_image"))
  assert.ok(visionPrompt.includes("view_image"))
})
