import {
  clampThinkingLevel,
  getSupportedThinkingLevels,
  normalizeContext,
  type Api,
  type Context,
  type Model,
  type ModelThinkingLevel,
  type SimpleStreamOptions,
  type TranscriptContext,
} from "@earendil-works/pi-ai"
import type { ThinkingLevel } from "@/types/models"
import { GOOGLE_MODELS } from "@earendil-works/pi-ai/providers/google.models"
import { ANTHROPIC_MODELS } from "@earendil-works/pi-ai/providers/anthropic.models"
import { OPENAI_MODELS } from "@earendil-works/pi-ai/providers/openai.models"
import { GROQ_MODELS } from "@earendil-works/pi-ai/providers/groq.models"
import { NVIDIA_MODELS } from "@earendil-works/pi-ai/providers/nvidia.models"
import { OPENROUTER_MODELS } from "@earendil-works/pi-ai/providers/openrouter.models"
import { HUGGINGFACE_MODELS } from "@earendil-works/pi-ai/providers/huggingface.models"
import * as openaiCompletionsApi from "@earendil-works/pi-ai/api/openai-completions"
import * as openaiResponsesApi from "@earendil-works/pi-ai/api/openai-responses"
import * as googleGenAiApi from "@earendil-works/pi-ai/api/google-generative-ai"
import * as anthropicMessagesApi from "@earendil-works/pi-ai/api/anthropic-messages"
import type { StreamFn } from "@/server/agent/engine"
import { getProviderApiKey, getSettingValue } from "@/server/db"
import {
  getPrefixStabilityTracker,
  hardenProviderPayload,
} from "@/server/llm/cache-hardening"
import { lookupModelsDevEntrySync, toPiThinkingLevelMap } from "@/server/llm/models-dev"
import {
  fetchOllamaModelMetadata,
  getCachedOllamaModelMetadata,
  getConfiguredOllamaNumCtx,
  resolveEffectiveOllamaNumCtx,
  streamOllamaNative,
} from "@/server/llm/ollama-stream"

export const DEFAULT_OLLAMA_BASE_URL = "http://127.0.0.1:11434"

export { getConfiguredOllamaNumCtx }

export function getOllamaBaseUrl(): string {
  const configured = getSettingValue("ollama_base_url", DEFAULT_OLLAMA_BASE_URL).trim()
  return (configured || DEFAULT_OLLAMA_BASE_URL).replace(/\/+$/, "")
}

export const PI_PROVIDER_CATALOGS: Record<string, Record<string, Model<Api>>> = {
  gemini: GOOGLE_MODELS as unknown as Record<string, Model<Api>>,
  google: GOOGLE_MODELS as unknown as Record<string, Model<Api>>,
  anthropic: ANTHROPIC_MODELS as unknown as Record<string, Model<Api>>,
  openai: OPENAI_MODELS as unknown as Record<string, Model<Api>>,
  groq: GROQ_MODELS as unknown as Record<string, Model<Api>>,
  nvidia: NVIDIA_MODELS as unknown as Record<string, Model<Api>>,
  openrouter: OPENROUTER_MODELS as unknown as Record<string, Model<Api>>,
  huggingface: HUGGINGFACE_MODELS as unknown as Record<string, Model<Api>>,
}

