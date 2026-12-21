import assert from "node:assert/strict"
import test from "node:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "inflo-pi-"))
process.env.INFLO_DATA_DIR = dir
delete process.env.INFLO_ATTACHMENTS_DIR
const { buildPiModel, syncLiveModelInputModalities } = await import("@/server/llm/adapters/pi-adapter")
const db = await import("@/server/db")

test.after(() => {
  db.getDb().close()
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
})

test("buildPiModel fails closed to text-only for unknown models and honors live catalog modalities", () => {
  try {
    // Unknown models across all providers must fail closed to ["text"] (never optimistically claim "image").
    for (const [provider, modelId] of [
      ["openrouter", "acme/unknown-text-only-model"],
      ["openai", "gpt-unknown-999"],
      ["anthropic", "claude-unknown-999"],
      ["gemini", "gemini-unknown-999"],
      ["custom-unknown", "some/model"],
    ] as const) {
      const { model } = buildPiModel(provider, modelId)
      assert.deepEqual(
        model.input,
        ["text"],
        `Expected unknown ${provider}:${modelId} to default to ["text"]`
      )
    }

    // Live catalog modalities (e.g. from OpenRouter architecture.input_modalities) are respected when synced.
    syncLiveModelInputModalities([
      {
        provider: "openrouter",
        model_id: "acme/live-vision-model",
        capabilities: { input: ["text", "image"] },
      },
      {
        provider: "openrouter",
        model_id: "acme/live-text-model",
        capabilities: { input: ["text"] },
      },
    ])

    assert.deepEqual(buildPiModel("openrouter", "acme/live-vision-model").model.input, ["text", "image"])
    assert.deepEqual(buildPiModel("openrouter", "acme/live-text-model").model.input, ["text"])
  } finally {
    syncLiveModelInputModalities([])
  }
})

test("syncing unrecognized live models without input metadata keeps them text-only", async (t) => {
  const { listAllAvailableModels } = await import("@/server/llm/catalog/models-catalog")
  const models = {
    gemini: "gemini-unknown-new",
    anthropic: "claude-unknown-live",
    openai: "gpt-unknown-live",
  }
  for (const provider of Object.keys(models)) db.updateProviderSettings({ provider, apiKey: "test" })
  t.mock.method(globalThis, "fetch", async (url: string) => {
    if (url.includes("googleapis.com"))
      return Response.json({
        models: [{ name: "models/" + models.gemini, supportedGenerationMethods: ["generateContent"] }],
      })
    if (url.includes("anthropic.com")) return Response.json({ data: [{ id: models.anthropic }] })
    if (url.includes("openai.com")) return Response.json({ data: [{ id: models.openai }] })
    return Response.json({})
  })
  try {
    const catalog = await listAllAvailableModels({ forceRefresh: true })
    for (const [provider, id] of Object.entries(models)) {
      assert.deepEqual(
        catalog.find((m) => m.provider === provider && m.model_id === id)?.capabilities.input,
        ["text"]
      )
      assert.deepEqual(buildPiModel(provider, id).model.input, ["text"])
    }
  } finally {
    syncLiveModelInputModalities([])
  }
})
