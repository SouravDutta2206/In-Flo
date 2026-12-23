export type Api = string
export type ModelThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max"
export interface UsageCost {
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  total: number
  totalFromProvider?: boolean
}
export interface Usage {
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  cacheWrite1h?: number
  reasoning?: number
  imageOutput?: number
  totalTokens: number
  cost: UsageCost
}
export type JsonValue = null | boolean | number | string | readonly JsonValue[] | JsonObject
export interface JsonObject {
  [key: string]: JsonValue
}
export interface TextContent {
  type: "text"
  text: string
  textSignature?: string
}
export interface ThinkingContent {
  type: "thinking"
  thinking: string
  thinkingSignature?: string
  redacted?: boolean
}
export interface ImageContent {
  type: "image"
  data: string
  mimeType: string
}
export interface ToolCall {
  type: "toolCall"
  id: string
  name: string
  arguments: JsonObject
  thoughtSignature?: string
  namespace?: string
  argumentsError?: string
}
export interface ToolDeclaration<P extends object = object> {
  name: string
  description: string
  parameters: P
  constrainedSampling?:
    | false
    | { type: "json_schema"; strict: "prefer" | "require" }
    | { type: "grammar"; variants: { openai_lark?: string } }
}
export type Tool<P extends object = object> = ToolDeclaration<P>
export interface ToolStateChanges {
  toolsAdded: Tool[]
  toolsRemoved: { name: string }[]
}
export interface SystemMessage extends Partial<ToolStateChanges> {
  role: "system"
  content: string | TextContent[]
  sections?: Record<string, string | null>
  timestamp: number
}
export interface UserMessage {
  role: "user"
  content: string | (TextContent | ImageContent)[]
  timestamp: number
}
export type StopReason = "pending" | "stop" | "length" | "toolUse" | "error" | "aborted" | "deferred"
export interface AssistantMessage {
  role: "assistant"
  content: (TextContent | ThinkingContent | ToolCall)[]
  api: Api
  provider: string
  model: string
  responseModel?: string
  responseId?: string
  providerThinkingLevel?: string
  thinkingLevel?: ModelThinkingLevel
  usage: Usage
  stopReason: StopReason
  errorMessage?: string
  rawStopReason?: string
  endTurn?: boolean
  timestamp: number
  durationMs?: number
}
export interface ToolResultMessage<D = JsonValue> {
  role: "toolResult"
  toolCallId: string
  toolName: string
  content: (TextContent | ImageContent)[]
  details?: D
  usage?: Usage
  isError: boolean
  timestamp: number
  durationMs?: number
}
export type Message = SystemMessage | UserMessage | AssistantMessage | ToolResultMessage
