import { getSupportedThinkingLevels, type Api, type Model as PiModel } from "@earendil-works/pi-ai"
import { GOOGLE_MODELS } from "@earendil-works/pi-ai/providers/google.models"
import { ANTHROPIC_MODELS } from "@earendil-works/pi-ai/providers/anthropic.models"
import { OPENAI_MODELS } from "@earendil-works/pi-ai/providers/openai.models"
import { GROQ_MODELS } from "@earendil-works/pi-ai/providers/groq.models"
import { NVIDIA_MODELS } from "@earendil-works/pi-ai/providers/nvidia.models"
import { OPENROUTER_MODELS } from "@earendil-works/pi-ai/providers/openrouter.models"
import { HUGGINGFACE_MODELS } from "@earendil-works/pi-ai/providers/huggingface.models"
import { getAllProvidersRaw } from "@/server/db"
import {
  findPiCatalogModel,
  getOllamaBaseUrl,
  inferReasoningSupport,
} from "@/server/llm/pi-adapter"
import {
  DEFAULT_OLLAMA_NUM_CTX,
  extractOllamaContextLength,
  resolveEffectiveOllamaNumCtx,
  setCachedOllamaModelMetadata,
} from "@/server/llm/ollama-stream"
import {
  getModelsDevCatalog,
  type ModelsDevCatalog,
  type ModelsDevEntry,
} from "@/server/llm/models-dev"
import type { Model, ThinkingLevel } from "@/types/models"

const CAPABILITY_INPUT_MAP: Record<string, string> = {
  completion: "text",
  vision: "image",
  audio: "audio",
  video: "video",
  embedding: "text",
  tools: "text",
}

