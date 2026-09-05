import type { ThinkingLevel } from "@/types/models"
import { getSettingValue, setSettingValue } from "@/server/db"

const MODELS_DEV_URL = "https://models.dev/api.json"
const CACHE_TTL_MS = 24 * 60 * 60 * 1000 // 24 hours
const CACHE_KEY = "models_dev_cache_v2"
const CACHE_TS_KEY = "models_dev_fetched_at_v2"

const TRACKED_PROVIDERS = [
  "google",
  "anthropic",
  "openai",
  "groq",
  "nvidia",
  "openrouter",
  "huggingface",
] as const

type ReasoningOption =
  | { type: "effort"; values?: string[] }
  | { type: "toggle" }
  | { type: "budget_tokens"; min?: number; max?: number }
  | { type: string; [key: string]: unknown }

export interface ModelsDevEntry {
  id: string
  name: string
  reasoning: boolean
  thinkingLevels: ThinkingLevel[]
  toolCall: boolean
  inputModalities: string[]
  outputModalities: string[]
  contextWindow?: number
  maxTokens?: number
}

export type ModelsDevCatalog = Record<string, Record<string, ModelsDevEntry>>

const globalForCatalog = globalThis as unknown as {
  __infloModelsDev?: { catalog: ModelsDevCatalog; fetchedAt: number }
  __infloModelsDevInflight?: Promise<ModelsDevCatalog>
}

