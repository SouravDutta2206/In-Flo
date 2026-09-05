import {
  getSystemMessageText,
  resolveTranscript,
  resolveTranscriptTools,
  toToolDeclaration,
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
} from "@earendil-works/pi-ai"
import { AssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream"
import { getSettingValue } from "@/server/db"

export const DEFAULT_OLLAMA_NUM_CTX = 32_768
const MIN_OLLAMA_NUM_CTX = 4_096
const MAX_OLLAMA_NUM_CTX = 262_144
const METADATA_CACHE_TTL_MS = 5 * 60 * 1000

export interface OllamaModelMetadata {
  modelId: string
  supportsThinking: boolean
  supportsTools: boolean
  supportsVision: boolean
  maxContextWindow: number
  fetchedAt: number
}

const globalForOllamaMeta = globalThis as unknown as {
  __infloOllamaMetaCache?: Map<string, OllamaModelMetadata>
}

function getMetadataCache(): Map<string, OllamaModelMetadata> {
  if (!globalForOllamaMeta.__infloOllamaMetaCache) {
    globalForOllamaMeta.__infloOllamaMetaCache = new Map()
  }
  return globalForOllamaMeta.__infloOllamaMetaCache
}

export function getConfiguredOllamaNumCtx(): number {
  const raw = getSettingValue("ollama_num_ctx", String(DEFAULT_OLLAMA_NUM_CTX)).trim()
  const parsed = Number.parseInt(raw, 10)
  if (!Number.isFinite(parsed) || parsed < MIN_OLLAMA_NUM_CTX) {
    return DEFAULT_OLLAMA_NUM_CTX
  }
  return Math.min(parsed, MAX_OLLAMA_NUM_CTX)
}

export function extractOllamaContextLength(modelInfo?: Record<string, unknown>): number | undefined {
  if (!modelInfo || typeof modelInfo !== "object") return undefined
  const arch = typeof modelInfo["general.architecture"] === "string" ? modelInfo["general.architecture"] : ""
  if (arch) {
    const direct = modelInfo[`${arch}.context_length`]
    if (typeof direct === "number" && Number.isFinite(direct) && direct >= 512) {
      return Math.floor(direct)
    }
  }
  for (const [key, val] of Object.entries(modelInfo)) {
    if (key.endsWith(".context_length") && typeof val === "number" && Number.isFinite(val) && val >= 512) {
      return Math.floor(val)
    }
  }
  return undefined
}

export function getCachedOllamaModelMetadata(baseUrl: string, modelId: string): OllamaModelMetadata | null {
  const cacheKey = `${baseUrl.replace(/\/+$/, "")}::${modelId}`
  const cached = getMetadataCache().get(cacheKey)
  if (cached && Date.now() - cached.fetchedAt < METADATA_CACHE_TTL_MS) {
    return cached
  }
  return null
}

export function setCachedOllamaModelMetadata(baseUrl: string, meta: OllamaModelMetadata): void {
  const cacheKey = `${baseUrl.replace(/\/+$/, "")}::${meta.modelId}`
  getMetadataCache().set(cacheKey, meta)
}

export async function fetchOllamaModelMetadata(
  baseUrl: string,
  modelId: string,
  fallbackThinking = false
): Promise<OllamaModelMetadata> {
  const cleanBase = baseUrl.replace(/\/+$/, "").replace(/\/v1$/, "")
  const cached = getCachedOllamaModelMetadata(cleanBase, modelId)
  if (cached) return cached

  let supportsThinking = fallbackThinking
  let supportsTools = true
  let supportsVision = false
  let maxContextWindow = DEFAULT_OLLAMA_NUM_CTX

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
      }
      if (Array.isArray(info.capabilities) && info.capabilities.length > 0) {
        const lowerCaps = info.capabilities.map((c) => c.toLowerCase())
        supportsThinking = lowerCaps.some((c) => c.includes("think")) || fallbackThinking
        supportsTools = lowerCaps.includes("tools")
        supportsVision = lowerCaps.includes("vision")
      }
      const detectedCtx = extractOllamaContextLength(info.model_info)
      if (detectedCtx) {
        maxContextWindow = detectedCtx
      }
    }
  } catch {
    // Keep fallback metadata if /api/show is unreachable or times out
  }

  const meta: OllamaModelMetadata = {
    modelId,
    supportsThinking,
    supportsTools,
    supportsVision,
    maxContextWindow,
    fetchedAt: Date.now(),
  }
  setCachedOllamaModelMetadata(cleanBase, meta)
  return meta
}