const GEMINI_BLOCKED_TERMS = [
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

const OPENAI_BLOCKED_TERMS = [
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

const NVIDIA_BLOCKED_TERMS = [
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

function fromPiModel(piModel: PiModel<Api>, providerOverride?: string): Model {
  const levels = getSupportedThinkingLevels(piModel) as ThinkingLevel[]
  return {
    name: piModel.name,
    model_id: piModel.id,
    provider: providerOverride || piModel.provider,
    capabilities: {
      input: [...(piModel.input || ["text"])],
      output: ["text"],
    },
    reasoning: Boolean(piModel.reasoning),
    thinkingLevels: levels,
    contextWindow: piModel.contextWindow,
    maxTokens: piModel.maxTokens,
  }
}

function fromModelsDevEntry(entry: ModelsDevEntry, provider: string): Model {
  const isFree =
    provider === "openrouter" &&
    (entry.id.endsWith(":free") || entry.id === "openrouter/free")
  return {
    name: entry.name,
    model_id: entry.id,
    provider,
    capabilities: {
      input: entry.inputModalities,
      output: entry.outputModalities,
    },
    reasoning: entry.reasoning,
    thinkingLevels: entry.thinkingLevels,
    contextWindow: entry.contextWindow,
    maxTokens: entry.maxTokens,
    ...(isFree ? { isFree: true } : {}),
  }
}

function findDevEntry(
  devCatalog: ModelsDevCatalog,
  devProvider: string,
  modelId: string
): ModelsDevEntry | null {
  const map = devCatalog[devProvider]
  if (!map) return null
  if (map[modelId]) return map[modelId]
  const lower = modelId.toLowerCase()
  for (const e of Object.values(map)) {
    if (e.id.toLowerCase() === lower) return e
  }
  return null
}

/**
 * Resolve rich metadata for a live-discovered model ID:
 *   1. Cached `models.dev` metadata (always freshest, 24h TTL + Refresh button)
 *   2. Pi's bundled JSON catalog (offline fallback)
 *   3. Heuristic fallback
 */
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
  const devMatch = findDevEntry(opts.devCatalog, opts.devProvider, opts.modelId)
  const piMatch = findPiCatalogModel(opts.provider, opts.modelId)

  if (devMatch) {
    return {
      name: devMatch.name || opts.fallbackName,
      model_id: opts.modelId,
      provider: opts.provider,
      capabilities: {
        input: devMatch.inputModalities,
        output: devMatch.outputModalities,
      },
      reasoning: devMatch.reasoning,
      thinkingLevels: devMatch.thinkingLevels,
      contextWindow: devMatch.contextWindow ?? opts.fallbackContext,
      maxTokens: devMatch.maxTokens,
    }
  }

  if (piMatch) {
    return fromPiModel(piMatch, opts.provider)
  }

  const reasoning =
    opts.fallbackReasoning ?? inferReasoningSupport(opts.provider, opts.modelId)
  return {
    name: opts.fallbackName,
    model_id: opts.modelId,
    provider: opts.provider,
    capabilities: {
      input: opts.fallbackInput || ["text"],
      output: opts.fallbackOutput || ["text"],
    },
    reasoning,
    thinkingLevels: reasoning
      ? (["off", "low", "medium", "high"] as ThinkingLevel[])
      : (["off"] as ThinkingLevel[]),
    contextWindow: opts.fallbackContext,
  }
}

async function fetchOllamaModels(): Promise<Model[]> {
  const baseUrl = getOllamaBaseUrl()
  try {
    const res = await fetch(`${baseUrl}/api/tags`, {
      signal: AbortSignal.timeout(4000),
    })
    if (!res.ok) return []
    const data = (await res.json()) as {
      models?: Array<{ name?: string; model?: string }>
    }
    const rawModels = data.models || []

    const detailed: Array<Model | null> = await Promise.all(
      rawModels.map(async (m): Promise<Model | null> => {
        const modelId = m.model || m.name || ""
        if (!modelId) return null

        let inputCaps = ["text"]
        let reasoning = inferReasoningSupport("ollama", modelId)
        let supportsTools = true
        let supportsVision = false
        let maxContextWindow = DEFAULT_OLLAMA_NUM_CTX

        try {
          const showRes = await fetch(`${baseUrl}/api/show`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ model: modelId }),
            signal: AbortSignal.timeout(3000),
          })
          if (showRes.ok) {
            const info = (await showRes.json()) as {
              capabilities?: string[]
              model_info?: Record<string, unknown>
            }
            if (Array.isArray(info.capabilities) && info.capabilities.length > 0) {
              const lowerCaps = info.capabilities.map((c) => c.toLowerCase())
              const mapped = lowerCaps
                .map((c) => CAPABILITY_INPUT_MAP[c])
                .filter(Boolean)
              if (mapped.length > 0) {
                inputCaps = Array.from(new Set(mapped))
              }
              if (lowerCaps.some((c) => c.includes("think"))) {
                reasoning = true
              }
              supportsTools = lowerCaps.includes("tools")
              supportsVision = lowerCaps.includes("vision")
            }
            const detectedCtx = extractOllamaContextLength(info.model_info)
            if (detectedCtx) {
              maxContextWindow = detectedCtx
            }
          }
        } catch {
          // ignore show errors
        }

        setCachedOllamaModelMetadata(baseUrl, {
          modelId,
          supportsThinking: reasoning,
          supportsTools,
          supportsVision,
          maxContextWindow,
          fetchedAt: Date.now(),
        })

        const effectiveCtx = resolveEffectiveOllamaNumCtx(maxContextWindow)

        return {
          name: modelId,
          model_id: modelId,
          provider: "ollama",
          capabilities: { input: inputCaps, output: ["text"] },
          reasoning,
          thinkingLevels: reasoning
            ? (["off", "low", "medium", "high"] as ThinkingLevel[])
            : (["off"] as ThinkingLevel[]),
          contextWindow: effectiveCtx,
          maxTokens: Math.min(8192, Math.max(4096, Math.floor(effectiveCtx / 2))),
        }
      })
    )

    return detailed.filter((m): m is Model => m !== null)
  } catch {
    return []
  }
}

