import { transformMessages } from "@/server/llm/message-transform"
import { estimateContextTokens } from "@/server/llm/context-estimate"
import {
  getSystemMessageText,
  resolveTranscript,
  resolveTranscriptTools,
  toToolDeclaration,
} from "@/server/llm/transcript-utils"
import {
  type Api,
  type AssistantMessage,
  type ImageContent,
  type JsonObject,
  type Message,
  type Model,
  type SimpleStreamOptions,
  type TextContent,
  type ThinkingContent,
  type Tool,
  type ToolCall,
  type TranscriptContext,
} from "@/server/llm/types"
import { AssistantMessageEventStream } from "@/server/llm/event-stream"
import { getSettingValue } from "@/server/db"

export const DEFAULT_OLLAMA_NUM_CTX = 32_768
const MIN_OLLAMA_NUM_CTX = 4_096
const MAX_OLLAMA_NUM_CTX = 262_144
const METADATA_CACHE_TTL_MS = 5 * 60 * 1000
const OLLAMA_CAPABILITY_INPUT_MAP: Record<string, string> = {
  completion: "text",
  vision: "image",
  audio: "audio",
  video: "video",
  embedding: "text",
  tools: "text",
}

export interface OllamaModelMetadata {
  modelId: string
  /** False when /api/show did not report model capabilities. */
  probed?: boolean
  supportsThinking: boolean
  supportsTools: boolean
  supportsVision: boolean
  inputModalities: string[]
  maxContextWindow: number
  fetchedAt: number
}

const globalForOllamaMeta = globalThis as unknown as {
  __infloOllamaMetaCache?: Map<string, OllamaModelMetadata>
}
const getMetaCache = () => (globalForOllamaMeta.__infloOllamaMetaCache ??= new Map())
const cleanOllamaBase = (baseUrl: string) => baseUrl.replace(/\/+$/, "").replace(/\/v1$/, "")

export function getConfiguredOllamaNumCtx(): number {
  const parsed = Number.parseInt(getSettingValue("ollama_num_ctx", String(DEFAULT_OLLAMA_NUM_CTX)).trim(), 10)
  return !Number.isFinite(parsed) || parsed < MIN_OLLAMA_NUM_CTX
    ? DEFAULT_OLLAMA_NUM_CTX
    : Math.min(parsed, MAX_OLLAMA_NUM_CTX)
}

export function extractOllamaContextLength(modelInfo?: Record<string, unknown>): number | undefined {
  if (!modelInfo || typeof modelInfo !== "object") return undefined
  const arch = typeof modelInfo["general.architecture"] === "string" ? modelInfo["general.architecture"] : ""
  const archVal = arch ? modelInfo[`${arch}.context_length`] : undefined
  if (typeof archVal === "number" && Number.isFinite(archVal) && archVal >= 512) return Math.floor(archVal)
  for (const [k, v] of Object.entries(modelInfo)) {
    if (k.endsWith(".context_length") && typeof v === "number" && Number.isFinite(v) && v >= 512) {
      return Math.floor(v)
    }
  }
  return undefined
}

export function getCachedOllamaModelMetadata(baseUrl: string, modelId: string): OllamaModelMetadata | null {
  const cached = getMetaCache().get(`${cleanOllamaBase(baseUrl)}::${modelId}`)
  return cached && Date.now() - cached.fetchedAt < METADATA_CACHE_TTL_MS ? cached : null
}

export function setCachedOllamaModelMetadata(baseUrl: string, meta: OllamaModelMetadata): void {
  getMetaCache().set(`${cleanOllamaBase(baseUrl)}::${meta.modelId}`, meta)
}

