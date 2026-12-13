import crypto from "node:crypto"
import type { Api, CacheRetention, Model } from "@earendil-works/pi-ai"

const isPlainObject = (v: unknown): v is Record<string, unknown> => {
  if (!v || typeof v !== "object" || Array.isArray(v)) return false
  const proto = Object.getPrototypeOf(v)
  return proto === Object.prototype || proto === null
}

/** Recursively sort plain-object keys for byte-stable JSON serialization. */
export function canonicalizeJson<T>(value: T): T {
  if (Array.isArray(value)) return value.map((item) => canonicalizeJson(item)) as unknown as T
  if (!isPlainObject(value)) return value
  const out: Record<string, unknown> = {}
  for (const key of Object.keys(value).sort()) {
    const v = value[key]
    if (v !== undefined) out[key] = canonicalizeJson(v)
  }
  return out as T
}

/** Zero-allocation fast-path stripping of moving `cache_control` / `cachePoint` markers. */
function stripCacheMarkers(value: unknown): unknown {
  if (Array.isArray(value)) {
    let out: unknown[] | null = null
    for (let i = 0; i < value.length; i++) {
      const stripped = stripCacheMarkers(value[i])
      if (out) out.push(stripped)
      else if (stripped !== value[i]) {
        out = value.slice(0, i)
        out.push(stripped)
      }
    }
    return out ?? value
  }
  if (!isPlainObject(value)) return value
  const keys = Object.keys(value)
  let out: Record<string, unknown> | null = null
  const ensureOut = (upto: number): Record<string, unknown> => {
    if (out) return out
    out = {}
    for (let j = 0; j < upto; j++) if (value[keys[j]] !== undefined) out[keys[j]] = value[keys[j]]
    return out
  }
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i]
    if (key === "cache_control" || key === "cachePoint") {
      ensureOut(i)
      continue
    }
    const stripped = stripCacheMarkers(value[key])
    if (out || stripped !== value[key]) {
      const target = ensureOut(i)
      if (stripped !== undefined) target[key] = stripped
    }
  }
  return out ?? value
}

const canonicalToolArrayCache = new WeakMap<unknown[], unknown[]>()
const canonicalToolObjectCache = new WeakMap<object, unknown>()

function canonicalizeToolEntry(tool: unknown): unknown {
  if (!tool || typeof tool !== "object") return tool
  const cached = canonicalToolObjectCache.get(tool)
  if (cached !== undefined) return cached

  let result: unknown
  if (isPlainObject(tool)) {
    const out: Record<string, unknown> = {}
    for (const key of Object.keys(tool).sort()) {
      const v = tool[key]
      if (v === undefined) continue
      if ((key === "input_schema" || key === "parameters") && v && typeof v === "object") {
        let schema = canonicalToolObjectCache.get(v)
        if (schema === undefined) {
          schema = canonicalizeJson(v)
          canonicalToolObjectCache.set(v, schema)
        }
        out[key] = schema
      } else {
        out[key] = canonicalizeJson(v)
      }
    }
    result = out
  } else {
    result = Array.isArray(tool) ? canonicalizeJson(tool) : tool
  }
  canonicalToolObjectCache.set(tool, result)
  return result
}

function canonicalizeToolsArray(tools: unknown[]): unknown[] {
  const cached = canonicalToolArrayCache.get(tools)
  if (cached) return cached
  const canonical = tools.map(canonicalizeToolEntry)
  canonicalToolArrayCache.set(tools, canonical)
  return canonical
}

const canonicalValueCache = new WeakMap<object, unknown>()
const hashCacheStripped = new WeakMap<object, string>()
const hashCacheRaw = new WeakMap<object, string>()

function canonicalizeCached<T>(value: T): T {
  if (!value || typeof value !== "object") return value
  const cached = canonicalValueCache.get(value)
  if (cached !== undefined) return cached as T
  const canonical = canonicalizeJson(value)
  canonicalValueCache.set(value, canonical)
  return canonical
}

