import {
  cleanupSessionResources,
  normalizeContext as toProviderContext,
  type Model as ProviderModel,
} from "@earendil-works/pi-ai"
import { clampThinkingLevel, getSupportedThinkingLevels } from "@/server/llm/thinking-levels"
import { normalizeContext } from "@/server/llm/transcript-utils"
import {
  type Usage,
  type StopReason,
  type CacheRetention,
  type Api,
  type Model,
  type ModelThinkingLevel,
  type SimpleStreamOptions,
  type TranscriptContext,
} from "@/server/llm/types"
import type { ThinkingLevel } from "@/shared/contracts/models"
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
import { KeyedMutex } from "@/server/infrastructure/async-lock"
import {
  resetSessionPrefixTracker,
  getPrefixStabilityTracker,
  hardenProviderPayload,
} from "@/server/llm/caching/cache-hardening"
import { lookupModelsDevEntrySync, toPiThinkingLevelMap } from "@/server/llm/catalog/models-dev"
import {
  fetchOllamaModelMetadata,
  getCachedOllamaModelMetadata,
  getConfiguredOllamaNumCtx,
  resolveEffectiveOllamaNumCtx,
  streamOllamaNative,
} from "@/server/llm/adapters/ollama-stream"

export const DEFAULT_OLLAMA_BASE_URL = "http://127.0.0.1:11434"
export { getConfiguredOllamaNumCtx }

export const getOllamaBaseUrl = (): string =>
  (getSettingValue("ollama_base_url", DEFAULT_OLLAMA_BASE_URL).trim() || DEFAULT_OLLAMA_BASE_URL).replace(
    /\/+$/,
    ""
  )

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

const piCatalogLowerIndex = new Map<string, Map<string, Model<Api>>>()

export function findPiCatalogModel(providerRaw: string, modelIdRaw: string): Model<Api> | null {
  const provider = providerRaw.trim().toLowerCase()
  const catalog = PI_PROVIDER_CATALOGS[provider]
  if (!catalog) return null
  const cleanId =
    provider === "gemini" || provider === "google"
      ? modelIdRaw.trim().replace(/^models\//, "")
      : modelIdRaw.trim()
  let index = piCatalogLowerIndex.get(provider)
  if (!index) {
    index = new Map(Object.values(catalog).map((m) => [m.id.toLowerCase(), m]))
    piCatalogLowerIndex.set(provider, index)
  }
  return catalog[cleanId] ?? index.get(cleanId.toLowerCase()) ?? null
}

const REASONING_PATTERNS = [
  "r1",
  "qwq",
  "qwen3",
  "thinking",
  "reason",
  "o1",
  "o3",
  "o4",
  "gpt-5",
  "gpt-oss",
  "gemini-2.5",
  "gemini-3",
  "gemini-4",
  "gemini-flash-latest",
  "gemini-pro-latest",
  "gemma-4",
  "gemma4",
  "claude-3-7",
  "claude-3.7",
  "claude-sonnet-4",
  "claude-opus-4",
]

export function inferReasoningSupport(_provider: string, modelId: string): boolean {
  const lower = modelId.toLowerCase()
  return REASONING_PATTERNS.some((p) => lower.includes(p))
}

interface FallbackProviderDefaults {
  api: Api | ((modelId: string) => Api)
  provider: string
  baseUrl: string
  defaultInput: Array<"text" | "image">
  contextWindow: number
  maxTokens: number
  headers?: Record<string, string>
  compat?: Record<string, unknown>
}

const GEMINI_3_THINKING_MAP = {
  off: null,
  minimal: "minimal",
  low: "low",
  medium: "medium",
  high: "high",
  xhigh: null,
  max: null,
} as const
const OPENROUTER_HEADERS = { "HTTP-Referer": "http://localhost:3000", "X-Title": "In-Flo" }
const BASE_OPENAI_COMPAT = {
  supportsStore: false,
  supportsDeveloperRole: false,
  maxTokensField: "max_tokens",
}

const OPENROUTER_DEFAULTS: FallbackProviderDefaults = {
  api: "openai-completions",
  provider: "openrouter",
  baseUrl: "https://openrouter.ai/api/v1",
  defaultInput: ["text"],
  contextWindow: 128_000,
  maxTokens: 16_384,
  headers: OPENROUTER_HEADERS,
  compat: { supportsStore: false, supportsDeveloperRole: false, thinkingFormat: "openrouter" },
}
const GOOGLE_DEFAULTS: FallbackProviderDefaults = {
  api: "google-generative-ai",
  provider: "google",
  baseUrl: "https://generativelanguage.googleapis.com/v1beta",
  defaultInput: ["text"],
  contextWindow: 1_048_576,
  maxTokens: 65_536,
}

const PROVIDER_DEFAULTS: Record<string, FallbackProviderDefaults> = {
  gemini: GOOGLE_DEFAULTS,
  google: GOOGLE_DEFAULTS,
  anthropic: {
    api: "anthropic-messages",
    provider: "anthropic",
    baseUrl: "https://api.anthropic.com",
    defaultInput: ["text"],
    contextWindow: 200_000,
    maxTokens: 16_384,
  },
  nvidia: {
    api: "openai-completions",
    provider: "nvidia",
    baseUrl: "https://integrate.api.nvidia.com/v1",
    defaultInput: ["text"],
    contextWindow: 131_072,
    maxTokens: 16_384,
    headers: { "NVCF-POLL-SECONDS": "3600" },
    compat: {
      ...BASE_OPENAI_COMPAT,
      supportsReasoningEffort: false,
      supportsLongCacheRetention: false,
      supportsStrictMode: false,
    },
  },
  groq: {
    api: "openai-completions",
    provider: "groq",
    baseUrl: "https://api.groq.com/openai/v1",
    defaultInput: ["text"],
    contextWindow: 128_000,
    maxTokens: 8192,
    compat: BASE_OPENAI_COMPAT,
  },
  openai: {
    api: (id) => (/^(gpt-5|gpt-6|o[134])/.test(id.toLowerCase()) ? "openai-responses" : "openai-completions"),
    provider: "openai",
    baseUrl: "https://api.openai.com/v1",
    defaultInput: ["text"],
    contextWindow: 128_000,
    maxTokens: 16_384,
  },
  huggingface: {
    api: "openai-completions",
    provider: "huggingface",
    baseUrl: "https://router.huggingface.co/v1",
    defaultInput: ["text"],
    contextWindow: 64_000,
    maxTokens: 8192,
    compat: BASE_OPENAI_COMPAT,
  },
  openrouter: OPENROUTER_DEFAULTS,
}

const ZERO_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }

const globalForLiveInputMods = globalThis as unknown as {
  __infloLiveModelInputModalities?: Map<string, Array<"text" | "image">>
}

function normalizeLiveModelKey(providerRaw: string, modelIdRaw: string): string {
  const provider = providerRaw.trim().toLowerCase()
  const normProvider = provider === "google" ? "gemini" : provider
  const cleanId = normProvider === "gemini" ? modelIdRaw.trim().replace(/^models\//, "") : modelIdRaw.trim()
  return `${normProvider}:${cleanId.toLowerCase()}`
}

/** Syncs resolved live catalog input modalities (e.g. OpenRouter `architecture.input_modalities`) into `buildPiModel`. */
export function syncLiveModelInputModalities(
  models: ReadonlyArray<{ provider: string; model_id: string; capabilities?: { input?: string[] } }>
): void {
  const map = new Map<string, Array<"text" | "image">>()
  for (const m of models) {
    const mods = (m.capabilities?.input || []).filter(
      (mod): mod is "text" | "image" => mod === "text" || mod === "image"
    )
    if (mods.length > 0) map.set(normalizeLiveModelKey(m.provider, m.model_id), mods)
  }
  globalForLiveInputMods.__infloLiveModelInputModalities = map
}

export function hasSyncedLiveModelInputModalities(): boolean {
  return globalForLiveInputMods.__infloLiveModelInputModalities !== undefined
}

function lookupLiveModelInputModalities(
  providerRaw: string,
  modelIdRaw: string
): Array<"text" | "image"> | undefined {
  return globalForLiveInputMods.__infloLiveModelInputModalities?.get(
    normalizeLiveModelKey(providerRaw, modelIdRaw)
  )
}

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

  if (provider === "ollama") {
    const baseUrl = getOllamaBaseUrl()
    const cachedMeta = getCachedOllamaModelMetadata(baseUrl, modelId)
    const reasoning = cachedMeta ? cachedMeta.supportsThinking : inferReasoningSupport("ollama", modelId)
    const contextWindow = resolveEffectiveOllamaNumCtx(cachedMeta?.maxContextWindow)
    const model: Model<Api> = {
      id: modelId,
      name: modelId,
      api: "ollama-chat",
      provider: "ollama",
      baseUrl,
      input: cachedMeta?.supportsVision ? ["text", "image"] : ["text"],
      cost: ZERO_COST,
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

  const catalogModel = findPiCatalogModel(provider, modelId)
  const devEntry = lookupModelsDevEntrySync(provider, modelId)
  const apiKey = getProviderApiKey(provider === "google" ? "gemini" : provider)

  if (catalogModel) {
    const resolvedModel: Model<Api> = {
      ...catalogModel,
      ...(devEntry?.contextWindow ? { contextWindow: devEntry.contextWindow } : {}),
      ...(devEntry?.maxTokens ? { maxTokens: devEntry.maxTokens } : {}),
      ...(provider === "openrouter"
        ? { headers: { ...OPENROUTER_HEADERS, ...(catalogModel.headers || {}) } }
        : {}),
    }
    return {
      model: resolvedModel,
      apiKey,
      supportedThinkingLevels: getSupportedThinkingLevels(resolvedModel) as ThinkingLevel[],
    }
  }

  const defaults = PROVIDER_DEFAULTS[provider] ?? OPENROUTER_DEFAULTS
  const cleanId = defaults.provider === "google" ? modelId.replace(/^models\//, "") : modelId
  const reasoning = devEntry ? devEntry.reasoning : inferReasoningSupport(provider, modelId)
  const thinkingLevelMap =
    devEntry?.reasoning && devEntry.thinkingLevels.length > 0
      ? toPiThinkingLevelMap(devEntry.thinkingLevels)
      : defaults.provider === "google" && reasoning && /gemini-[3-9]|gemma-?4/.test(cleanId.toLowerCase())
        ? { ...GEMINI_3_THINKING_MAP }
        : undefined
  const devInputMods = (devEntry?.inputModalities.filter((m) => m === "text" || m === "image") ||
    []) as Array<"text" | "image">
  const liveInputMods = lookupLiveModelInputModalities(provider, modelId)
  const resolvedInputMods =
    devInputMods.length > 0
      ? devInputMods
      : liveInputMods && liveInputMods.length > 0
        ? liveInputMods
        : defaults.defaultInput

  const model = {
    id: cleanId,
    name: devEntry?.name || cleanId,
    api: typeof defaults.api === "function" ? defaults.api(cleanId) : defaults.api,
    provider: defaults.provider,
    baseUrl: defaults.baseUrl,
    input: resolvedInputMods,
    cost: ZERO_COST,
    reasoning,
    contextWindow: devEntry?.contextWindow || defaults.contextWindow,
    maxTokens: devEntry?.maxTokens || defaults.maxTokens,
    ...(thinkingLevelMap ? { thinkingLevelMap } : {}),
    ...(defaults.headers ? { headers: { ...defaults.headers } } : {}),
    ...(defaults.compat ? { compat: { ...defaults.compat } } : {}),
  } as Model<Api>

  return { model, apiKey, supportedThinkingLevels: getSupportedThinkingLevels(model) as ThinkingLevel[] }
}

export async function buildPiModelAsync(providerRaw: string, modelIdRaw: string) {
  const provider = providerRaw.trim().toLowerCase()
  const modelId = modelIdRaw.trim()
  if (provider === "ollama")
    await fetchOllamaModelMetadata(getOllamaBaseUrl(), modelId, inferReasoningSupport("ollama", modelId))
  return buildPiModel(providerRaw, modelIdRaw)
}

export function resolveThinkingLevelForModel(model: Model<Api>, requested: ThinkingLevel): ThinkingLevel {
  return model.reasoning
    ? (clampThinkingLevel(model, requested as ModelThinkingLevel) as ThinkingLevel)
    : "off"
}

const GEMINI_FREE_RPM = 5
const NVIDIA_FREE_RPM = 40
const RATE_LIMIT_WINDOW_MS = 62_000
const RATE_LIMIT_COOLDOWN_MS = 1_000

interface RateLimitBucket {
  timestamps: number[]
  activePromise: Promise<void> | null
  lastEndedAt: number
}

const globalForRateLimit = globalThis as unknown as {
  __infloRateLimitBuckets?: Record<string, RateLimitBucket>
  __infloRateLimitMutex?: KeyedMutex
}

function waitAbortable(msOrPromise: number | Promise<void>, signal?: AbortSignal): Promise<void> {
  if (typeof msOrPromise === "number" && msOrPromise <= 0) return Promise.resolve()
  if (!signal && typeof msOrPromise !== "number") return msOrPromise
  if (signal?.aborted) return Promise.reject(new Error("Request aborted"))
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      if (timer) clearTimeout(timer)
      reject(new Error("Request aborted"))
    }
    let timer: ReturnType<typeof setTimeout> | null = null
    signal?.addEventListener("abort", onAbort, { once: true })
    const done = () => {
      signal?.removeEventListener("abort", onAbort)
      resolve()
    }
    if (typeof msOrPromise === "number") timer = setTimeout(done, msOrPromise)
    else msOrPromise.then(done, done)
  })
}