const VALID_LEVELS: ThinkingLevel[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"]

/**
 * Convert models.dev `reasoning_options` array into normalized ThinkingLevel[].
 */
export function parseModelsDevThinkingLevels(
  reasoning: boolean,
  options?: ReasoningOption[]
): ThinkingLevel[] {
  if (!reasoning) return ["off"]
  if (!Array.isArray(options) || options.length === 0) {
    return ["off", "low", "medium", "high"]
  }

  const levels = new Set<ThinkingLevel>()

  for (const opt of options) {
    if (!opt || typeof opt !== "object") continue
    if (opt.type === "toggle") {
      levels.add("off")
    } else if (opt.type === "budget_tokens") {
      levels.add("minimal")
      levels.add("low")
      levels.add("medium")
      levels.add("high")
    } else if (opt.type === "effort" && Array.isArray(opt.values)) {
      for (const raw of opt.values) {
        const v = String(raw).toLowerCase()
        if (v === "none" || v === "off") {
          levels.add("off")
        } else if (v === "minimal") {
          levels.add("minimal")
        } else if (v === "low") {
          levels.add("low")
        } else if (v === "medium" || v === "default") {
          levels.add("medium")
        } else if (v === "high") {
          levels.add("high")
        } else if (v === "xhigh") {
          levels.add("xhigh")
        } else if (v === "max") {
          levels.add("max")
        }
      }
    }
  }

  // If only "toggle" was specified (e.g. OpenRouter Gemma 4), expose standard reasoning toggle levels
  if (levels.size === 1 && levels.has("off")) {
    return ["off", "low", "medium", "high"]
  }

  if (levels.size === 0) {
    return ["off", "low", "medium", "high"]
  }

  return VALID_LEVELS.filter((l) => levels.has(l))
}

/** Build a Pi-compatible thinkingLevelMap from normalized ThinkingLevel[]. */
export function toPiThinkingLevelMap(
  levels: ThinkingLevel[]
): Record<ThinkingLevel, string | null> {
  const set = new Set(levels)
  return {
    off: set.has("off") ? "off" : null,
    minimal: set.has("minimal") ? "minimal" : null,
    low: set.has("low") ? "low" : null,
    medium: set.has("medium") ? "medium" : null,
    high: set.has("high") ? "high" : null,
    xhigh: set.has("xhigh") ? "xhigh" : null,
    max: set.has("max") ? "max" : null,
  }
}

function loadFromSqlite(): { catalog: ModelsDevCatalog; fetchedAt: number } | null {
  try {
    const raw = getSettingValue(CACHE_KEY, "")
    const ts = Number(getSettingValue(CACHE_TS_KEY, "0"))
    if (!raw || !ts) return null
    const catalog = JSON.parse(raw) as ModelsDevCatalog
    return { catalog, fetchedAt: ts }
  } catch {
    return null
  }
}

function saveToSqlite(catalog: ModelsDevCatalog, fetchedAt: number) {
  try {
    setSettingValue(CACHE_KEY, JSON.stringify(catalog))
    setSettingValue(CACHE_TS_KEY, String(fetchedAt))
  } catch (err) {
    console.warn("[In-Flo models.dev] Failed to persist cache:", err)
  }
}

async function fetchAndCompactModelsDev(): Promise<ModelsDevCatalog> {
  const res = await fetch(MODELS_DEV_URL, {
    signal: AbortSignal.timeout(12_000),
    headers: { Accept: "application/json" },
  })
  if (!res.ok) {
    throw new Error(`models.dev returned HTTP ${res.status}`)
  }

  const raw = (await res.json()) as Record<
    string,
    {
      models?: Record<
        string,
        {
          id?: string
          name?: string
          reasoning?: boolean
          reasoning_options?: ReasoningOption[]
          tool_call?: boolean
          modalities?: { input?: string[]; output?: string[] }
          limit?: { context?: number; output?: number }
        }
      >
    }
  >

  const compact: ModelsDevCatalog = {}

  for (const prov of TRACKED_PROVIDERS) {
    const rawModels = raw[prov]?.models
    if (!rawModels) continue
    const entries: Record<string, ModelsDevEntry> = {}

    for (const [key, m] of Object.entries(rawModels)) {
      const id = m.id || key
      const reasoning = Boolean(m.reasoning)
      const thinkingLevels = parseModelsDevThinkingLevels(reasoning, m.reasoning_options)
      const inputMods = (m.modalities?.input || ["text"]).filter((mod) =>
        ["text", "image", "audio", "video"].includes(mod)
      )
      const outputMods = (m.modalities?.output || ["text"]).filter((mod) =>
        ["text", "image", "audio", "video"].includes(mod)
      )
      entries[id] = {
        id,
        name: m.name || id,
        reasoning,
        thinkingLevels,
        toolCall: Boolean(m.tool_call),
        inputModalities: inputMods.length > 0 ? inputMods : ["text"],
        outputModalities: outputMods.length > 0 ? outputMods : ["text"],
        contextWindow: m.limit?.context,
        maxTokens: m.limit?.output,
      }
    }
    compact[prov] = entries
  }

  return compact
}

/**
 * Retrieve the cached models.dev metadata catalog (24h TTL in SQLite + memory).
 * Pass `{ forceRefresh: true }` to sync immediately.
 */
export async function getModelsDevCatalog(opts?: {
  forceRefresh?: boolean
}): Promise<ModelsDevCatalog> {
  const now = Date.now()
  const force = Boolean(opts?.forceRefresh)

  // 1. Check in-memory cache
  if (!force && globalForCatalog.__infloModelsDev) {
    if (now - globalForCatalog.__infloModelsDev.fetchedAt < CACHE_TTL_MS) {
      return globalForCatalog.__infloModelsDev.catalog
    }
  }

  // 2. Check SQLite cache
  if (!force) {
    const fromDb = loadFromSqlite()
    if (fromDb && now - fromDb.fetchedAt < CACHE_TTL_MS) {
      globalForCatalog.__infloModelsDev = fromDb
      return fromDb.catalog
    }
  }

  // 3. Deduplicate concurrent fetches
  if (!globalForCatalog.__infloModelsDevInflight) {
    globalForCatalog.__infloModelsDevInflight = (async () => {
      try {
        const fresh = await fetchAndCompactModelsDev()
        const ts = Date.now()
        globalForCatalog.__infloModelsDev = { catalog: fresh, fetchedAt: ts }
        saveToSqlite(fresh, ts)
        return fresh
      } catch (err) {
        console.warn(
          "[In-Flo models.dev] Sync failed, falling back to cached/bundled metadata:",
          err instanceof Error ? err.message : err
        )
        const stale = globalForCatalog.__infloModelsDev?.catalog || loadFromSqlite()?.catalog
        return stale || {}
      } finally {
        globalForCatalog.__infloModelsDevInflight = undefined
      }
    })()
  }

  return globalForCatalog.__infloModelsDevInflight
}

/** Synchronous lookup against already-loaded memory/SQLite models.dev cache. */
export function lookupModelsDevEntrySync(
  providerRaw: string,
  modelIdRaw: string
): ModelsDevEntry | null {
  const prov = providerRaw.trim().toLowerCase() === "gemini" ? "google" : providerRaw.trim().toLowerCase()
  const cleanId =
    prov === "google" ? modelIdRaw.trim().replace(/^models\//, "") : modelIdRaw.trim()

  const cached = globalForCatalog.__infloModelsDev || loadFromSqlite()
  if (!cached) return null
  globalForCatalog.__infloModelsDev = cached

  const provMap = cached.catalog[prov]
  if (!provMap) return null
  if (provMap[cleanId]) return provMap[cleanId]

  const lower = cleanId.toLowerCase()
  for (const entry of Object.values(provMap)) {
    if (entry.id.toLowerCase() === lower) return entry
  }
  return null
}