function hashValue(value: unknown, stripMarkers: boolean): string {
  if (value && typeof value === "object") {
    const cache = stripMarkers ? hashCacheStripped : hashCacheRaw
    const cached = cache.get(value)
    if (cached !== undefined) return cached
    const payload = JSON.stringify(stripMarkers ? stripCacheMarkers(value) : value)
    const digest = crypto.createHash("sha256").update(payload).digest("hex").slice(0, 16)
    cache.set(value, digest)
    return digest
  }
  return crypto
    .createHash("sha256")
    .update(JSON.stringify(value) ?? "undefined")
    .digest("hex")
    .slice(0, 16)
}

function clampPromptCacheKey(sessionId?: string): string | undefined {
  const trimmed = sessionId?.trim()
  if (!trimmed) return undefined
  return trimmed.length <= 64 ? trimmed : crypto.createHash("sha256").update(trimmed).digest("hex")
}

function attachCacheControlToLast(arr: unknown, cacheControl: Record<string, unknown>): unknown {
  if (!Array.isArray(arr) || arr.length === 0) return arr
  const last = arr[arr.length - 1]
  if (!last || typeof last !== "object" || "cache_control" in last) return arr
  const copy = arr.slice()
  copy[copy.length - 1] = { ...(last as Record<string, unknown>), cache_control: cacheControl }
  return copy
}

export interface HardenPayloadOptions {
  sessionId?: string
  cacheRetention?: CacheRetention
}

/** Provider-aware payload hardening executed via pi-ai's `onPayload(params, model)` hook. */
export function hardenProviderPayload(
  params: unknown,
  model: Model<Api>,
  opts: HardenPayloadOptions
): unknown {
  if (!params || typeof params !== "object" || Array.isArray(params)) return params

  const next: Record<string, unknown> = { ...(params as Record<string, unknown>) }
  const retention = opts.cacheRetention ?? "short"
  const compat = (
    model as {
      compat?: { supportsLongCacheRetention?: boolean; promptCacheKeyMode?: "auto" | "enabled" | "disabled" }
    }
  ).compat

  if (Array.isArray(next.tools)) next.tools = canonicalizeToolsArray(next.tools)

  if (model.api === "anthropic-messages") {
    if (next.system !== undefined) next.system = canonicalizeCached(next.system)
    if (retention !== "none") {
      const cacheControl =
        retention === "long" && compat?.supportsLongCacheRetention !== false
          ? { type: "ephemeral", ttl: "1h" }
          : { type: "ephemeral" }
      next.tools = attachCacheControlToLast(next.tools, cacheControl)
      next.system = attachCacheControlToLast(next.system, cacheControl)
    }
  } else if (
    (model.api === "openai-responses" && compat?.promptCacheKeyMode !== "disabled") ||
    (model.api === "openai-completions" && compat?.promptCacheKeyMode === "enabled")
  ) {
    if (retention !== "none" && opts.sessionId && !next.prompt_cache_key) {
      const key = clampPromptCacheKey(opts.sessionId)
      if (key) next.prompt_cache_key = key
    }
  } else if (model.api === "google-generative-ai" && next.config && typeof next.config === "object") {
    const cfg = { ...(next.config as Record<string, unknown>) }
    if (Array.isArray(cfg.tools)) cfg.tools = canonicalizeToolsArray(cfg.tools)
    if (cfg.systemInstruction !== undefined) cfg.systemInstruction = canonicalizeCached(cfg.systemInstruction)
    next.config = cfg
  }

  return next
}

export type PrefixDriftKind = "tools_changed" | "system_changed" | "history_shrunk" | "message_mutated"

export interface PrefixDriftEvent {
  sessionId: string
  provider: string
  modelId: string
  kind: PrefixDriftKind
  messageIndex?: number
  firstDiffByte: number
}

interface SessionPrefixSnapshot {
  modelKey: string
  toolsHash: string
  systemHash: string
  messageHashes: string[]
}