export async function fetchOllamaModelMetadata(
  baseUrl: string,
  modelId: string,
  fallbackThinking = false
): Promise<OllamaModelMetadata> {
  const cleanBase = cleanOllamaBase(baseUrl)
  const cached = getCachedOllamaModelMetadata(cleanBase, modelId)
  if (cached) return cached

  let probed = false
  let supportsThinking = fallbackThinking,
    supportsTools = true,
    supportsVision = false
  let inputModalities = ["text"],
    maxContextWindow = DEFAULT_OLLAMA_NUM_CTX

  try {
    const res = await fetch(`${cleanBase}/api/show`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: modelId }),
      signal: AbortSignal.timeout(3000),
    })
    if (res.ok) {
      const info = (await res.json()) as {
        capabilities?: string[]
        model_info?: Record<string, unknown>
        error?: unknown
      }
      if (!info.error && Array.isArray(info.capabilities) && info.capabilities.length > 0) {
        const lower = info.capabilities.map((c) => c.toLowerCase())
        const mapped = lower.map((c) => OLLAMA_CAPABILITY_INPUT_MAP[c]).filter(Boolean)
        if (mapped.length > 0) inputModalities = Array.from(new Set(mapped))
        supportsThinking = lower.some((c) => c.includes("think")) || fallbackThinking
        supportsTools = lower.includes("tools")
        supportsVision = lower.includes("vision")
        probed = true
      }
      maxContextWindow = extractOllamaContextLength(info.model_info) ?? maxContextWindow
    }
  } catch {
    /* keep fallback */
  }

  const meta: OllamaModelMetadata = {
    modelId,
    probed,
    supportsThinking,
    supportsTools,
    supportsVision,
    inputModalities,
    maxContextWindow,
    fetchedAt: Date.now(),
  }
  setCachedOllamaModelMetadata(cleanBase, meta)
  return meta
}

export function resolveEffectiveOllamaNumCtx(maxContextWindow?: number): number {
  const configured = getConfiguredOllamaNumCtx()
  return maxContextWindow && Number.isFinite(maxContextWindow) && maxContextWindow >= MIN_OLLAMA_NUM_CTX
    ? Math.min(configured, maxContextWindow)
    : configured
}

interface OllamaMessagePayload {
  role: "system" | "user" | "assistant" | "tool"
  content: string
  thinking?: string
  images?: string[]
  tool_calls?: Array<{
    id?: string
    function: { index?: number; name: string; arguments: Record<string, unknown> }
  }>
  tool_name?: string
}

interface OllamaStreamChunk {
  model?: string
  message?: {
    content?: string
    thinking?: string
    tool_calls?: Array<{
      id?: string
      function?: { index?: number; name?: string; arguments?: Record<string, unknown> | string }
    }>
  }
  done?: boolean
  done_reason?: string
  error?: string
  prompt_eval_count?: number
  prompt_eval_cached_count?: number
  eval_count?: number
}

function convertMessagesToOllama(messages: Message[], supportsVision: boolean): OllamaMessagePayload[] {
  const out: OllamaMessagePayload[] = []
  const extractImages = (blocks: Array<TextContent | ImageContent>) =>
    supportsVision ? blocks.filter((b): b is ImageContent => b.type === "image").map((b) => b.data) : []

  for (const msg of messages) {
    if (msg.role === "system") {
      const text = getSystemMessageText(msg)
      if (text.trim()) out.push({ role: "system", content: text })
    } else if (msg.role === "user") {
      if (typeof msg.content === "string") {
        out.push({ role: "user", content: msg.content })
      } else {
        const text = msg.content
          .filter((b): b is TextContent => b.type === "text")
          .map((b) => b.text)
          .join("\n")
        const images = extractImages(msg.content)
        out.push({ role: "user", content: text, ...(images.length ? { images } : {}) })
      }
    } else if (msg.role === "assistant") {
      let text = ""
      const thinkingParts: string[] = []
      const toolCalls: ToolCall[] = []
      for (const b of msg.content) {
        if (b.type === "text") text += b.text
        else if (b.type === "thinking") thinkingParts.push(b.thinking)
        else if (b.type === "toolCall") toolCalls.push(b)
      }
      const thinking = thinkingParts.join("\n")
      if (!text.trim() && !thinking.trim() && toolCalls.length === 0) continue
      out.push({
        role: "assistant",
        content: text,
        ...(thinking.trim() ? { thinking } : {}),
        ...(toolCalls.length > 0
          ? {
              tool_calls: toolCalls.map((tc, index) => ({
                ...(tc.id ? { id: tc.id } : {}),
                function: {
                  index,
                  name: tc.name,
                  arguments:
                    tc.arguments && typeof tc.arguments === "object"
                      ? (tc.arguments as Record<string, unknown>)
                      : {},
                },
              })),
            }
          : {}),
      })
    } else if (msg.role === "toolResult") {
      const text = msg.content
        .filter((b): b is TextContent => b.type === "text")
        .map((b) => b.text)
        .join("\n")
      const images = extractImages(msg.content)
      out.push({
        role: "tool",
        content: text.trim() || (images.length ? "(see attached image)" : "(no tool output)"),
        ...(msg.toolName ? { tool_name: msg.toolName } : {}),
        ...(images.length ? { images } : {}),
      })
    }
  }
  return out
}