/** Look up a model directly in Pi's built-in provider catalogs (exact match or normalized Gemini ID). */
export function findPiCatalogModel(providerRaw: string, modelIdRaw: string): Model<Api> | null {
  const provider = providerRaw.trim().toLowerCase()
  const catalog = PI_PROVIDER_CATALOGS[provider]
  if (!catalog) return null

  const cleanId =
    provider === "gemini" || provider === "google"
      ? modelIdRaw.trim().replace(/^models\//, "")
      : modelIdRaw.trim()

  if (catalog[cleanId]) return catalog[cleanId]

  // Case-insensitive fallback lookup
  const lower = cleanId.toLowerCase()
  for (const m of Object.values(catalog)) {
    if (m.id.toLowerCase() === lower) return m
  }
  return null
}

/**
 * Fallback heuristic for dynamically discovered models (Ollama or brand-new API models not yet in Pi's static JSON).
 */
export function inferReasoningSupport(provider: string, modelId: string): boolean {
  const lower = modelId.toLowerCase()
  if (
    lower.includes("r1") ||
    lower.includes("qwq") ||
    lower.includes("qwen3") ||
    lower.includes("thinking") ||
    lower.includes("reason") ||
    lower.includes("o1") ||
    lower.includes("o3") ||
    lower.includes("o4") ||
    lower.includes("gpt-5") ||
    lower.includes("gpt-oss") ||
    lower.includes("gemini-2.5") ||
    lower.includes("gemini-3") ||
    lower.includes("gemini-4") ||
    lower.includes("gemini-flash-latest") ||
    lower.includes("gemini-pro-latest") ||
    lower.includes("gemma-4") ||
    lower.includes("gemma4") ||
    lower.includes("claude-3-7") ||
    lower.includes("claude-3.7") ||
    lower.includes("claude-sonnet-4") ||
    lower.includes("claude-opus-4")
  ) {
    return true
  }
  void provider
  return false
}

/**
 * Resolve a Pi `Model<Api>` using Pi's curated catalog first (preserving exact `reasoning`,
 * `thinkingLevelMap`, `compat`, `contextWindow`, `maxTokens`, and `api`), with dynamic fallback
 * for local Ollama models and brand-new cloud model IDs.
 */
export function buildPiModel(
  providerRaw: string,
  modelIdRaw: string
): {
  model: Model<Api>
  apiKey: string
  supportedThinkingLevels: ThinkingLevel[]
} {
  const provider = providerRaw.trim().toLowerCase()
  const modelId = modelIdRaw.trim()
  const zeroCost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }

  // 1. Ollama (native /api/chat with explicit num_ctx, keep_alive, thinking, and tool calls)
  if (provider === "ollama") {
    const baseUrl = getOllamaBaseUrl()
    const cachedMeta = getCachedOllamaModelMetadata(baseUrl, modelId)
    const reasoning = cachedMeta
      ? cachedMeta.supportsThinking
      : inferReasoningSupport("ollama", modelId)
    const contextWindow = resolveEffectiveOllamaNumCtx(cachedMeta?.maxContextWindow)
    const model: Model<Api> = {
      id: modelId,
      name: modelId,
      api: "ollama-chat",
      provider: "ollama",
      baseUrl,
      input: cachedMeta?.supportsVision ? ["text", "image"] : ["text"],
      cost: zeroCost,
      reasoning,
      contextWindow,
      maxTokens: Math.min(8192, Math.max(4096, Math.floor(contextWindow / 2))),
    }
    return {
      model,
      apiKey: "ollama",
      supportedThinkingLevels: reasoning ? ["off", "low", "medium", "high"] : ["off"],
    }
  }

  // 2. Check Pi's authentic built-in model catalog first (preserves exact api & compat),
  //    and overlay fresher models.dev thinking levels if available
  const catalogModel = findPiCatalogModel(provider, modelId)
  const devEntry = lookupModelsDevEntrySync(provider, modelId)
  const keyProvider = provider === "google" ? "gemini" : provider
  const apiKey = getProviderApiKey(keyProvider)

  if (catalogModel) {
    const resolvedModel: Model<Api> = {
      ...catalogModel,
      ...(devEntry?.contextWindow ? { contextWindow: devEntry.contextWindow } : {}),
      ...(devEntry?.maxTokens ? { maxTokens: devEntry.maxTokens } : {}),
      ...(provider === "openrouter"
        ? {
            headers: {
              "HTTP-Referer": "http://localhost:3000",
              "X-Title": "In-Flo",
              ...(catalogModel.headers || {}),
            },
          }
        : {}),
    }

    return {
      model: resolvedModel,
      apiKey,
      supportedThinkingLevels: getSupportedThinkingLevels(resolvedModel) as ThinkingLevel[],
    }
  }

  // 3. Fallback dynamic model construction enriched with cached models.dev metadata
  const reasoning = devEntry ? devEntry.reasoning : inferReasoningSupport(provider, modelId)
  const devThinkingMap =
    devEntry && devEntry.reasoning && devEntry.thinkingLevels.length > 0
      ? toPiThinkingLevelMap(devEntry.thinkingLevels)
      : undefined
  const inputMods = (
    devEntry?.inputModalities.filter((m) => m === "text" || m === "image") || ["text"]
  ) as Array<"text" | "image">

  if (provider === "gemini" || provider === "google") {
    const cleanId = modelId.replace(/^models\//, "")
    const isGemini3Plus = /gemini-[3-9]|gemma-?4/.test(cleanId.toLowerCase())
    const model: Model<"google-generative-ai"> = {
      id: cleanId,
      name: devEntry?.name || cleanId,
      api: "google-generative-ai",
      provider: "google",
      baseUrl: "https://generativelanguage.googleapis.com/v1beta",
      input: inputMods.length > 0 ? inputMods : ["text", "image"],
      cost: zeroCost,
      reasoning,
      contextWindow: devEntry?.contextWindow || 1_048_576,
      maxTokens: devEntry?.maxTokens || 65_536,
      ...(devThinkingMap
        ? { thinkingLevelMap: devThinkingMap }
        : isGemini3Plus && reasoning
          ? {
              thinkingLevelMap: {
                off: null,
                minimal: "minimal",
                low: "low",
                medium: "medium",
                high: "high",
                xhigh: null,
                max: null,
              },
            }
          : {}),
    }
    return {
      model,
      apiKey,
      supportedThinkingLevels: getSupportedThinkingLevels(model) as ThinkingLevel[],
    }
  }

  if (provider === "anthropic") {
    const model: Model<"anthropic-messages"> = {
      id: modelId,
      name: devEntry?.name || modelId,
      api: "anthropic-messages",
      provider: "anthropic",
      baseUrl: "https://api.anthropic.com",
      input: inputMods.length > 0 ? inputMods : ["text", "image"],
      cost: zeroCost,
      reasoning,
      contextWindow: devEntry?.contextWindow || 200_000,
      maxTokens: devEntry?.maxTokens || 16_384,
      ...(devThinkingMap ? { thinkingLevelMap: devThinkingMap } : {}),
    }
    return {
      model,
      apiKey,
      supportedThinkingLevels: getSupportedThinkingLevels(model) as ThinkingLevel[],
    }
  }

  if (provider === "nvidia") {
    const model: Model<"openai-completions"> = {
      id: modelId,
      name: devEntry?.name || modelId,
      api: "openai-completions",
      provider: "nvidia",
      baseUrl: "https://integrate.api.nvidia.com/v1",
      input: inputMods.length > 0 ? inputMods : ["text"],
      cost: zeroCost,
      reasoning,
      contextWindow: devEntry?.contextWindow || 131_072,
      maxTokens: devEntry?.maxTokens || 16_384,
      ...(devThinkingMap ? { thinkingLevelMap: devThinkingMap } : {}),
      headers: {
        "NVCF-POLL-SECONDS": "3600",
      },
      compat: {
        supportsStore: false,
        supportsDeveloperRole: false,
        supportsReasoningEffort: false,
        maxTokensField: "max_tokens",
        supportsLongCacheRetention: false,
        supportsStrictMode: false,
      },
    }
    return {
      model,
      apiKey,
      supportedThinkingLevels: getSupportedThinkingLevels(model) as ThinkingLevel[],
    }
  }

  if (provider === "groq") {
    const model: Model<"openai-completions"> = {
      id: modelId,
      name: devEntry?.name || modelId,
      api: "openai-completions",
      provider: "groq",
      baseUrl: "https://api.groq.com/openai/v1",
      input: inputMods.length > 0 ? inputMods : ["text"],
      cost: zeroCost,
      reasoning,
      contextWindow: devEntry?.contextWindow || 128_000,
      maxTokens: devEntry?.maxTokens || 8192,
      ...(devThinkingMap ? { thinkingLevelMap: devThinkingMap } : {}),
      compat: {
        supportsStore: false,
        supportsDeveloperRole: false,
        maxTokensField: "max_tokens",
      },
    }
    return {
      model,
      apiKey,
      supportedThinkingLevels: getSupportedThinkingLevels(model) as ThinkingLevel[],
    }
  }

  if (provider === "openai") {
    const useResponses = /^(gpt-5|gpt-6|o[134])/.test(modelId.toLowerCase())
    const model: Model<Api> = {
      id: modelId,
      name: devEntry?.name || modelId,
      api: useResponses ? "openai-responses" : "openai-completions",
      provider: "openai",
      baseUrl: "https://api.openai.com/v1",
      input: inputMods.length > 0 ? inputMods : ["text", "image"],
      cost: zeroCost,
      reasoning,
      contextWindow: devEntry?.contextWindow || 128_000,
      maxTokens: devEntry?.maxTokens || 16_384,
      ...(devThinkingMap ? { thinkingLevelMap: devThinkingMap } : {}),
    }
    return {
      model,
      apiKey,
      supportedThinkingLevels: getSupportedThinkingLevels(model) as ThinkingLevel[],
    }
  }

  if (provider === "huggingface") {
    const model: Model<"openai-completions"> = {
      id: modelId,
      name: devEntry?.name || modelId,
      api: "openai-completions",
      provider: "huggingface",
      baseUrl: "https://router.huggingface.co/v1",
      input: inputMods.length > 0 ? inputMods : ["text"],
      cost: zeroCost,
      reasoning,
      contextWindow: devEntry?.contextWindow || 64_000,
      maxTokens: devEntry?.maxTokens || 8192,
      ...(devThinkingMap ? { thinkingLevelMap: devThinkingMap } : {}),
      compat: {
        supportsStore: false,
        supportsDeveloperRole: false,
        maxTokensField: "max_tokens",
      },
    }
    return {
      model,
      apiKey,
      supportedThinkingLevels: getSupportedThinkingLevels(model) as ThinkingLevel[],
    }
  }

  // OpenRouter fallback
  const model: Model<"openai-completions"> = {
    id: modelId,
    name: devEntry?.name || modelId,
    api: "openai-completions",
    provider: "openrouter",
    baseUrl: "https://openrouter.ai/api/v1",
    input: inputMods.length > 0 ? inputMods : ["text", "image"],
    cost: zeroCost,
    reasoning,
    contextWindow: devEntry?.contextWindow || 128_000,
    maxTokens: devEntry?.maxTokens || 16_384,
    ...(devThinkingMap ? { thinkingLevelMap: devThinkingMap } : {}),
    headers: {
      "HTTP-Referer": "http://localhost:3000",
      "X-Title": "In-Flo",
    },
    compat: {
      supportsStore: false,
      supportsDeveloperRole: false,
      thinkingFormat: "openrouter",
    },
  }
  return {
    model,
    apiKey,
    supportedThinkingLevels: getSupportedThinkingLevels(model) as ThinkingLevel[],
  }
}

/**
 * Async variant of `buildPiModel` that ensures local Ollama `/api/show` metadata
 * (exact capabilities and context length) is populated before starting a run.
 */
export async function buildPiModelAsync(
  providerRaw: string,
  modelIdRaw: string
): Promise<{
  model: Model<Api>
  apiKey: string
  supportedThinkingLevels: ThinkingLevel[]
}> {
  const provider = providerRaw.trim().toLowerCase()
  const modelId = modelIdRaw.trim()
  if (provider === "ollama") {
    await fetchOllamaModelMetadata(
      getOllamaBaseUrl(),
      modelId,
      inferReasoningSupport("ollama", modelId)
    )
  }
  return buildPiModel(providerRaw, modelIdRaw)
}

/** Clamp a user-selected thinking level to a level actually supported by the model via Pi. */
export function resolveThinkingLevelForModel(
  model: Model<Api>,
  requested: ThinkingLevel
): ThinkingLevel {
  if (!model.reasoning) return "off"
  const clamped = clampThinkingLevel(model, requested as ModelThinkingLevel)
  return clamped as ThinkingLevel
}

const GEMINI_FREE_RPM = 5
const NVIDIA_FREE_RPM = 40
const RATE_LIMIT_WINDOW_MS = 62_000 // 60s rolling window + 2s safety buffer
const RATE_LIMIT_COOLDOWN_MS = 1_000 // Mandatory 1s delay after the previous request ends

interface RateLimitBucket {
  timestamps: number[]
  lock: Promise<void>
  activePromise: Promise<void> | null
  lastEndedAt: number
}

const globalForRateLimit = globalThis as unknown as {
  __infloRateLimitBuckets?: Record<string, RateLimitBucket>
}

function getRateLimitBucket(key: string): RateLimitBucket {
  const buckets = (globalForRateLimit.__infloRateLimitBuckets ??= {})
  if (!buckets[key]) {
    buckets[key] = {
      timestamps: [],
      lock: Promise.resolve(),
      activePromise: null,
      lastEndedAt: 0,
    }
  }
  return buckets[key]
}

function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve()
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error("Request aborted"))
      return
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      reject(new Error("Request aborted"))
    }
    signal?.addEventListener("abort", onAbort, { once: true })
  })
}