async function acquireRollingRpmSlot(opts: {
  bucketKey: string
  settingKey: string
  rpm: number
  signal?: AbortSignal
}): Promise<(() => void) | null> {
  if (getSettingValue(opts.settingKey, "false") !== "true") return null
  const buckets = (globalForRateLimit.__infloRateLimitBuckets ??= {})
  const bucket = (buckets[opts.bucketKey] ??= { timestamps: [], activePromise: null, lastEndedAt: 0 })
  const mutex = (globalForRateLimit.__infloRateLimitMutex ??= new KeyedMutex())

  return mutex.run(opts.bucketKey, async () => {
    if (opts.signal?.aborted) throw new Error("Request aborted")
    while (bucket.activePromise) await waitAbortable(bucket.activePromise, opts.signal)

    while (true) {
      if (opts.signal?.aborted) throw new Error("Request aborted")
      const now = Date.now()
      if (bucket.lastEndedAt > 0) {
        const rem = RATE_LIMIT_COOLDOWN_MS - (now - bucket.lastEndedAt)
        if (rem > 0) {
          await waitAbortable(rem, opts.signal)
          continue
        }
      }
      while (bucket.timestamps.length > 0 && now - bucket.timestamps[0] >= RATE_LIMIT_WINDOW_MS)
        bucket.timestamps.shift()
      if (bucket.timestamps.length < opts.rpm) {
        bucket.timestamps.push(Date.now())
        break
      }
      await waitAbortable(RATE_LIMIT_WINDOW_MS - (now - bucket.timestamps[0]), opts.signal)
    }

    let resolveActive!: () => void
    const activePromise = new Promise<void>((r) => {
      resolveActive = r
    })
    bucket.activePromise = activePromise
    let ended = false
    return () => {
      if (ended) return
      ended = true
      bucket.lastEndedAt = Date.now()
      if (bucket.activePromise === activePromise) bucket.activePromise = null
      resolveActive()
    }
  })
}

