import crypto from "node:crypto"
import type { Api, CacheRetention, Model } from "@earendil-works/pi-ai"

/**
 * Recursively sort plain-object keys for deterministic JSON serialization.
 * Preserves array order, primitives, and omits undefined object properties
 * (matching JSON.stringify semantics) so wire payloads are byte-stable.
 */
export function canonicalizeJson<T>(value: T): T {
  if (value === null || typeof value !== "object") {
    return value
  }
  if (Array.isArray(value)) {
    return value.map((item) => canonicalizeJson(item)) as unknown as T
  }
  const proto = Object.getPrototypeOf(value)
  if (proto !== Object.prototype && proto !== null) {
    return value
  }
  const record = value as Record<string, unknown>
  const sortedKeys = Object.keys(record).sort()
  const out: Record<string, unknown> = {}
  for (const key of sortedKeys) {
    const v = record[key]
    if (v !== undefined) {
      out[key] = canonicalizeJson(v)
    }
  }
  return out as T
}

/**
 * Strip moving `cache_control` / `cachePoint` markers when comparing message
 * history across turns so advancing the trailing cache breakpoint is not
 * misclassified as a history mutation.
 */
function stripCacheMarkers(value: unknown): unknown {
  if (value === null || typeof value !== "object") return value
  if (Array.isArray(value)) return value.map(stripCacheMarkers)
  const proto = Object.getPrototypeOf(value)
  if (proto !== Object.prototype && proto !== null) return value
  const out: Record<string, unknown> = {}
  for (const key of Object.keys(value as Record<string, unknown>).sort()) {
    if (key === "cache_control" || key === "cachePoint") continue
    const v = (value as Record<string, unknown>)[key]
    if (v !== undefined) {
      out[key] = stripCacheMarkers(v)
    }
  }
  return out
}

function sha256(text: string): string {
  return crypto.createHash("sha256").update(text).digest("hex").slice(0, 16)
}

function firstDiffOffset(a: string, b: string): number {
  const len = Math.min(a.length, b.length)
  for (let i = 0; i < len; i++) {
    if (a.charCodeAt(i) !== b.charCodeAt(i)) return i
  }
  return a.length === b.length ? -1 : len
}

function clampPromptCacheKey(sessionId?: string): string | undefined {
  if (!sessionId) return undefined
  const trimmed = sessionId.trim()
  if (!trimmed) return undefined
  if (trimmed.length <= 64) return trimmed
  return crypto.createHash("sha256").update(trimmed).digest("hex")
}

export interface HardenPayloadOptions {
  sessionId?: string
  cacheRetention?: CacheRetention
}

/**
 * Provider-aware payload hardening executed via pi-ai's `onPayload(params, model)` hook.
 *
 * Guarantees deterministic JSON key ordering on tools and system blocks without
 * modifying upstream `@earendil-works/pi-ai`, and verifies provider cache directives.
 */
export function hardenProviderPayload(
  params: unknown,
  model: Model<Api>,
  opts: HardenPayloadOptions
): unknown {
  if (!params || typeof params !== "object" || Array.isArray(params)) {
    return params
  }

  const raw = params as Record<string, unknown>
  const next: Record<string, unknown> = { ...raw }
  const retention = opts.cacheRetention ?? "short"
  const compat = (
    model as {
      compat?: {
        supportsLongCacheRetention?: boolean
        promptCacheKeyMode?: "auto" | "enabled" | "disabled"
      }
    }
  ).compat

  // 1. Canonicalize tool declarations on every provider (token-0 prefix stability)
  if (Array.isArray(next.tools)) {
    next.tools = next.tools.map((t) => canonicalizeJson(t))
  }

  // 2. Provider-specific hardening
  if (model.api === "anthropic-messages") {
    if (next.system !== undefined) {
      next.system = canonicalizeJson(next.system)
    }
    if (retention !== "none") {
      const ttl =
        retention === "long" && compat?.supportsLongCacheRetention !== false
          ? "1h"
          : undefined
      const cacheControl = ttl
        ? { type: "ephemeral", ttl }
        : { type: "ephemeral" }

      // Ensure last tool carries cache_control if tools exist
      if (Array.isArray(next.tools) && next.tools.length > 0) {
        const tools = next.tools.slice()
        const last = tools[tools.length - 1]
        if (last && typeof last === "object" && !("cache_control" in last)) {
          tools[tools.length - 1] = {
            ...(last as Record<string, unknown>),
            cache_control: cacheControl,
          }
          next.tools = tools
        }
      }

      // Ensure last system block carries cache_control if system is an array of blocks
      if (Array.isArray(next.system) && next.system.length > 0) {
        const sys = next.system.slice()
        const last = sys[sys.length - 1]
        if (last && typeof last === "object" && !("cache_control" in last)) {
          sys[sys.length - 1] = {
            ...(last as Record<string, unknown>),
            cache_control: cacheControl,
          }
          next.system = sys
        }
      }
    }
  } else if (model.api === "openai-responses") {
    if (
      retention !== "none" &&
      compat?.promptCacheKeyMode !== "disabled" &&
      opts.sessionId &&
      !next.prompt_cache_key
    ) {
      const key = clampPromptCacheKey(opts.sessionId)
      if (key) next.prompt_cache_key = key
    }
  } else if (model.api === "openai-completions") {
    if (
      retention !== "none" &&
      compat?.promptCacheKeyMode === "enabled" &&
      opts.sessionId &&
      !next.prompt_cache_key
    ) {
      const key = clampPromptCacheKey(opts.sessionId)
      if (key) next.prompt_cache_key = key
    }
  } else if (model.api === "google-generative-ai") {
    if (next.config && typeof next.config === "object") {
      const cfg = { ...(next.config as Record<string, unknown>) }
      if (Array.isArray(cfg.tools)) {
        cfg.tools = cfg.tools.map((t) => canonicalizeJson(t))
      }
      if (cfg.systemInstruction !== undefined) {
        cfg.systemInstruction = canonicalizeJson(cfg.systemInstruction)
      }
      next.config = cfg
    }
  }

  return next
}

