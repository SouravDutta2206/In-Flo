import { getSupportedThinkingLevels, type Api, type Model as PiModel } from "@earendil-works/pi-ai"
import { getAllProvidersRaw } from "@/server/db"
import { mapConcurrent } from "@/server/infrastructure/async-lock"
import {
  PI_PROVIDER_CATALOGS,
  findPiCatalogModel,
  getOllamaBaseUrl,
  inferReasoningSupport,
} from "@/server/llm/adapters/pi-adapter"
import { fetchOllamaModelMetadata, resolveEffectiveOllamaNumCtx } from "@/server/llm/adapters/ollama-stream"
import {
  findInModelsDevCatalog,
  getModelsDevCatalog,
  type ModelsDevCatalog,
  type ModelsDevEntry,
} from "@/server/llm/catalog/models-dev"
import type { Model, ThinkingLevel } from "@/shared/contracts/models"

const CATALOG_MEMORY_TTL_MS = 30_000
const OLLAMA_SHOW_CONCURRENCY = 4

const GEMINI_BLOCKED = [
  "audio",
  "tts",
  "embed",
  "robot",
  "computer",
  "research",
  "live",
  "translate",
  "aqa",
  "custom",
  "image",
  "imagen",
  "veo",
  "lyria",
]
const OPENAI_BLOCKED = [
  "whisper",
  "tts",
  "dall-e",
  "embedding",
  "moderation",
  "realtime",
  "audio",
  "transcribe",
  "image",
  "sora",
  "babbage",
  "davinci",
]
const NVIDIA_BLOCKED = [
  "embed",
  "rerank",
  "nvclip",
  "gliner",
  "pii",
  "safety",
  "guard",
  "detector",
  "translate",
  "whisper",
  "tts",
  "reward",
  "parse",
  "ocr",
  "calibration",
]

const globalForModelCatalog = globalThis as unknown as {
  __infloModelCatalogCache?: { key: string; models: Model[]; fetchedAt: number }
}

const fromPiModel = (m: PiModel<Api>, providerOverride?: string): Model => ({
  name: m.name,
  model_id: m.id,
  provider: providerOverride || m.provider,
  capabilities: { input: [...(m.input || ["text"])], output: ["text"] },
  reasoning: Boolean(m.reasoning),
  thinkingLevels: getSupportedThinkingLevels(m) as ThinkingLevel[],
  contextWindow: m.contextWindow,
  maxTokens: m.maxTokens,
})

const fromModelsDevEntry = (entry: ModelsDevEntry, provider: string): Model => ({
  name: entry.name,
  model_id: entry.id,
  provider,
  capabilities: { input: entry.inputModalities, output: entry.outputModalities },
  reasoning: entry.reasoning,
  thinkingLevels: entry.thinkingLevels,
  contextWindow: entry.contextWindow,
  maxTokens: entry.maxTokens,
  ...(provider === "openrouter" && (entry.id.endsWith(":free") || entry.id === "openrouter/free")
    ? { isFree: true }
    : {}),
})

const formatModelIdTitle = (modelId: string): string =>
  modelId
    .split("/")
    .pop()!
    .replace(/-/g, " ")
    .replace(/\b\w/g, (c) => c.toUpperCase())

async function fetchJsonWithTimeout<T>(
  url: string,
  opts?: { headers?: Record<string, string>; timeoutMs?: number }
): Promise<T | null> {
  try {
    const res = await fetch(url, {
      headers: opts?.headers,
      signal: AbortSignal.timeout(opts?.timeoutMs ?? 6000),
    })
    return res.ok ? ((await res.json()) as T) : null
  } catch {
    return null
  }
}

function buildFallbackCatalog(
  provider: string,
  devProvider: string,
  devCatalog: ModelsDevCatalog,
  opts?: { filterId?: (id: string) => boolean; reversePi?: boolean; mergePiFirst?: boolean }
): { fallback: Model[]; piModels: Model[] } {
  const filter = opts?.filterId
  const piModels = Object.values(PI_PROVIDER_CATALOGS[provider] || {})
    .filter((m) => !filter || filter(m.id))
    .map((m) => fromPiModel(m, provider))
  if (opts?.reversePi) piModels.reverse()

  const devModels = Object.values(devCatalog[devProvider] || {})
    .filter((m) => !filter || filter(m.id))
    .map((m) => fromModelsDevEntry(m, provider))

  const fallback = opts?.mergePiFirst
    ? devModels.length > 0
      ? [...piModels, ...devModels]
      : piModels
    : devModels.length > 0
      ? devModels
      : piModels
  return { fallback, piModels }
}