export const piStreamFn: StreamFn = async (
  model: Model<Api>,
  context: TranscriptContext,
  options?: SimpleStreamOptions
) => {
  const markRateLimitEnded =
    model.api === "google-generative-ai"
      ? await acquireRollingRpmSlot({
          bucketKey: "gemini",
          settingKey: "gemini_free_tier",
          rpm: GEMINI_FREE_RPM,
          signal: options?.signal,
        })
      : model.provider === "nvidia"
        ? await acquireRollingRpmSlot({
            bucketKey: "nvidia",
            settingKey: "nvidia_rate_limit",
            rpm: NVIDIA_FREE_RPM,
            signal: options?.signal,
          })
        : null

  const requestedRetention =
    options?.cacheRetention ??
    (() => {
      const rawSetting = getSettingValue("cache_retention", "short")
      return rawSetting === "long" || rawSetting === "none" ? rawSetting : "short"
    })()
  const compatObj = model.compat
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
      const next = await callerOnPayload?.(hardened, payloadModel)
      const payload = next === undefined ? hardened : next
      getPrefixStabilityTracker().check(options?.sessionId, payloadModel, payload, options?.onPrefixHash)
      return payload
    },
  }

  try {
    const stream =
      model.api === "ollama-chat" || model.provider === "ollama"
        ? streamOllamaNative(model, context, effectiveOptions)
        : model.api === "google-generative-ai"
          ? googleGenAiApi.streamSimple(
              model as ProviderModel<"google-generative-ai">,
              toProviderContext(context),
              effectiveOptions
            )
          : model.api === "anthropic-messages"
            ? anthropicMessagesApi.streamSimple(
                model as ProviderModel<"anthropic-messages">,
                toProviderContext(context),
                effectiveOptions
              )
            : model.api === "openai-responses"
              ? openaiResponsesApi.streamSimple(
                  model as ProviderModel<"openai-responses">,
                  toProviderContext(context),
                  effectiveOptions
                )
              : openaiCompletionsApi.streamSimple(
                  model as ProviderModel<"openai-completions">,
                  toProviderContext(context),
                  effectiveOptions
                )

    if (markRateLimitEnded) void stream.result().then(markRateLimitEnded, markRateLimitEnded)
    return stream
  } catch (err) {
    markRateLimitEnded?.()
    throw err
  }
}