export function resolveEffectiveOllamaNumCtx(maxContextWindow?: number): number {
  const configured = getConfiguredOllamaNumCtx()
  if (maxContextWindow && Number.isFinite(maxContextWindow) && maxContextWindow >= MIN_OLLAMA_NUM_CTX) {
    return Math.min(configured, maxContextWindow)
  }
  return configured
}

interface OllamaToolCallPayload {
  id?: string
  function: {
    index?: number
    name: string
    arguments: Record<string, unknown>
  }
}

interface OllamaMessagePayload {
  role: "system" | "user" | "assistant" | "tool"
  content: string
  thinking?: string
  images?: string[]
  tool_calls?: OllamaToolCallPayload[]
  tool_name?: string
}

interface OllamaToolPayload {
  type: "function"
  function: {
    name: string
    description: string
    parameters: Record<string, unknown>
  }
}

interface OllamaStreamChunk {
  model?: string
  created_at?: string
  message?: {
    role?: string
    content?: string
    thinking?: string
    tool_calls?: Array<{
      id?: string
      function?: {
        index?: number
        name?: string
        arguments?: Record<string, unknown> | string
      }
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

  for (const msg of messages) {
    if (msg.role === "system") {
      const text = getSystemMessageText(msg)
      if (text.trim().length > 0) {
        out.push({ role: "system", content: text })
      }
    } else if (msg.role === "user") {
      if (typeof msg.content === "string") {
        out.push({ role: "user", content: msg.content })
      } else {
        const textParts = msg.content
          .filter((b): b is TextContent => b.type === "text")
          .map((b) => b.text)
          .join("\n")
        const images = supportsVision
          ? msg.content
              .filter((b): b is ImageContent => b.type === "image")
              .map((b) => b.data)
          : []
        out.push({
          role: "user",
          content: textParts,
          ...(images.length > 0 ? { images } : {}),
        })
      }
    } else if (msg.role === "assistant") {
      const text = msg.content
        .filter((b): b is TextContent => b.type === "text")
        .map((b) => b.text)
        .join("")
      const thinking = msg.content
        .filter((b): b is ThinkingContent => b.type === "thinking")
        .map((b) => b.thinking)
        .join("\n")
      const toolCalls = msg.content.filter((b): b is ToolCall => b.type === "toolCall")

      if (!text.trim() && !thinking.trim() && toolCalls.length === 0) {
        continue
      }

      const payload: OllamaMessagePayload = {
        role: "assistant",
        content: text,
      }
      if (thinking.trim().length > 0) {
        payload.thinking = thinking
      }
      if (toolCalls.length > 0) {
        payload.tool_calls = toolCalls.map((tc, index) => ({
          ...(tc.id ? { id: tc.id } : {}),
          function: {
            index,
            name: tc.name,
            arguments:
              tc.arguments && typeof tc.arguments === "object"
                ? (tc.arguments as Record<string, unknown>)
                : {},
          },
        }))
      }
      out.push(payload)
    } else if (msg.role === "toolResult") {
      const text = msg.content
        .filter((b): b is TextContent => b.type === "text")
        .map((b) => b.text)
        .join("\n")
      const images = supportsVision
        ? msg.content
            .filter((b): b is ImageContent => b.type === "image")
            .map((b) => b.data)
        : []
      const payload: OllamaMessagePayload = {
        role: "tool",
        content: text.trim().length > 0 ? text : images.length > 0 ? "(see attached image)" : "(no tool output)",
        ...(msg.toolName ? { tool_name: msg.toolName } : {}),
        ...(images.length > 0 ? { images } : {}),
      }
      out.push(payload)
    }
  }

  return out
}

function convertToolsToOllama(tools: Tool[]): OllamaToolPayload[] {
  return tools.map((tool) => {
    const decl = toToolDeclaration(tool)
    return {
      type: "function",
      function: {
        name: decl.name,
        description: decl.description,
        parameters: (decl.parameters || { type: "object", properties: {} }) as Record<string, unknown>,
      },
    }
  })
}

function parseToolArguments(raw: Record<string, unknown> | string | undefined): {
  args: JsonObject
  error?: string
} {
  if (raw === undefined || raw === null) {
    return { args: {} }
  }
  if (typeof raw === "object" && !Array.isArray(raw)) {
    return { args: raw as JsonObject }
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim()
    if (!trimmed) return { args: {} }
    try {
      const parsed = JSON.parse(trimmed)
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return { args: parsed as JsonObject }
      }
      return { args: {}, error: `Tool arguments JSON was not an object: ${trimmed.slice(0, 200)}` }
    } catch (err) {
      return {
        args: {},
        error: `Invalid tool arguments JSON (${err instanceof Error ? err.message : String(err)}): ${trimmed.slice(0, 200)}`,
      }
    }
  }
  return { args: {} }
}

/**
 * Native Ollama `/api/chat` streaming adapter conforming to Pi's `AssistantMessageEventStream`.
 *
 * Unlike Ollama's `/v1/chat/completions` OpenAI-compatibility layer (which ignores `num_ctx` and
 * silently caps context at 4096 tokens), native `/api/chat` honors `options.num_ctx`, `keep_alive`,
 * `think`, native `message.thinking`, native `message.tool_calls`, and exact token usage counts.
 */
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
      const nativeBaseUrl = model.baseUrl.replace(/\/+$/, "").replace(/\/v1$/, "")
      const meta = await fetchOllamaModelMetadata(nativeBaseUrl, model.id, Boolean(model.reasoning))
      const numCtx = resolveEffectiveOllamaNumCtx(meta.maxContextWindow)
      const numPredict = Math.min(
        options?.maxTokens || model.maxTokens || 8192,
        Math.max(4096, Math.floor(numCtx / 2))
      )