function enrichLiveModel(opts: {
  provider: string
  devProvider: string
  modelId: string
  fallbackName: string
  fallbackInput?: string[]
  fallbackOutput?: string[]
  fallbackContext?: number
  fallbackReasoning?: boolean
  devCatalog: ModelsDevCatalog
}): Model {
  const devMatch = findInModelsDevCatalog(opts.devCatalog, opts.devProvider, opts.modelId)
  if (devMatch) {
    return {
      name: devMatch.name || opts.fallbackName,
      model_id: opts.modelId,
      provider: opts.provider,
      capabilities: { input: devMatch.inputModalities, output: devMatch.outputModalities },
      reasoning: devMatch.reasoning,
      thinkingLevels: devMatch.thinkingLevels,
      contextWindow: devMatch.contextWindow ?? opts.fallbackContext,
      maxTokens: devMatch.maxTokens,
    }
  }
  const piMatch = findPiCatalogModel(opts.provider, opts.modelId)
  if (piMatch) return fromPiModel(piMatch, opts.provider)

  const reasoning = opts.fallbackReasoning ?? inferReasoningSupport(opts.provider, opts.modelId)
  return {
    name: opts.fallbackName,
    model_id: opts.modelId,
    provider: opts.provider,
    capabilities: { input: opts.fallbackInput || ["text"], output: opts.fallbackOutput || ["text"] },
    reasoning,
    thinkingLevels: reasoning ? ["off", "low", "medium", "high"] : ["off"],
    contextWindow: opts.fallbackContext,
  }
}

async function fetchOllamaModels(): Promise<Model[]> {
  const baseUrl = getOllamaBaseUrl()
  const data = await fetchJsonWithTimeout<{ models?: Array<{ name?: string; model?: string }> }>(
    `${baseUrl}/api/tags`,
    { timeoutMs: 4000 }
  )
  const modelIds = (data?.models || []).map((m) => m.model || m.name || "").filter(Boolean)
  if (modelIds.length === 0) return []

  const configuredNumCtx = resolveEffectiveOllamaNumCtx()
  return mapConcurrent(modelIds, OLLAMA_SHOW_CONCURRENCY, async (modelId) => {
    const meta = await fetchOllamaModelMetadata(baseUrl, modelId, inferReasoningSupport("ollama", modelId))
    const effectiveCtx =
      meta.maxContextWindow && Number.isFinite(meta.maxContextWindow) && meta.maxContextWindow >= 2048
        ? Math.min(configuredNumCtx, meta.maxContextWindow)
        : configuredNumCtx
    return {
      name: modelId,
      model_id: modelId,
      provider: "ollama",
      capabilities: { input: meta.inputModalities, output: ["text"] },
      reasoning: meta.supportsThinking,
      thinkingLevels: meta.supportsThinking ? ["off", "low", "medium", "high"] : ["off"],
      contextWindow: effectiveCtx,
      maxTokens: Math.min(8192, Math.max(4096, Math.floor(effectiveCtx / 2))),
    }
  })
}

interface ProviderFetchSpec {
  provider: string
  devProvider: string
  requireKey?: boolean
  fallbackOpts?: { filterId?: (id: string) => boolean; reversePi?: boolean; mergePiFirst?: boolean }
  buildRequest: (apiKey: string) => { url: string; headers?: Record<string, string>; timeoutMs?: number }
  parse: (json: Record<string, unknown>, devCatalog: ModelsDevCatalog, piModels: Model[]) => Model[]
  fallbackOnEmpty?: boolean
}

const geminiVersionScore = (id: string): number => {
  const m = id.match(/gemini-(\d+(?:\.\d+)?)/i)
  if (m) return 1000 + parseFloat(m[1]) * 10
  const g = id.match(/gemma-?(\d+)/i)
  return g ? parseInt(g[1], 10) : 0
}