function extractPrefixParts(
  params: Record<string, unknown>,
  api: Api
): { tools: unknown; system: unknown; messages: unknown[] } {
  if (api === "google-generative-ai") {
    const cfg = (params.config as Record<string, unknown> | undefined) ?? {}
    return {
      tools: cfg.tools ?? [],
      system: cfg.systemInstruction ?? "",
      messages: Array.isArray(params.contents) ? params.contents : [],
    }
  }
  if (api === "openai-responses") {
    return {
      tools: params.tools ?? [],
      system: params.instructions ?? "",
      messages: Array.isArray(params.input) ? params.input : [],
    }
  }
  return {
    tools: params.tools ?? [],
    system: params.system ?? "",
    messages: Array.isArray(params.messages) ? params.messages : [],
  }
}

/** Hash-only runtime prefix-stability tracker keyed by `sessionId`. */
export class PrefixStabilityTracker {
  private sessions = new Map<string, SessionPrefixSnapshot>()
  private readonly maxSessions: number
  private readonly onDrift: (event: PrefixDriftEvent) => void

  constructor(opts?: { maxSessions?: number; onDrift?: (event: PrefixDriftEvent) => void }) {
    this.maxSessions = opts?.maxSessions ?? 256
    this.onDrift =
      opts?.onDrift ??
      ((ev) => {
        console.warn(
          `[In-Flo Cache Guard] Unexpected prefix drift (${ev.kind}) on session=${ev.sessionId} model=${ev.provider}/${ev.modelId}` +
            (ev.messageIndex !== undefined ? ` msgIndex=${ev.messageIndex}` : "") +
            ` firstDiffByte=${ev.firstDiffByte}`
        )
      })
  }

  check(sessionId: string | undefined, model: Model<Api>, params: unknown): PrefixDriftEvent | null {
    if (!sessionId || !params || typeof params !== "object" || Array.isArray(params)) return null
    const parts = extractPrefixParts(params as Record<string, unknown>, model.api)
    const stripMarkers =
      model.api === "anthropic-messages" ||
      model.api === "bedrock-converse-stream" ||
      model.provider === "openrouter"
    const nextSnap: SessionPrefixSnapshot = {
      modelKey: `${model.provider}:${model.id}:${model.api}`,
      toolsHash: hashValue(parts.tools, stripMarkers),
      systemHash: hashValue(parts.system, stripMarkers),
      messageHashes: parts.messages.map((m) => hashValue(m, stripMarkers)),
    }

    const prev = this.sessions.get(sessionId)
    let drift: PrefixDriftEvent | null = null
    const makeDrift = (kind: PrefixDriftKind, messageIndex?: number): PrefixDriftEvent => ({
      sessionId,
      provider: model.provider,
      modelId: model.id,
      kind,
      firstDiffByte: 0,
      ...(messageIndex !== undefined ? { messageIndex } : {}),
    })

    if (prev && prev.modelKey === nextSnap.modelKey) {
      if (prev.toolsHash !== nextSnap.toolsHash) drift = makeDrift("tools_changed")
      else if (prev.systemHash !== nextSnap.systemHash) drift = makeDrift("system_changed")
      else if (nextSnap.messageHashes.length < prev.messageHashes.length)
        drift = makeDrift("history_shrunk", nextSnap.messageHashes.length)
      else {
        const diffIdx = prev.messageHashes.findIndex((h, i) => h !== nextSnap.messageHashes[i])
        if (diffIdx !== -1) drift = makeDrift("message_mutated", diffIdx)
      }
    }

    this.sessions.delete(sessionId)
    this.sessions.set(sessionId, nextSnap)
    if (this.sessions.size > this.maxSessions) {
      const oldest = this.sessions.keys().next().value
      if (oldest !== undefined) this.sessions.delete(oldest)
    }

    if (drift) this.onDrift(drift)
    return drift
  }

  reset(sessionId: string): void {
    this.sessions.delete(sessionId)
  }
  clear(): void {
    this.sessions.clear()
  }
}

const globalForPrefixTracker = globalThis as unknown as {
  __infloPrefixStabilityTracker?: PrefixStabilityTracker
}

export function getPrefixStabilityTracker(): PrefixStabilityTracker {
  return (globalForPrefixTracker.__infloPrefixStabilityTracker ??= new PrefixStabilityTracker())
}

export function resetSessionPrefixTracker(sessionId: string): void {
  getPrefixStabilityTracker().reset(sessionId)
}