export type PrefixDriftKind =
  | "tools_changed"
  | "system_changed"
  | "history_shrunk"
  | "message_mutated"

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
  toolsJson: string
  toolsHash: string
  systemJson: string
  systemHash: string
  messageJsons: string[]
  messageHashes: string[]
}

function extractPrefixParts(
  params: Record<string, unknown>,
  api: Api
): { toolsJson: string; systemJson: string; messages: unknown[] } {
  if (api === "google-generative-ai") {
    const cfg = (params.config as Record<string, unknown> | undefined) ?? {}
    return {
      toolsJson: JSON.stringify(stripCacheMarkers(cfg.tools ?? [])),
      systemJson: JSON.stringify(stripCacheMarkers(cfg.systemInstruction ?? "")),
      messages: Array.isArray(params.contents) ? params.contents : [],
    }
  }

  if (api === "openai-responses") {
    return {
      toolsJson: JSON.stringify(stripCacheMarkers(params.tools ?? [])),
      systemJson: JSON.stringify(stripCacheMarkers(params.instructions ?? "")),
      messages: Array.isArray(params.input) ? params.input : [],
    }
  }

  // anthropic-messages & openai-completions
  return {
    toolsJson: JSON.stringify(stripCacheMarkers(params.tools ?? [])),
    systemJson: JSON.stringify(stripCacheMarkers(params.system ?? "")),
    messages: Array.isArray(params.messages) ? params.messages : [],
  }
}

/**
 * Runtime prefix-stability tracker keyed by `sessionId`.
 * Compares each turn's wire prefix against the previous turn and reports any
 * unexpected mutation (tools, system prompt, or earlier messages).
 */
export class PrefixStabilityTracker {
  private sessions = new Map<string, SessionPrefixSnapshot>()
  private readonly maxSessions: number
  private readonly onDrift: (event: PrefixDriftEvent) => void

  constructor(opts?: {
    maxSessions?: number
    onDrift?: (event: PrefixDriftEvent) => void
  }) {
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

  check(
    sessionId: string | undefined,
    model: Model<Api>,
    params: unknown
  ): PrefixDriftEvent | null {
    if (!sessionId || !params || typeof params !== "object" || Array.isArray(params)) {
      return null
    }

    const parts = extractPrefixParts(params as Record<string, unknown>, model.api)
    const messageJsons = parts.messages.map((m) => JSON.stringify(stripCacheMarkers(m)))
    const nextSnap: SessionPrefixSnapshot = {
      modelKey: `${model.provider}:${model.id}:${model.api}`,
      toolsJson: parts.toolsJson,
      toolsHash: sha256(parts.toolsJson),
      systemJson: parts.systemJson,
      systemHash: sha256(parts.systemJson),
      messageJsons,
      messageHashes: messageJsons.map(sha256),
    }

    const prev = this.sessions.get(sessionId)
    let drift: PrefixDriftEvent | null = null

    if (prev && prev.modelKey === nextSnap.modelKey) {
      if (prev.toolsHash !== nextSnap.toolsHash) {
        drift = {
          sessionId,
          provider: model.provider,
          modelId: model.id,
          kind: "tools_changed",
          firstDiffByte: firstDiffOffset(prev.toolsJson, nextSnap.toolsJson),
        }
      } else if (prev.systemHash !== nextSnap.systemHash) {
        drift = {
          sessionId,
          provider: model.provider,
          modelId: model.id,
          kind: "system_changed",
          firstDiffByte: firstDiffOffset(prev.systemJson, nextSnap.systemJson),
        }
      } else if (nextSnap.messageHashes.length < prev.messageHashes.length) {
        drift = {
          sessionId,
          provider: model.provider,
          modelId: model.id,
          kind: "history_shrunk",
          messageIndex: nextSnap.messageHashes.length,
          firstDiffByte: 0,
        }
      } else {
        for (let i = 0; i < prev.messageHashes.length; i++) {
          if (prev.messageHashes[i] !== nextSnap.messageHashes[i]) {
            drift = {
              sessionId,
              provider: model.provider,
              modelId: model.id,
              kind: "message_mutated",
              messageIndex: i,
              firstDiffByte: firstDiffOffset(prev.messageJsons[i], nextSnap.messageJsons[i]),
            }
            break
          }
        }
      }
    }

    // Refresh LRU position
    this.sessions.delete(sessionId)
    this.sessions.set(sessionId, nextSnap)
    if (this.sessions.size > this.maxSessions) {
      const oldest = this.sessions.keys().next().value
      if (oldest !== undefined) this.sessions.delete(oldest)
    }

    if (drift) {
      this.onDrift(drift)
    }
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
  if (!globalForPrefixTracker.__infloPrefixStabilityTracker) {
    globalForPrefixTracker.__infloPrefixStabilityTracker = new PrefixStabilityTracker()
  }
  return globalForPrefixTracker.__infloPrefixStabilityTracker
}

export function resetSessionPrefixTracker(sessionId: string): void {
  getPrefixStabilityTracker().reset(sessionId)
}