      const transcriptTools = resolveTranscriptTools(normalizedContext.messages, "none")
      const ollamaMessages = convertMessagesToOllama(normalizedContext.messages, meta.supportsVision)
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
        }
        if (ollamaTools.length > 0) {
          body.tools = ollamaTools
        }
        if (includeThink && meta.supportsThinking) {
          const requestedReasoning = options?.reasoning as string | undefined
          if (!requestedReasoning || requestedReasoning === "off") {
            body.think = false
          } else if (model.id.toLowerCase().includes("gpt-oss")) {
            body.think =
              requestedReasoning === "low" ||
              requestedReasoning === "medium" ||
              requestedReasoning === "high"
                ? requestedReasoning
                : "medium"
          } else {
            body.think = true
          }
        }
        return body
      }

      const fetchFn = options?.fetch ?? globalThis.fetch
      const url = `${nativeBaseUrl}/api/chat`

      const doFetch = async (includeThink: boolean): Promise<Response> => {
        let body: unknown = buildBody(includeThink)
        if (options?.onPayload) {
          const replaced = await options.onPayload(body, model)
          if (replaced !== undefined) body = replaced
        }
        return fetchFn(url, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
          signal: options?.signal,
        })
      }

      let response = await doFetch(meta.supportsThinking)

      // If Ollama rejects the `think` flag (older Ollama or a model whose template doesn't support it), retry without `think`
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

      if (!response.ok) {
        const errText = await response.text().catch(() => "")
        throw new Error(formatOllamaHttpError(response.status, errText, model.id))
      }

      if (!response.body) {
        throw new Error("Ollama returned an empty response body")
      }

      stream.push({ type: "start", partial: output })

      const blocks = output.content
      const getContentIndex = (block: TextContent | ThinkingContent | ToolCall) =>
        blocks.indexOf(block)

      let thinkingBlock: ThinkingContent | null = null
      let textBlock: TextContent | null = null
      let thinkingEnded = false
      let textEnded = false
      let receivedDone = false
      let doneReason = ""
      let emittedToolCalls = 0
      const seenToolCallIds = new Set<string>()

      const closeThinkingIfOpen = () => {
        if (thinkingBlock && !thinkingEnded) {
          thinkingEnded = true
          stream.push({
            type: "thinking_end",
            contentIndex: getContentIndex(thinkingBlock),
            content: thinkingBlock.thinking,
            partial: output,
          })
        }
      }

      const closeTextIfOpen = () => {
        if (textBlock && !textEnded) {
          textEnded = true
          stream.push({
            type: "text_end",
            contentIndex: getContentIndex(textBlock),
            content: textBlock.text,
            partial: output,
          })
        }
      }

      const processChunk = (chunk: OllamaStreamChunk) => {
        if (chunk.error) {
          throw new Error(chunk.error)
        }
        if (chunk.model && chunk.model !== model.id) {
          output.responseModel ||= chunk.model
        }

        const msg = chunk.message
        if (msg) {
          if (typeof msg.thinking === "string" && msg.thinking.length > 0) {
            if (!thinkingBlock) {
              thinkingBlock = { type: "thinking", thinking: "" }
              thinkingEnded = false
              blocks.push(thinkingBlock)
              stream.push({
                type: "thinking_start",
                contentIndex: getContentIndex(thinkingBlock),
                partial: output,
              })
            }
            thinkingBlock.thinking += msg.thinking
            stream.push({
              type: "thinking_delta",
              contentIndex: getContentIndex(thinkingBlock),
              delta: msg.thinking,
              partial: output,
            })
          }

          if (typeof msg.content === "string" && msg.content.length > 0) {
            closeThinkingIfOpen()
            if (!textBlock) {
              textBlock = { type: "text", text: "" }
              textEnded = false
              blocks.push(textBlock)
              stream.push({
                type: "text_start",
                contentIndex: getContentIndex(textBlock),
                partial: output,
              })
            }
            textBlock.text += msg.content
            stream.push({
              type: "text_delta",
              contentIndex: getContentIndex(textBlock),
              delta: msg.content,
              partial: output,
            })
          }

          if (Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0) {
            closeThinkingIfOpen()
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

              const { args, error: argsError } = parseToolArguments(tc.function?.arguments)
              const toolBlock: ToolCall = {
                type: "toolCall",
                id: callId,
                name,
                arguments: args,
                ...(argsError ? { argumentsError: argsError } : {}),
              }
              blocks.push(toolBlock)
              const contentIndex = getContentIndex(toolBlock)
              stream.push({
                type: "toolcall_start",
                contentIndex,
                partial: output,
              })
              stream.push({
                type: "toolcall_delta",
                contentIndex,
                delta: JSON.stringify(args),
                partial: output,
              })
              stream.push({
                type: "toolcall_end",
                contentIndex,
                toolCall: toolBlock,
                partial: output,
              })
            }
          }
        }

        if (chunk.done) {
          receivedDone = true
          doneReason = typeof chunk.done_reason === "string" ? chunk.done_reason : "stop"
          const promptTokens = chunk.prompt_eval_count ?? 0
          const cacheRead = chunk.prompt_eval_cached_count ?? 0
          const inputTokens = Math.max(0, promptTokens - cacheRead)
          const outputTokens = chunk.eval_count ?? 0
          output.usage = {
            input: inputTokens,
            output: outputTokens,
            cacheRead,
            cacheWrite: 0,
            totalTokens: promptTokens + outputTokens,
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
        buffer += decoder.decode(value, { stream: true })
        const lines = buffer.split(/\r?\n/)
        buffer = lines.pop() ?? ""
        for (const line of lines) {
          const trimmed = line.trim()
          if (!trimmed) continue
          const parsed = JSON.parse(trimmed) as OllamaStreamChunk
          processChunk(parsed)
        }
      }

      const tail = (buffer + decoder.decode()).trim()
      if (tail) {
        const parsed = JSON.parse(tail) as OllamaStreamChunk
        processChunk(parsed)
      }

      closeThinkingIfOpen()
      closeTextIfOpen()

      if (options?.signal?.aborted) {
        throw new Error("Request was aborted")
      }

      if (!receivedDone) {
        throw new Error(
          `Ollama stream for "${model.id}" ended unexpectedly before completion. Check if Ollama ran out of memory or restarted.`
        )
      }

      output.rawStopReason = doneReason || "stop"
      if (doneReason === "length") {
        output.stopReason = "length"
      } else if (emittedToolCalls > 0) {
        output.stopReason = "toolUse"
      } else {
        output.stopReason = "stop"
      }

      stream.push({
        type: "done",
        reason: output.stopReason,
        message: output,
      })
      stream.end()
    } catch (error) {
      output.stopReason = options?.signal?.aborted ? "aborted" : "error"
      output.errorMessage = error instanceof Error ? error.message : String(error)
      stream.push({
        type: "error",
        reason: output.stopReason,
        error: output,
      })
      stream.end()
    }
  })()

  return stream
}

function formatOllamaHttpError(status: number, rawBody: string, modelId: string): string {
  let detail = rawBody.trim()
  try {
    const parsed = JSON.parse(rawBody) as { error?: string }
    if (typeof parsed.error === "string" && parsed.error.trim()) {
      detail = parsed.error.trim()
    }
  } catch {
    // keep raw text
  }
  if (detail.toLowerCase().includes("does not support tools")) {
    return `Ollama model "${modelId}" does not support tool calling. Switch to Chat mode or pick a tool-capable Ollama model (e.g. qwen3, qwen3.5, llama3.1).`
  }
  return detail ? `Ollama error (${status}): ${detail}` : `Ollama request failed with HTTP ${status}`
}
