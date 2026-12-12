import { stmt } from "@/server/db/core/statements"
import { getDb } from "@/server/db/core/connection"
import { normalizeProviderId, nowIso, safeJsonParse } from "@/server/db/core/serialization"

export const KNOWN_PROVIDERS = [
  "openrouter",
  "gemini",
  "groq",
  "nvidia",
  "anthropic",
  "openai",
  "ollama",
  "huggingface",
  "tavily",
] as const

export function getProviderApiKey(provider: string): string {
  const row = stmt(getDb(), "SELECT api_key FROM providers WHERE provider = ?").get(
    normalizeProviderId(provider)
  ) as { api_key: string } | undefined
  return row?.api_key || ""
}

export function getAllProvidersRaw(): Array<{ provider: string; apiKey: string; models: string[] }> {
  const rows = stmt(getDb(), "SELECT provider, api_key, models_json FROM providers").all() as Array<{
    provider: string
    api_key: string
    models_json: string
  }>
  const map = new Map(
    rows.map((r) => {
      const models = safeJsonParse<string[]>(r.models_json, [])
      return [r.provider, { apiKey: r.api_key || "", models: Array.isArray(models) ? models : [] }]
    })
  )
  return KNOWN_PROVIDERS.map((p) => ({
    provider: p,
    apiKey: map.get(p)?.apiKey || "",
    models: map.get(p)?.models || [],
  }))
}

export function updateProviderSettings(input: {
  provider: string
  apiKey?: string
  clearKey?: boolean
  models?: string[]
}): void {
  const db = getDb()
  const norm = normalizeProviderId(input.provider)
  const existing = stmt(db, "SELECT api_key, models_json FROM providers WHERE provider = ?").get(norm) as
    { api_key: string; models_json: string } | undefined
  const nextKey = input.clearKey
    ? ""
    : input.apiKey !== undefined
      ? input.apiKey.trim()
      : existing?.api_key || ""
  const nextModels =
    input.models !== undefined
      ? JSON.stringify(input.models.map((m) => m.trim()).filter(Boolean))
      : existing?.models_json || "[]"
  stmt(
    db,
    `INSERT INTO providers (provider, api_key, models_json, updated_at) VALUES (?, ?, ?, ?)
     ON CONFLICT(provider) DO UPDATE SET
       api_key = excluded.api_key, models_json = excluded.models_json, updated_at = excluded.updated_at`
  ).run(norm, nextKey, nextModels, nowIso())
}