function awaitPromiseWithAbort(promise: Promise<void>, signal?: AbortSignal): Promise<void> {
  if (!signal) return promise
  if (signal.aborted) return Promise.reject(new Error("Request aborted"))
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(new Error("Request aborted"))
    signal.addEventListener("abort", onAbort, { once: true })
    promise.then(
      () => {
        signal.removeEventListener("abort", onAbort)
        resolve()
      },
      () => {
        signal.removeEventListener("abort", onAbort)
        resolve()
      }
    )
  })
}

/**
 * Rolling RPM limiter + mandatory 1s post-completion cooldown for rate-limited provider tiers
 * (e.g. Gemini 5 RPM, NVIDIA NIM 40 RPM).
 * Returns a `markEnded` callback that MUST be called when the request finishes (or fails).
 */
async function acquireRollingRpmSlot(opts: {
  bucketKey: string
  settingKey: string
  rpm: number
  signal?: AbortSignal
}): Promise<(() => void) | null> {
  if (getSettingValue(opts.settingKey, "false") !== "true") return null

  const bucket = getRateLimitBucket(opts.bucketKey)
  const prev = bucket.lock
  let releaseLock!: () => void
  const nextLock = new Promise<void>((r) => {
    releaseLock = r
  })
  bucket.lock = prev.then(() => nextLock)

  await prev
  try {
    if (opts.signal?.aborted) {
      throw new Error("Request aborted")
    }

    // 1. Wait for any in-flight request in this bucket to finish first so the 1s delay
    //    is strictly measured from the previous request's end.
    while (bucket.activePromise) {
      await awaitPromiseWithAbort(bucket.activePromise, opts.signal)
    }

    // 2. Enforce both the mandatory 1s cooldown after the previous request ended
    //    and the rolling RPM window.
    const { timestamps } = bucket
    while (true) {
      if (opts.signal?.aborted) {
        throw new Error("Request aborted")
      }
      const now = Date.now()

      if (bucket.lastEndedAt > 0) {
        const cooldownRemaining = RATE_LIMIT_COOLDOWN_MS - (now - bucket.lastEndedAt)
        if (cooldownRemaining > 0) {
          await sleepWithAbort(cooldownRemaining, opts.signal)
          continue
        }
      }

      // Drop entries outside the rolling window
      while (timestamps.length > 0 && now - timestamps[0] >= RATE_LIMIT_WINDOW_MS) {
        timestamps.shift()
      }
      if (timestamps.length < opts.rpm) {
        timestamps.push(Date.now())
        break
      }
      const waitMs = RATE_LIMIT_WINDOW_MS - (now - timestamps[0])
      await sleepWithAbort(waitMs, opts.signal)
    }

    // 3. Register this request as active so the next request waits until 1s after it ends.
    let resolveActive!: () => void
    const activePromise = new Promise<void>((r) => {
      resolveActive = r
    })
    bucket.activePromise = activePromise

    let ended = false
    const markEnded = () => {
      if (ended) return
      ended = true
      bucket.lastEndedAt = Date.now()
      if (bucket.activePromise === activePromise) {
        bucket.activePromise = null
      }
      resolveActive()
    }

    return markEnded
  } finally {
    releaseLock()
  }
}