const convertToolsToOllama = (tools: Tool[]) =>
  tools.map((tool) => {
    const decl = toToolDeclaration(tool)
    return {
      type: "function" as const,
      function: {
        name: decl.name,
        description: decl.description,
        parameters: (decl.parameters || { type: "object", properties: {} }) as Record<string, unknown>,
      },
    }
  })

function parseToolArguments(raw: Record<string, unknown> | string | undefined): {
  args: JsonObject
  error?: string
} {
  if (raw == null) return { args: {} }
  if (typeof raw === "object" && !Array.isArray(raw)) return { args: raw as JsonObject }
  if (typeof raw === "string") {
    const trimmed = raw.trim()
    if (!trimmed) return { args: {} }
    try {
      const parsed = JSON.parse(trimmed)
      return parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? { args: parsed as JsonObject }
        : { args: {}, error: `Tool arguments JSON was not an object: ${trimmed.slice(0, 200)}` }
    } catch (err) {
      return {
        args: {},
        error: `Invalid tool arguments JSON (${err instanceof Error ? err.message : String(err)}): ${trimmed.slice(0, 200)}`,
      }
    }
  }
  return { args: {} }
}

/** Native Ollama `/api/chat` streaming adapter honoring `num_ctx`, `keep_alive`, `think`, and tool calls. */
export function streamOllamaNative(
  model: Model<Api>,
  context: TranscriptContext,
  options?: SimpleStreamOptions
): AssistantMessageEventStream {
  const stream = new AssistantMessageEventStream()
  const normalizedContext = resolveTranscript(context, false)

  void (async () => {
    const output: AssistantMessage = {
      role: "assistant",
      content: [],
      api: model.api,
      provider: model.provider,
      model: model.id,
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: "pending",
      timestamp: Date.now(),
    }

    try {
      const nativeBaseUrl = cleanOllamaBase(model.baseUrl)
      const meta = await fetchOllamaModelMetadata(nativeBaseUrl, model.id, Boolean(model.reasoning))
      const numCtx = resolveEffectiveOllamaNumCtx(meta.maxContextWindow)
      const transcriptTools = resolveTranscriptTools(normalizedContext.messages, "none")
      const transformedMessages = transformMessages(normalizedContext.messages, model)
      const estimatedInputTokens = estimateContextTokens(transformedMessages).tokens
      const safetyMargin = Math.max(256, Math.floor(numCtx * 0.05))
      const availableOutput = Math.max(512, numCtx - estimatedInputTokens - safetyMargin)
      const numPredict = Math.min(
        options?.maxTokens || model.maxTokens || 8192,
        availableOutput,
        Math.max(4096, Math.floor(numCtx / 2))
      )
      const ollamaMessages = convertMessagesToOllama(transformedMessages, meta.supportsVision)
      const ollamaTools =
        transcriptTools.requestTools.length > 0 && options?.toolChoice !== "none"
          ? convertToolsToOllama(transcriptTools.requestTools)
          : []

      const buildBody = (includeThink: boolean): Record<string, unknown> => {
        const body: Record<string, unknown> = {
          model: model.id,
          messages: ollamaMessages,
          stream: true,
          keep_alive: "15m",
          options: {
            num_ctx: numCtx,
            num_predict: numPredict,
            ...(options?.temperature !== undefined ? { temperature: options.temperature } : {}),
          },
          ...(ollamaTools.length > 0 ? { tools: ollamaTools } : {}),
        }
        if (includeThink && meta.supportsThinking) {
          const req = options?.reasoning as string | undefined
          body.think =
            !req || req === "off"
              ? false
              : model.id.toLowerCase().includes("gpt-oss")
                ? req === "low" || req === "medium" || req === "high"
                  ? req
                  : "medium"
                : true
        }
        return body
      }

      const fetchFn = options?.fetch ?? globalThis.fetch
      const doFetch = async (includeThink: boolean) => {
        let body: unknown = buildBody(includeThink)
        if (options?.onPayload) {
          const replaced = await options.onPayload(body, model)
          if (replaced !== undefined) body = replaced
        }
        return fetchFn(`${nativeBaseUrl}/api/chat`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
          signal: options?.signal,
        })
      }

      let response = await doFetch(meta.supportsThinking)
      if (!response.ok && response.status === 400 && meta.supportsThinking) {
        const errText = await response.text().catch(() => "")
        if (errText.toLowerCase().includes("think")) {
          meta.supportsThinking = false
          setCachedOllamaModelMetadata(nativeBaseUrl, meta)
          response = await doFetch(false)
        } else {
          throw new Error(formatOllamaHttpError(response.status, errText, model.id))
        }
      }
      if (!response.ok)
        throw new Error(
          formatOllamaHttpError(response.status, await response.text().catch(() => ""), model.id)
        )
      if (!response.body) throw new Error("Ollama returned an empty response body")

      stream.push({ type: "start", partial: output })
      const blocks = output.content
      let thinkingBlock: ThinkingContent | null = null,
        thinkingIndex = -1,
        textBlock: TextContent | null = null,
        textIndex = -1
      let thinkingEnded = false,
        textEnded = false,
        receivedDone = false,
        doneReason = "",
        emittedToolCalls = 0
      const seenToolCallIds = new Set<string>()

      const closeThinking = () => {
        if (thinkingBlock && !thinkingEnded) {
          thinkingEnded = true
          stream.push({
            type: "thinking_end",
            contentIndex: thinkingIndex,
            content: thinkingBlock.thinking,
            partial: output,
          })
        }
      }
      const closeText = () => {
        if (textBlock && !textEnded) {
          textEnded = true
          stream.push({
            type: "text_end",
            contentIndex: textIndex,
            content: textBlock.text,
            partial: output,
          })
        }
      }

      const processChunk = (chunk: OllamaStreamChunk) => {
        if (chunk.error) throw new Error(chunk.error)
        if (chunk.model && chunk.model !== model.id) output.responseModel ||= chunk.model
        const msg = chunk.message
        if (msg) {
          if (typeof msg.thinking === "string" && msg.thinking.length > 0) {
            if (!thinkingBlock) {
              thinkingBlock = { type: "thinking", thinking: "" }
              thinkingEnded = false
              thinkingIndex = blocks.push(thinkingBlock) - 1
              stream.push({
                type: "thinking_start",
                contentIndex: thinkingIndex,
                partial: output,
              })
            }
            thinkingBlock.thinking += msg.thinking
            stream.push({
              type: "thinking_delta",
              contentIndex: thinkingIndex,
              delta: msg.thinking,
              partial: output,
            })
          }
          if (typeof msg.content === "string" && msg.content.length > 0) {
            closeThinking()
            if (!textBlock) {
              textBlock = { type: "text", text: "" }
              textEnded = false
              textIndex = blocks.push(textBlock) - 1
              stream.push({ type: "text_start", contentIndex: textIndex, partial: output })
            }
            textBlock.text += msg.content
            stream.push({
              type: "text_delta",
              contentIndex: textIndex,
              delta: msg.content,
              partial: output,
            })
          }
          if (Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0) {
            closeThinking()
            for (const tc of msg.tool_calls) {
              const name = tc.function?.name?.trim()
              if (!name) continue
              const rawId = tc.id?.trim()
              const callId =
                rawId && !seenToolCallIds.has(rawId)
                  ? rawId
                  : `call_${emittedToolCalls}_${Math.random().toString(36).slice(2, 10)}`
              seenToolCallIds.add(callId)
              emittedToolCalls += 1
              const { args, error: argumentsError } = parseToolArguments(tc.function?.arguments)
              const toolBlock: ToolCall = {
                type: "toolCall",
                id: callId,
                name,
                arguments: args,
                ...(argumentsError ? { argumentsError } : {}),
              }
              const contentIndex = blocks.push(toolBlock) - 1
              stream.push({ type: "toolcall_start", contentIndex, partial: output })
              stream.push({
                type: "toolcall_delta",
                contentIndex,
                delta: JSON.stringify(args),
                partial: output,
              })
              stream.push({ type: "toolcall_end", contentIndex, toolCall: toolBlock, partial: output })
            }
          }
        }
        if (chunk.done) {
          receivedDone = true
          doneReason = typeof chunk.done_reason === "string" ? chunk.done_reason : "stop"
          const promptTokens = chunk.prompt_eval_count ?? 0,
            cacheRead = chunk.prompt_eval_cached_count ?? 0,
            evalCount = chunk.eval_count ?? 0
          output.usage = {
            input: Math.max(0, promptTokens - cacheRead),
            output: evalCount,
            cacheRead,
            cacheWrite: 0,
            totalTokens: promptTokens + evalCount,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          }
        }
      }

      const reader = response.body.getReader()
      const decoder = new TextDecoder()
      let buffer = ""
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        const scanFrom = buffer.length
        buffer += decoder.decode(value, { stream: true })
        let lineStart = 0
        for (let nl = buffer.indexOf("\n", scanFrom); nl !== -1; nl = buffer.indexOf("\n", nl + 1)) {
          const line = buffer.slice(lineStart, nl).trim()
          lineStart = nl + 1
          if (line) processChunk(JSON.parse(line) as OllamaStreamChunk)
        }
        if (lineStart > 0) buffer = buffer.slice(lineStart)
      }
      const tail = (buffer + decoder.decode()).trim()
      if (tail) processChunk(JSON.parse(tail) as OllamaStreamChunk)

      closeThinking()
      closeText()
      if (options?.signal?.aborted) throw new Error("Request was aborted")
      if (!receivedDone) {
        throw new Error(
          `Ollama stream for "${model.id}" ended unexpectedly before completion. Check if Ollama ran out of memory or restarted.`
        )
      }

      output.rawStopReason = doneReason || "stop"
      output.stopReason = doneReason === "length" ? "length" : emittedToolCalls > 0 ? "toolUse" : "stop"
      stream.push({ type: "done", reason: output.stopReason, message: output })
      stream.end()
    } catch (error) {
      output.stopReason = options?.signal?.aborted ? "aborted" : "error"
      output.errorMessage = error instanceof Error ? error.message : String(error)
      stream.push({ type: "error", reason: output.stopReason, error: output })
      stream.end()
    }
  })()

  return stream
}

function formatOllamaHttpError(status: number, rawBody: string, modelId: string): string {
  let detail = rawBody.trim()
  try {
    const parsed = JSON.parse(rawBody) as { error?: string }
    if (typeof parsed.error === "string" && parsed.error.trim()) detail = parsed.error.trim()
  } catch {
    /* raw text */
  }
  if (detail.toLowerCase().includes("does not support tools")) {
    return `Ollama model "${modelId}" does not support tool calling. Switch to Chat mode or pick a tool-capable Ollama model (e.g. qwen3, qwen3.5, llama3.1).`
  }
  return detail ? `Ollama error (${status}): ${detail}` : `Ollama request failed with HTTP ${status}`
}