// Each agent issues requests serially. Keep fingerprints local to that agent, including retries.
export function createTrackedStream() {
  let prefixHash: string | undefined
  const streamFn: StreamFn = (model, context, options) => {
    prefixHash = undefined
    return piStreamFn(model, context, {
      ...options,
      onPrefixHash: (hash) => {
        prefixHash = hash
      },
    })
  }
  return { streamFn, getPrefixHash: () => prefixHash }
}

interface CompletionOptions {
  cacheRetention?: CacheRetention
  model: Model<Api>
  apiKey: string
  systemPrompt: string
  userPrompt: string
  thinkingLevel?: ThinkingLevel
  maxTokens?: number
  temperature?: number
  signal?: AbortSignal
  onTextDelta?: (delta: string) => void
  onThinkingDelta?: (delta: string) => void
}

export async function completeTextWithMetadata(
  opts: CompletionOptions,
  streamFn: StreamFn = piStreamFn
): Promise<{
  text: string
  stopReason: StopReason
  usage: Usage
  model: string
  provider: string
  prefixHash?: string
  errorMessage?: string
}> {
  const normalized = normalizeContext({
    systemPrompt: opts.systemPrompt,
    messages: [{ role: "user", content: opts.userPrompt, timestamp: Date.now() }],
  })
  const resolvedLevel = resolveThinkingLevelForModel(opts.model, opts.thinkingLevel ?? "medium")
  let prefixHash: string | undefined
  const stream = await streamFn(opts.model, normalized, {
    onPrefixHash: (hash) => {
      prefixHash = hash
    },
    apiKey: opts.apiKey,
    cacheRetention: opts.cacheRetention ?? "none",
    signal: opts.signal,
    reasoning: resolvedLevel === "off" ? undefined : resolvedLevel,
    ...(opts.maxTokens !== undefined ? { maxTokens: opts.maxTokens } : {}),
    ...(opts.temperature !== undefined ? { temperature: opts.temperature } : {}),
  })

  let text = ""
  for await (const ev of stream) {
    if (ev.type === "text_delta") {
      text += ev.delta
      opts.onTextDelta?.(ev.delta)
    } else if (ev.type === "thinking_delta") opts.onThinkingDelta?.(ev.delta)
  }
  const result = await stream.result()
  const { stopReason, usage, model, responseModel, provider, errorMessage } = result
  return {
    text: (text || result.content.map((b) => (b.type === "text" ? b.text : "")).join("")).trim(),
    stopReason,
    usage,
    model: responseModel ?? model,
    provider,
    ...(prefixHash ? { prefixHash } : {}),
    ...(errorMessage ? { errorMessage } : {}),
  }
}

export async function piCompleteText(opts: CompletionOptions) {
  const result = await completeTextWithMetadata(opts)
  if (result.stopReason === "error" || result.stopReason === "aborted")
    throw new Error(result.errorMessage || "Model completion failed")
  return result.text
}

export function resetProviderSessionResources(sessionId: string): void {
  try {
    cleanupSessionResources(sessionId)
  } finally {
    resetSessionPrefixTracker(sessionId)
  }
}