/**
 * Minimal Pi stream dispatcher routing directly to the core pi-ai API adapters + native Ollama.
 */
export const piStreamFn: StreamFn = async (
  model: Model<Api>,
  context: TranscriptContext,
  options?: SimpleStreamOptions
) => {
  let markRateLimitEnded: (() => void) | null = null

  if (model.api === "google-generative-ai") {
    markRateLimitEnded = await acquireRollingRpmSlot({
      bucketKey: "gemini",
      settingKey: "gemini_free_tier",
      rpm: GEMINI_FREE_RPM,
      signal: options?.signal,
    })
  } else if (model.provider === "nvidia") {
    markRateLimitEnded = await acquireRollingRpmSlot({
      bucketKey: "nvidia",
      settingKey: "nvidia_rate_limit",
      rpm: NVIDIA_FREE_RPM,
      signal: options?.signal,
    })
  }

  // Resolve prompt cache retention preference, respecting provider compat flags
  const rawSettingRetention = getSettingValue("cache_retention", "short")
  const requestedRetention =
    options?.cacheRetention ??
    (rawSettingRetention === "long" || rawSettingRetention === "none"
      ? rawSettingRetention
      : "short")
  const compatObj = (model as { compat?: { supportsLongCacheRetention?: boolean } }).compat
  const effectiveCacheRetention =
    requestedRetention === "long" && compatObj?.supportsLongCacheRetention === false
      ? "short"
      : requestedRetention

  const callerOnPayload = options?.onPayload
  const effectiveOptions: SimpleStreamOptions = {
    ...options,
    cacheRetention: effectiveCacheRetention,
    onPayload: async (params, payloadModel) => {
      const hardened = hardenProviderPayload(params, payloadModel, {
        sessionId: options?.sessionId,
        cacheRetention: effectiveCacheRetention,
      })
      getPrefixStabilityTracker().check(options?.sessionId, payloadModel, hardened)
      if (callerOnPayload) {
        const next = await callerOnPayload(hardened, payloadModel)
        return next === undefined ? hardened : next
      }
      return hardened
    },
  }

  try {
    let stream: Awaited<ReturnType<StreamFn>>
    if (model.api === "ollama-chat" || model.provider === "ollama") {
      stream = streamOllamaNative(model, context, effectiveOptions)
    } else {
      switch (model.api) {
        case "google-generative-ai":
          stream = googleGenAiApi.streamSimple(
            model as Model<"google-generative-ai">,
            context,
            effectiveOptions
          )
          break
        case "anthropic-messages":
          stream = anthropicMessagesApi.streamSimple(
            model as Model<"anthropic-messages">,
            context,
            effectiveOptions
          )
          break
        case "openai-responses":
          stream = openaiResponsesApi.streamSimple(
            model as Model<"openai-responses">,
            context,
            effectiveOptions
          )
          break
        case "openai-completions":
        default:
          stream = openaiCompletionsApi.streamSimple(
            model as Model<"openai-completions">,
            context,
            effectiveOptions
          )
          break
      }
    }

    if (markRateLimitEnded) {
      const done = markRateLimitEnded
      void stream.result().then(done, done)
    }

    return stream
  } catch (err) {
    markRateLimitEnded?.()
    throw err
  }
}

