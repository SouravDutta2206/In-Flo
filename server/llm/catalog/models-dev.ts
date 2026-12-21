import type { ThinkingLevel } from "@/shared/contracts/models"
import { getDb, getSettingValue, runInTransaction, setSettingValue } from "@/server/db"

const MODELS_DEV_URL = "https://models.dev/api.json"
const CACHE_TTL_MS = 24 * 60 * 60 * 1000
const CACHE_KEY = "models_dev_cache_v2"
const VISION_CACHE_KEY = "models_dev_vision_v1"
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

interface ModelsDevCache {
  catalog: ModelsDevCatalog
  visionByModel?: Record<string, boolean>
  fetchedAt: number
}

const globalForCatalog = globalThis as unknown as {
  __infloModelsDev?: ModelsDevCache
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

function loadFromSqlite(): ModelsDevCache | null {
  try {
    const raw = getSettingValue(CACHE_KEY, "")
    const ts = Number(getSettingValue(CACHE_TS_KEY, "0"))
    if (!raw || !ts) return null
    const cache: ModelsDevCache = { catalog: JSON.parse(raw), fetchedAt: ts }
    try {
      const vision = JSON.parse(getSettingValue(VISION_CACHE_KEY, "null"))
      if (vision && typeof vision === "object" && !Array.isArray(vision)) cache.visionByModel = vision
    } catch {
      // An invalid optional index should not discard the Built-in catalog.
    }
    return cache
  } catch {
    return null
  }
}

function getCachedModelsDevSync(): ModelsDevCache | undefined {
  if (!globalForCatalog.__infloModelsDev && !globalForCatalog.__infloModelsDevDbChecked) {
    globalForCatalog.__infloModelsDevDbChecked = true
    globalForCatalog.__infloModelsDev = loadFromSqlite() ?? undefined
  }
  return globalForCatalog.__infloModelsDev
}

/** Warm or inspect the local index without starting a network refresh. */
export function getCachedModelsDevVisionSync(): Readonly<Record<string, boolean>> | undefined {
  return getCachedModelsDevSync()?.visionByModel
}

async function fetchAndCompactModelsDev(): Promise<ModelsDevCache> {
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

  const catalog: ModelsDevCatalog = {}
  const visionByModel: Record<string, boolean> = {}
  const tracked = new Set<string>(TRACKED_PROVIDERS)
  const filterMods = (arr?: string[]) => {
    const filtered = Array.isArray(arr) ? arr.filter((m) => VALID_MODALITIES.has(m)) : []
    return filtered.length > 0 ? filtered : ["text"]
  }
  for (const [prov, provider] of Object.entries(raw)) {
    const rawModels = provider?.models
    if (!rawModels) continue
    const entries: Record<string, ModelsDevEntry> | null = tracked.has(prov) ? {} : null
    for (const [key, m] of Object.entries(rawModels)) {
      if (!m || typeof m !== "object") continue
      const id = typeof m.id === "string" && m.id ? m.id : key
      const input = m.modalities?.input
      // Only Built-in defaults missing modalities to text. ACP needs to distinguish unknown.
      if (Array.isArray(input) && input.some((mod) => VALID_MODALITIES.has(mod))) {
        visionByModel[`${prov}/${id}`.toLowerCase()] = input.includes("image")
      }
      if (!entries) continue
      const reasoning = Boolean(m.reasoning)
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
    if (entries) catalog[prov] = entries
  }
  return { catalog, visionByModel, fetchedAt: Date.now() }
}

export async function getModelsDevCatalog(opts?: { forceRefresh?: boolean }): Promise<ModelsDevCatalog> {
  const now = Date.now(),
    force = Boolean(opts?.forceRefresh)
  const cached = getCachedModelsDevSync()
  if (!force && cached && now - cached.fetchedAt < CACHE_TTL_MS) return cached.catalog
  return (globalForCatalog.__infloModelsDevInflight ??= (async () => {
    try {
      const fresh = await fetchAndCompactModelsDev()
      globalForCatalog.__infloModelsDev = fresh
      globalForCatalog.__infloModelsDevDbChecked = true
      try {
        runInTransaction(getDb(), () => {
          setSettingValue(CACHE_KEY, JSON.stringify(fresh.catalog))
          setSettingValue(VISION_CACHE_KEY, JSON.stringify(fresh.visionByModel))
          setSettingValue(CACHE_TS_KEY, String(fresh.fetchedAt))
        })
      } catch (err) {
        console.warn("[In-Flo models.dev] Failed to persist cache:", err)
      }
      return fresh.catalog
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

function normalizeModelKey(providerRaw: string, modelIdRaw: string) {
  const norm = providerRaw.trim().toLowerCase()
  const prov = norm === "gemini" ? "google" : norm
  const cleanId = prov === "google" ? modelIdRaw.trim().replace(/^models\//, "") : modelIdRaw.trim()
  return { prov, cleanId }
}

export function lookupModelsDevEntrySync(providerRaw: string, modelIdRaw: string): ModelsDevEntry | null {
  const { prov, cleanId } = normalizeModelKey(providerRaw, modelIdRaw)
  const cached = getCachedModelsDevSync()
  return cached ? findInModelsDevCatalog(cached.catalog, prov, cleanId) : null
}

export function lookupModelsDevVisionSync(providerRaw: string, modelIdRaw: string): boolean | undefined {
  const vision = getCachedModelsDevVisionSync()
  if (!vision) {
    // The legacy cache defaulted missing modalities to text.
    if (lookupModelsDevEntrySync(providerRaw, modelIdRaw)?.inputModalities.includes("image")) return true
    return undefined
  }
  const { prov, cleanId } = normalizeModelKey(providerRaw, modelIdRaw)
  const supported = vision[`${prov}/${cleanId.toLowerCase()}`]
  return typeof supported === "boolean" ? supported : undefined
}