async function fetchGeminiModels(apiKey: string, devCatalog: ModelsDevCatalog): Promise<Model[]> {
  if (!apiKey) return []

  const fallbackCatalog = Object.values(devCatalog.google || {}).length
    ? Object.values(devCatalog.google)
        .filter((m) => !m.id.includes("deep-research") && !m.id.includes("robotics"))
        .map((m) => fromModelsDevEntry(m, "gemini"))
    : Object.values(GOOGLE_MODELS as unknown as Record<string, PiModel<Api>>)
        .filter((m) => !m.id.includes("deep-research") && !m.id.includes("robotics"))
        .map((m) => fromPiModel(m, "gemini"))

  try {
    const res = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models?key=${encodeURIComponent(apiKey)}&pageSize=100`,
      { signal: AbortSignal.timeout(8000) }
    )
    if (!res.ok) return fallbackCatalog

    const json = (await res.json()) as {
      models?: Array<{
        name: string
        displayName?: string
        supportedGenerationMethods?: string[]
        inputTokenLimit?: number
      }>
    }

    const liveModels: Model[] = []
    for (const m of json.models || []) {
      if (!m.supportedGenerationMethods?.includes("generateContent")) continue
      const cleanId = m.name.replace(/^models\//, "")
      const code = cleanId.toLowerCase()
      const display = (m.displayName || "").toLowerCase()
      if (/-\d{3}$/.test(code)) continue
      if (GEMINI_BLOCKED_TERMS.some((kw) => code.includes(kw) || display.includes(kw))) continue
      if (!code.includes("gemini") && !code.includes("gemma")) continue

      liveModels.push(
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

    const seen = new Set<string>()
    const deduped: Model[] = []
    for (const m of liveModels) {
      const k = m.model_id.toLowerCase()
      if (!seen.has(k)) {
        seen.add(k)
        deduped.push(m)
      }
    }

    const versionScore = (id: string): number => {
      const match = id.match(/gemini-(\d+(?:\.\d+)?)/i)
      if (match) return 1000 + parseFloat(match[1]) * 10
      const gMatch = id.match(/gemma-?(\d+)/i)
      if (gMatch) return parseInt(gMatch[1], 10)
      return 0
    }

    return deduped.length > 0
      ? deduped.sort((a, b) => versionScore(b.model_id) - versionScore(a.model_id))
      : fallbackCatalog
  } catch {
    return fallbackCatalog
  }
}

async function fetchAnthropicModels(
  apiKey: string,
  devCatalog: ModelsDevCatalog
): Promise<Model[]> {
  if (!apiKey) return []

  const fallbackCatalog = Object.values(devCatalog.anthropic || {}).length
    ? Object.values(devCatalog.anthropic).map((m) => fromModelsDevEntry(m, "anthropic"))
    : Object.values(ANTHROPIC_MODELS as unknown as Record<string, PiModel<Api>>)
        .map((m) => fromPiModel(m, "anthropic"))
        .reverse()

  try {
    const res = await fetch("https://api.anthropic.com/v1/models?limit=100", {
      headers: {
        "x-api-key": apiKey,
        "anthropic-version": "2023-06-01",
      },
      signal: AbortSignal.timeout(6000),
    })
    if (!res.ok) return fallbackCatalog

    const json = (await res.json()) as {
      data?: Array<{ id: string; display_name?: string }>
    }

    const live = (json.data || []).map((m) =>
      enrichLiveModel({
        provider: "anthropic",
        devProvider: "anthropic",
        modelId: m.id,
        fallbackName: m.display_name || m.id,
        fallbackInput: ["text", "image"],
        devCatalog,
      })
    )
    return live.length > 0 ? live : fallbackCatalog
  } catch {
    return fallbackCatalog
  }
}

async function fetchOpenAIModels(apiKey: string, devCatalog: ModelsDevCatalog): Promise<Model[]> {
  if (!apiKey) return []

  const fallbackCatalog = Object.values(devCatalog.openai || {}).length
    ? Object.values(devCatalog.openai).map((m) => fromModelsDevEntry(m, "openai"))
    : Object.values(OPENAI_MODELS as unknown as Record<string, PiModel<Api>>)
        .map((m) => fromPiModel(m, "openai"))
        .reverse()

  try {
    const res = await fetch("https://api.openai.com/v1/models", {
      headers: { Authorization: `Bearer ${apiKey}` },
      signal: AbortSignal.timeout(6000),
    })
    if (!res.ok) return fallbackCatalog

    const json = (await res.json()) as { data?: Array<{ id: string; created?: number }> }
    const live = (json.data || [])
      .filter((m) => {
        const lower = m.id.toLowerCase()
        if (OPENAI_BLOCKED_TERMS.some((kw) => lower.includes(kw))) return false
        return /^(gpt-|o1|o3|o4|chatgpt-)/.test(lower)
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
      )
    return live.length > 0 ? live : fallbackCatalog
  } catch {
    return fallbackCatalog
  }
}

async function fetchOpenRouterModels(devCatalog: ModelsDevCatalog): Promise<Model[]> {
  const fallbackCatalog = Object.values(devCatalog.openrouter || {}).length
    ? Object.values(devCatalog.openrouter).map((m) => fromModelsDevEntry(m, "openrouter"))
    : Object.values(OPENROUTER_MODELS as unknown as Record<string, PiModel<Api>>).map((m) =>
        fromPiModel(m, "openrouter")
      )

  try {
    const res = await fetch("https://openrouter.ai/api/v1/models", {
      signal: AbortSignal.timeout(8000),
    })
    if (!res.ok) return fallbackCatalog

    const json = (await res.json()) as {
      data?: Array<{
        id: string
        name?: string
        context_length?: number
        supported_parameters?: string[]
        pricing?: { prompt?: string; completion?: string }
        architecture?: { input_modalities?: string[]; output_modalities?: string[] }
      }>
    }

    const merged = (json.data || []).map((entry) => {
      const promptPrice = parseFloat(entry.pricing?.prompt ?? "1")
      const completionPrice = parseFloat(entry.pricing?.completion ?? "1")
      const isFree =
        entry.id.endsWith(":free") ||
        entry.id === "openrouter/free" ||
        (Number.isFinite(promptPrice) &&
          Number.isFinite(completionPrice) &&
          promptPrice === 0 &&
          completionPrice === 0)

      const model = enrichLiveModel({
        provider: "openrouter",
        devProvider: "openrouter",
        modelId: entry.id,
        fallbackName: (entry.name || entry.id).split(":").pop()?.trim() || entry.id,
        fallbackInput: entry.architecture?.input_modalities || ["text"],
        fallbackOutput: entry.architecture?.output_modalities || ["text"],
        fallbackContext: entry.context_length,
        fallbackReasoning:
          Boolean(entry.supported_parameters?.includes("reasoning")) ||
          inferReasoningSupport("openrouter", entry.id),
        devCatalog,
      })
      return isFree ? { ...model, isFree: true } : model
    })
    return merged.length > 0 ? merged : fallbackCatalog
  } catch {
    return fallbackCatalog
  }
}

async function fetchGroqModels(apiKey: string, devCatalog: ModelsDevCatalog): Promise<Model[]> {
  if (!apiKey) return []

  const fallbackCatalog = Object.values(devCatalog.groq || {}).length
    ? Object.values(devCatalog.groq).map((m) => fromModelsDevEntry(m, "groq"))
    : Object.values(GROQ_MODELS as unknown as Record<string, PiModel<Api>>).map((m) =>
        fromPiModel(m, "groq")
      )

  try {
    const res = await fetch("https://api.groq.com/openai/v1/models", {
      headers: { Authorization: `Bearer ${apiKey}` },
      signal: AbortSignal.timeout(6000),
    })
    if (!res.ok) return fallbackCatalog

    const json = (await res.json()) as { data?: Array<{ id: string; context_window?: number }> }
    return (json.data || [])
      .filter((m) => !m.id.toLowerCase().includes("whisper") && !m.id.toLowerCase().includes("tts"))
      .map((m) => {
        const lower = m.id.toLowerCase()
        const isVision =
          lower.includes("vision") || lower.includes("scout") || lower.includes("llava")
        return enrichLiveModel({
          provider: "groq",
          devProvider: "groq",
          modelId: m.id,
          fallbackName: m.id
            .split("/")
            .pop()!
            .replace(/-/g, " ")
            .replace(/\b\w/g, (c) => c.toUpperCase()),
          fallbackInput: isVision ? ["text", "image"] : ["text"],
          fallbackContext: m.context_window,
          devCatalog,
        })
      })
  } catch {
    return fallbackCatalog
  }
}

async function fetchNvidiaModels(apiKey: string, devCatalog: ModelsDevCatalog): Promise<Model[]> {
  if (!apiKey) return []

  const piCatalog = Object.values(
    NVIDIA_MODELS as unknown as Record<string, PiModel<Api>>
  ).map((m) => fromPiModel(m, "nvidia"))

  const fallbackCatalog = Object.values(devCatalog.nvidia || {}).length
    ? [
        ...piCatalog,
        ...Object.values(devCatalog.nvidia).map((m) => fromModelsDevEntry(m, "nvidia")),
      ]
    : piCatalog

  try {
    const res = await fetch("https://integrate.api.nvidia.com/v1/models", {
      headers: { Authorization: `Bearer ${apiKey}` },
      signal: AbortSignal.timeout(8000),
    })
    if (!res.ok) return fallbackCatalog

    const json = (await res.json()) as { data?: Array<{ id: string }> }
    const live = (json.data || [])
      .filter((m) => {
        const lower = m.id.toLowerCase()
        return !NVIDIA_BLOCKED_TERMS.some((kw) => lower.includes(kw))
      })
      .map((m) => {
        const lower = m.id.toLowerCase()
        const isVision =
          lower.includes("-vl-") ||
          lower.includes("vision") ||
          lower.includes("omni") ||
          lower.includes("gemma-3")
        return enrichLiveModel({
          provider: "nvidia",
          devProvider: "nvidia",
          modelId: m.id,
          fallbackName: m.id
            .split("/")
            .pop()!
            .replace(/-/g, " ")
            .replace(/\b\w/g, (c) => c.toUpperCase()),
          fallbackInput: isVision ? ["text", "image"] : ["text"],
          devCatalog,
        })
      })

    return live.length > 0 ? [...live, ...piCatalog] : fallbackCatalog
  } catch {
    return fallbackCatalog
  }
}

function getHuggingFaceModels(apiKey: string, devCatalog: ModelsDevCatalog): Model[] {
  if (!apiKey) return []
  if (Object.values(devCatalog.huggingface || {}).length > 0) {
    return Object.values(devCatalog.huggingface).map((m) => fromModelsDevEntry(m, "huggingface"))
  }
  return Object.values(HUGGINGFACE_MODELS as unknown as Record<string, PiModel<Api>>).map((m) =>
    fromPiModel(m, "huggingface")
  )
}

export async function listAllAvailableModels(opts?: {
  forceRefresh?: boolean
}): Promise<Model[]> {
  const providers = getAllProvidersRaw()
  const keyMap = new Map(providers.map((p) => [p.provider, p.apiKey]))

  // Load/sync cached models.dev metadata (24h TTL unless forceRefresh)
  const devCatalog = await getModelsDevCatalog({ forceRefresh: opts?.forceRefresh })

  const [ollama, openrouter, groq, nvidia, gemini, anthropic, openai] = await Promise.all([
    fetchOllamaModels(),
    fetchOpenRouterModels(devCatalog),
    fetchGroqModels(keyMap.get("groq") || "", devCatalog),
    fetchNvidiaModels(keyMap.get("nvidia") || "", devCatalog),
    fetchGeminiModels(keyMap.get("gemini") || "", devCatalog),
    fetchAnthropicModels(keyMap.get("anthropic") || "", devCatalog),
    fetchOpenAIModels(keyMap.get("openai") || "", devCatalog),
  ])

  const huggingface = getHuggingFaceModels(keyMap.get("huggingface") || "", devCatalog)

  // Merge user-added custom models
  const manual: Model[] = []
  for (const p of providers) {
    if (p.provider === "tavily") continue
    const devProv = p.provider === "gemini" ? "google" : p.provider
    for (const modelId of p.models) {
      manual.push(
        enrichLiveModel({
          provider: p.provider,
          devProvider: devProv,
          modelId,
          fallbackName: modelId,
          devCatalog,
        })
      )
    }
  }

  const all = [
    ...ollama,
    ...gemini,
    ...anthropic,
    ...openai,
    ...groq,
    ...nvidia,
    ...openrouter,
    ...huggingface,
    ...manual,
  ]

  const seen = new Set<string>()
  const deduped: Model[] = []
  for (const m of all) {
    const k = `${m.provider}:${m.model_id}`
    if (!seen.has(k)) {
      seen.add(k)
      deduped.push(m)
    }
  }
  return deduped
}