/**
 * Simple one-shot completion helper built on Pi's streamFn (used for Deep Research phases).
 */
export async function piCompleteText(opts: {
  model: Model<Api>
  apiKey: string
  systemPrompt: string
  userPrompt: string
  thinkingLevel?: ThinkingLevel
  signal?: AbortSignal
  onTextDelta?: (delta: string) => void
  onThinkingDelta?: (delta: string) => void
}): Promise<string> {
  const ctx: Context = {
    systemPrompt: opts.systemPrompt,
    messages: [
      {
        role: "user",
        content: opts.userPrompt,
        timestamp: Date.now(),
      },
    ],
  }
  const normalized = normalizeContext(ctx)
  const resolvedLevel = resolveThinkingLevelForModel(opts.model, opts.thinkingLevel ?? "medium")
  const stream = await piStreamFn(opts.model, normalized, {
    apiKey: opts.apiKey,
    signal: opts.signal,
    reasoning: resolvedLevel === "off" ? undefined : resolvedLevel,
  })

  let text = ""
  for await (const ev of stream) {
    if (ev.type === "text_delta") {
      text += ev.delta
      opts.onTextDelta?.(ev.delta)
    } else if (ev.type === "thinking_delta") {
      opts.onThinkingDelta?.(ev.delta)
    } else if (ev.type === "error") {
      throw new Error(ev.error.errorMessage || "Model completion failed")
    }
  }
  return text.trim()
}