const PROVIDER_SPECS: ProviderFetchSpec[] = [
  {
    provider: "gemini",
    devProvider: "google",
    requireKey: true,
    fallbackOnEmpty: true,
    fallbackOpts: { filterId: (id) => !id.includes("deep-research") && !id.includes("robotics") },
    buildRequest: (apiKey) => ({
      url: `https://generativelanguage.googleapis.com/v1beta/models?key=${encodeURIComponent(apiKey)}&pageSize=100`,
      timeoutMs: 8000,
    }),
    parse: (json, devCatalog) => {
      const seen = new Set<string>()
      const out: Model[] = []
      for (const m of (json.models || []) as Array<{
        name: string
        displayName?: string
        supportedGenerationMethods?: string[]
        inputTokenLimit?: number
      }>) {
        if (!m.supportedGenerationMethods?.includes("generateContent")) continue
        const cleanId = m.name.replace(/^models\//, "")
        const code = cleanId.toLowerCase(),
          display = (m.displayName || "").toLowerCase()
        if (/-\d{3}$/.test(code) || GEMINI_BLOCKED.some((kw) => code.includes(kw) || display.includes(kw)))
          continue
        if ((!code.includes("gemini") && !code.includes("gemma")) || seen.has(code)) continue
        seen.add(code)
        out.push(
          enrichLiveModel({
            provider: "gemini",
            devProvider: "google",
            modelId: cleanId,
            fallbackName: m.displayName || cleanId,
            fallbackInput: code.includes("gemma") ? ["text"] : ["text", "image"],
            fallbackContext: m.inputTokenLimit,
            devCatalog,
          })
        )
      }
      return out
        .map((m) => ({ m, score: geminiVersionScore(m.model_id) }))
        .sort((a, b) => b.score - a.score)
        .map((entry) => entry.m)
    },
  },
  {
    provider: "anthropic",
    devProvider: "anthropic",
    requireKey: true,
    fallbackOnEmpty: true,
    fallbackOpts: { reversePi: true },
    buildRequest: (apiKey) => ({
      url: "https://api.anthropic.com/v1/models?limit=100",
      headers: { "x-api-key": apiKey, "anthropic-version": "2023-06-01" },
    }),
    parse: (json, devCatalog) =>
      ((json.data || []) as Array<{ id: string; display_name?: string }>).map((m) =>
        enrichLiveModel({
          provider: "anthropic",
          devProvider: "anthropic",
          modelId: m.id,
          fallbackName: m.display_name || m.id,
          fallbackInput: ["text", "image"],
          devCatalog,
        })
      ),
  },
  {
    provider: "openai",
    devProvider: "openai",
    requireKey: true,
    fallbackOnEmpty: true,
    fallbackOpts: { reversePi: true },
    buildRequest: (apiKey) => ({
      url: "https://api.openai.com/v1/models",
      headers: { Authorization: `Bearer ${apiKey}` },
    }),
    parse: (json, devCatalog) =>
      ((json.data || []) as Array<{ id: string; created?: number }>)
        .filter((m) => {
          const l = m.id.toLowerCase()
          return !OPENAI_BLOCKED.some((kw) => l.includes(kw)) && /^(gpt-|o1|o3|o4|chatgpt-)/.test(l)
        })
        .sort((a, b) => (b.created || 0) - (a.created || 0))
        .map((m) =>
          enrichLiveModel({
            provider: "openai",
            devProvider: "openai",
            modelId: m.id,
            fallbackName: m.id,
            fallbackInput: ["text", "image"],
            devCatalog,
          })
        ),
  },
  {
    provider: "groq",
    devProvider: "groq",
    requireKey: true,
    buildRequest: (apiKey) => ({
      url: "https://api.groq.com/openai/v1/models",
      headers: { Authorization: `Bearer ${apiKey}` },
    }),
    parse: (json, devCatalog) =>
      ((json.data || []) as Array<{ id: string; context_window?: number }>)
        .filter((m) => !m.id.toLowerCase().includes("whisper") && !m.id.toLowerCase().includes("tts"))
        .map((m) => {
          const l = m.id.toLowerCase()
          const isVision = l.includes("vision") || l.includes("scout") || l.includes("llava")
          return enrichLiveModel({
            provider: "groq",
            devProvider: "groq",
            modelId: m.id,
            fallbackName: formatModelIdTitle(m.id),
            fallbackInput: isVision ? ["text", "image"] : ["text"],
            fallbackContext: m.context_window,
            devCatalog,
          })
        }),
  },
  {
    provider: "nvidia",
    devProvider: "nvidia",
    requireKey: true,
    fallbackOnEmpty: true,
    fallbackOpts: { mergePiFirst: true },
    buildRequest: (apiKey) => ({
      url: "https://integrate.api.nvidia.com/v1/models",
      headers: { Authorization: `Bearer ${apiKey}` },
      timeoutMs: 8000,
    }),
    parse: (json, devCatalog, piModels) => {
      const live = ((json.data || []) as Array<{ id: string }>)
        .filter((m) => !NVIDIA_BLOCKED.some((kw) => m.id.toLowerCase().includes(kw)))
        .map((m) => {
          const l = m.id.toLowerCase()
          const isVision =
            l.includes("-vl-") || l.includes("vision") || l.includes("omni") || l.includes("gemma-3")
          return enrichLiveModel({
            provider: "nvidia",
            devProvider: "nvidia",
            modelId: m.id,
            fallbackName: formatModelIdTitle(m.id),
            fallbackInput: isVision ? ["text", "image"] : ["text"],
            devCatalog,
          })
        })
      return live.length > 0 ? [...live, ...piModels] : []
    },
  },
  {
    provider: "openrouter",
    devProvider: "openrouter",
    fallbackOnEmpty: true,
    buildRequest: () => ({ url: "https://openrouter.ai/api/v1/models", timeoutMs: 8000 }),
    parse: (json, devCatalog) =>
      (
        (json.data || []) as Array<{
          id: string
          name?: string
          context_length?: number
          supported_parameters?: string[]
          pricing?: { prompt?: string; completion?: string }
          architecture?: { input_modalities?: string[]; output_modalities?: string[] }
        }>
      ).map((e) => {
        const p = parseFloat(e.pricing?.prompt ?? "1"),
          c = parseFloat(e.pricing?.completion ?? "1")
        const isFree =
          e.id.endsWith(":free") ||
          e.id === "openrouter/free" ||
          (Number.isFinite(p) && Number.isFinite(c) && p === 0 && c === 0)
        const model = enrichLiveModel({
          provider: "openrouter",
          devProvider: "openrouter",
          modelId: e.id,
          fallbackName: (e.name || e.id).split(":").pop()?.trim() || e.id,
          fallbackInput: e.architecture?.input_modalities || ["text"],
          fallbackOutput: e.architecture?.output_modalities || ["text"],
          fallbackContext: e.context_length,
          fallbackReasoning:
            Boolean(e.supported_parameters?.includes("reasoning")) ||
            inferReasoningSupport("openrouter", e.id),
          devCatalog,
        })
        return isFree ? { ...model, isFree: true } : model
      }),
  },
]

async function fetchProviderModels(
  spec: ProviderFetchSpec,
  apiKey: string,
  devCatalog: ModelsDevCatalog
): Promise<Model[]> {
  if (spec.requireKey && !apiKey) return []
  const req = spec.buildRequest(apiKey)
  const json = await fetchJsonWithTimeout<Record<string, unknown>>(req.url, {
    headers: req.headers,
    timeoutMs: req.timeoutMs,
  })
  const getFallback = () =>
    buildFallbackCatalog(spec.provider, spec.devProvider, devCatalog, spec.fallbackOpts)
  if (!json) return getFallback().fallback
  const piModels = spec.provider === "nvidia" ? getFallback().piModels : []
  const live = spec.parse(json, devCatalog, piModels)
  return spec.fallbackOnEmpty && live.length === 0 ? getFallback().fallback : live
}

export async function listAllAvailableModels(opts?: { forceRefresh?: boolean }): Promise<Model[]> {
  const providers = getAllProvidersRaw()
  const keyMap = new Map(providers.map((p) => [p.provider, p.apiKey]))

  const cacheKey = `${getOllamaBaseUrl()}|${providers
    .map((p) => `${p.provider}:${p.apiKey.length}:${p.apiKey.slice(-4)}:${p.models.join(",")}`)
    .sort()
    .join(";")}`
  const cached = globalForModelCatalog.__infloModelCatalogCache
  if (
    !opts?.forceRefresh &&
    cached &&
    cached.key === cacheKey &&
    Date.now() - cached.fetchedAt < CATALOG_MEMORY_TTL_MS
  ) {
    return cached.models
  }

  const devCatalog = await getModelsDevCatalog({ forceRefresh: opts?.forceRefresh })
  const [ollama, ...fetched] = await Promise.all([
    fetchOllamaModels(),
    ...PROVIDER_SPECS.map((spec) => fetchProviderModels(spec, keyMap.get(spec.provider) || "", devCatalog)),
  ])
  const huggingface = keyMap.get("huggingface")
    ? buildFallbackCatalog("huggingface", "huggingface", devCatalog).fallback
    : []

  const manual: Model[] = []
  for (const p of providers) {
    if (p.provider === "tavily") continue
    const devProvider = p.provider === "gemini" ? "google" : p.provider
    for (const modelId of p.models) {
      manual.push(
        enrichLiveModel({ provider: p.provider, devProvider, modelId, fallbackName: modelId, devCatalog })
      )
    }
  }

  const seen = new Set<string>()
  const deduped: Model[] = []
  for (const m of [...ollama, ...fetched.flat(), ...huggingface, ...manual]) {
    const k = `${m.provider}:${m.model_id}`
    if (!seen.has(k)) {
      seen.add(k)
      deduped.push(m)
    }
  }

  globalForModelCatalog.__infloModelCatalogCache = { key: cacheKey, models: deduped, fetchedAt: Date.now() }
  return deduped
}
