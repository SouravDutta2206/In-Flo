import type { ThinkingLevel } from "@/shared/contracts/models"
import { getSettingValue, setSettingValue } from "@/server/db"

const MODELS_DEV_URL = "https://models.dev/api.json"
const CACHE_TTL_MS = 24 * 60 * 60 * 1000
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
const VALID_MODALITIES = new Set(["text", "image", "audio", "video"])
const VALID_LEVELS: ThinkingLevel[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"]
const EFFORT_ALIAS: Record<string, ThinkingLevel> = {
  none: "off",
  off: "off",
  minimal: "minimal",
  low: "low",
  medium: "medium",
  default: "medium",
  high: "high",
  xhigh: "xhigh",
  max: "max",
}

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
  __infloModelsDevDbChecked?: boolean
  __infloModelsDevInflight?: Promise<ModelsDevCatalog>
}

const catalogLowerIndexCache = new WeakMap<ModelsDevCatalog, Map<string, Map<string, ModelsDevEntry>>>()

export function findInModelsDevCatalog(
  catalog: ModelsDevCatalog,
  devProvider: string,
  modelId: string
): ModelsDevEntry | null {
  const provMap = catalog[devProvider]
  if (!provMap) return null
  if (provMap[modelId]) return provMap[modelId]

  let byProvider = catalogLowerIndexCache.get(catalog)
  if (!byProvider) {
    byProvider = new Map()
    catalogLowerIndexCache.set(catalog, byProvider)
  }
  let lowerMap = byProvider.get(devProvider)
  if (!lowerMap) {
    lowerMap = new Map(Object.values(provMap).map((e) => [e.id.toLowerCase(), e]))
    byProvider.set(devProvider, lowerMap)
  }
  return lowerMap.get(modelId.toLowerCase()) ?? null
}

export function parseModelsDevThinkingLevels(
  reasoning: boolean,
  options?: ReasoningOption[]
): ThinkingLevel[] {
  if (!reasoning) return ["off"]
  if (!Array.isArray(options) || options.length === 0) return ["off", "low", "medium", "high"]

  const levels = new Set<ThinkingLevel>()
  for (const opt of options) {
    if (!opt || typeof opt !== "object") continue
    if (opt.type === "toggle") levels.add("off")
    else if (opt.type === "budget_tokens") {
      for (const l of ["minimal", "low", "medium", "high"] as const) levels.add(l)
    } else if (opt.type === "effort" && Array.isArray(opt.values)) {
      for (const raw of opt.values) {
        const mapped = EFFORT_ALIAS[String(raw).toLowerCase()]
        if (mapped) levels.add(mapped)
      }
    }
  }
  if (levels.size === 0 || (levels.size === 1 && levels.has("off"))) return ["off", "low", "medium", "high"]
  return VALID_LEVELS.filter((l) => levels.has(l))
}

export function toPiThinkingLevelMap(levels: ThinkingLevel[]): Record<ThinkingLevel, string | null> {
  const set = new Set(levels)
  return Object.fromEntries(VALID_LEVELS.map((l) => [l, set.has(l) ? l : null])) as Record<
    ThinkingLevel,
    string | null
  >
}

function loadFromSqlite(): { catalog: ModelsDevCatalog; fetchedAt: number } | null {
  try {
    const raw = getSettingValue(CACHE_KEY, "")
    const ts = Number(getSettingValue(CACHE_TS_KEY, "0"))
    return raw && ts ? { catalog: JSON.parse(raw) as ModelsDevCatalog, fetchedAt: ts } : null
  } catch {
    return null
  }
}

async function fetchAndCompactModelsDev(): Promise<ModelsDevCatalog> {
  const res = await fetch(MODELS_DEV_URL, {
    signal: AbortSignal.timeout(12_000),
    headers: { Accept: "application/json" },
  })
  if (!res.ok) throw new Error(`models.dev returned HTTP ${res.status}`)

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
  const filterMods = (arr?: string[]) => {
    const filtered = (arr || ["text"]).filter((m) => VALID_MODALITIES.has(m))
    return filtered.length > 0 ? filtered : ["text"]
  }
  for (const prov of TRACKED_PROVIDERS) {
    const rawModels = raw[prov]?.models
    if (!rawModels) continue
    const entries: Record<string, ModelsDevEntry> = {}
    for (const [key, m] of Object.entries(rawModels)) {
      const id = m.id || key,
        reasoning = Boolean(m.reasoning)
      entries[id] = {
        id,
        name: m.name || id,
        reasoning,
        thinkingLevels: parseModelsDevThinkingLevels(reasoning, m.reasoning_options),
        toolCall: Boolean(m.tool_call),
        inputModalities: filterMods(m.modalities?.input),
        outputModalities: filterMods(m.modalities?.output),
        contextWindow: m.limit?.context,
        maxTokens: m.limit?.output,
      }
    }
    compact[prov] = entries
  }
  return compact
}

export async function getModelsDevCatalog(opts?: { forceRefresh?: boolean }): Promise<ModelsDevCatalog> {
  const now = Date.now(),
    force = Boolean(opts?.forceRefresh)
  if (
    !force &&
    globalForCatalog.__infloModelsDev &&
    now - globalForCatalog.__infloModelsDev.fetchedAt < CACHE_TTL_MS
  ) {
    return globalForCatalog.__infloModelsDev.catalog
  }
  if (!force && !globalForCatalog.__infloModelsDevDbChecked) {
    globalForCatalog.__infloModelsDevDbChecked = true
    const fromDb = loadFromSqlite()
    if (fromDb) {
      globalForCatalog.__infloModelsDev = fromDb
      if (now - fromDb.fetchedAt < CACHE_TTL_MS) return fromDb.catalog
    }
  }
  return (globalForCatalog.__infloModelsDevInflight ??= (async () => {
    try {
      const fresh = await fetchAndCompactModelsDev()
      const ts = Date.now()
      globalForCatalog.__infloModelsDev = { catalog: fresh, fetchedAt: ts }
      globalForCatalog.__infloModelsDevDbChecked = true
      try {
        setSettingValue(CACHE_KEY, JSON.stringify(fresh))
        setSettingValue(CACHE_TS_KEY, String(ts))
      } catch (err) {
        console.warn("[In-Flo models.dev] Failed to persist cache:", err)
      }
      return fresh
    } catch (err) {
      console.warn(
        "[In-Flo models.dev] Sync failed, falling back to cached/bundled metadata:",
        err instanceof Error ? err.message : err
      )
      return globalForCatalog.__infloModelsDev?.catalog || {}
    } finally {
      globalForCatalog.__infloModelsDevInflight = undefined
    }
  })())
}

export function lookupModelsDevEntrySync(providerRaw: string, modelIdRaw: string): ModelsDevEntry | null {
  const norm = providerRaw.trim().toLowerCase()
  const prov = norm === "gemini" ? "google" : norm
  const cleanId = prov === "google" ? modelIdRaw.trim().replace(/^models\//, "") : modelIdRaw.trim()
  if (!globalForCatalog.__infloModelsDev && !globalForCatalog.__infloModelsDevDbChecked) {
    globalForCatalog.__infloModelsDevDbChecked = true
    const fromDb = loadFromSqlite()
    if (fromDb) globalForCatalog.__infloModelsDev = fromDb
  }
  return globalForCatalog.__infloModelsDev
    ? findInModelsDevCatalog(globalForCatalog.__infloModelsDev.catalog, prov, cleanId)
    : null
}
