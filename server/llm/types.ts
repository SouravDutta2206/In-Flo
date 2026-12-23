import type {
  Api,
  AssistantMessage,
  Message,
  ModelThinkingLevel,
  ToolCall,
  UsageCost,
} from "@/shared/contracts/llm-transcript"
export type {
  Api,
  ModelThinkingLevel,
  UsageCost,
  Usage,
  JsonValue,
  JsonObject,
  TextContent,
  ThinkingContent,
  ImageContent,
  ToolCall,
  ToolDeclaration,
  Tool,
  ToolStateChanges,
  SystemMessage,
  UserMessage,
  StopReason,
  AssistantMessage,
  ToolResultMessage,
  Message,
} from "@/shared/contracts/llm-transcript"

export type CacheRetention = "none" | "short" | "long"
export type Transport = "sse" | "websocket" | "websocket-cached" | "auto"
export type ThinkingBudgets = Partial<Record<"minimal" | "low" | "medium" | "high", number>>
export interface ClientIdentity {
  userAgent?: "short" | "detailed" | { custom: string }
  version?: string
  attribution?: { name: string; url: string; categories?: string[] } | null
}
export interface ModelCompat {
  supportsStrictMode?: boolean
  supportsStore?: boolean
  supportsDeveloperRole?: boolean
  supportsCacheControlOnTools?: boolean
  supportsLongCacheRetention?: boolean
  promptCacheKeyMode?: "auto" | "enabled" | "disabled"
  supportsMidConvoSystemMessages?: boolean
}
export interface Model<A extends Api = Api> {
  id: string
  name: string
  api: A
  provider: string
  baseUrl: string
  input: ("text" | "image")[]
  cost: Omit<UsageCost, "total" | "totalFromProvider">
  headers?: Record<string, string>
  reasoning: boolean
  thinkingLevelMap?: Partial<Record<ModelThinkingLevel, string | null>>
  contextWindow: number
  maxTokens: number
  compat?: ModelCompat
}
export interface SimpleStreamOptions {
  signal?: AbortSignal
  apiKey?: string
  fetch?: typeof globalThis.fetch
  env?: Record<string, string>
  headers?: Record<string, string | null>
  identity?: ClientIdentity
  timeoutMs?: number
  maxRetries?: number
  maxRetryDelayMs?: number
  onPrefixHash?: (hash: string) => void
  onPayload?: (payload: unknown, model: Model) => unknown
  onResponse?: (
    response: { status: number; headers: Record<string, string> },
    model: Model
  ) => void | Promise<void>
  temperature?: number
  maxTokens?: number
  transport?: Transport
  cacheRetention?: CacheRetention
  sessionId?: string
  disableContinuation?: boolean
  metadata?: Record<string, unknown>
  toolChoice?: "auto" | "none"
  reasoning?: Exclude<ModelThinkingLevel, "off">
  thinkingBudgets?: ThinkingBudgets
}
export interface TranscriptContext {
  messages: Message[]
}
type PartialEvent = { partial: AssistantMessage; contentIndex: number }
export type AssistantMessageEvent =
  | { type: "start"; partial: AssistantMessage }
  | (PartialEvent &
      (
        | { type: "text_start" | "thinking_start" | "toolcall_start" }
        | { type: "text_delta" | "thinking_delta" | "toolcall_delta"; delta: string }
        | { type: "text_end" | "thinking_end"; content: string }
        | { type: "toolcall_end"; toolCall: ToolCall }
      ))
  | { type: "done"; reason: "stop" | "length" | "toolUse" | "deferred"; message: AssistantMessage }
  | { type: "error"; reason: "error" | "aborted"; error: AssistantMessage }
