import type {
  Api,
  AssistantMessage,
  AssistantMessageEvent,
  AssistantMessageEventStream,
  CacheRetention,
  ClientIdentity,
  ImageContent,
  JsonValue,
  Message,
  Model,
  SimpleStreamOptions,
  TextContent,
  ThinkingBudgets,
  Tool,
  ToolResultMessage,
  TranscriptContext,
  Transport,
  Usage,
} from "@earendil-works/pi-ai"
import type { Static, TSchema } from "typebox"

/**
 * Stream function used by the agent loop.
 *
 * The loop passes a normalized transcript (`TranscriptContext`): the system prompt
 * and tool declarations are carried by the transcript's system messages.
 */
export type StreamFn = (
  model: Model<Api>,
  context: TranscriptContext,
  options?: SimpleStreamOptions
) => AssistantMessageEventStream | Promise<AssistantMessageEventStream>

export type ToolExecutionMode = "sequential" | "parallel"
export type QueueMode = "all" | "one-at-a-time"

export type AgentToolCall = Extract<
  AssistantMessage["content"][number],
  { type: "toolCall" }
>

export interface BeforeToolCallResult {
  block?: boolean
  reason?: string
  terminate?: boolean
}

export interface AfterToolCallResult {
  content?: (TextContent | ImageContent)[]
  details?: unknown
  structuredContent?: JsonValue
  isError?: boolean
  usage?: Usage
  terminate?: boolean
}

export interface BeforeToolCallContext {
  assistantMessage: AssistantMessage
  toolCall: AgentToolCall
  args: unknown
  context: AgentContext
}

export interface AfterToolCallContext {
  assistantMessage: AssistantMessage
  toolCall: AgentToolCall
  args: unknown
  result: AgentToolResult<any>
  isError: boolean
  context: AgentContext
}

export interface AgentTurnContext {
  message: AssistantMessage
  toolResults: ToolResultMessage[]
  context: AgentContext
  newMessages: AgentMessage[]
}

export type AgentTurnDecision = { action: "continue" } | { action: "end" }

export type FinishTurn = (
  turn: AgentTurnContext,
  signal?: AbortSignal
) => AgentTurnDecision | void | Promise<AgentTurnDecision | undefined> | Promise<void>

export interface AgentLoopTurnUpdate {
  context?: AgentContext
  messages?: AgentMessage[]
  model?: Model<any>
  thinkingLevel?: ThinkingLevel
}

export interface PrepareRequestContext {
  context: AgentContext
  model: Model<any>
  thinkingLevel: ThinkingLevel
}

export type AgentRequestUpdate = Omit<AgentLoopTurnUpdate, "messages">

export type PrepareRequest = (
  request: PrepareRequestContext,
  signal?: AbortSignal
) => AgentRequestUpdate | void | Promise<AgentRequestUpdate | undefined> | Promise<void>

export interface PrepareNextTurnContext extends AgentTurnContext {}

export interface AgentLoopConfig extends SimpleStreamOptions {
  model: Model<any>
  convertToLlm: (messages: AgentMessage[]) => Message[] | Promise<Message[]>
  transformContext?: (
    messages: AgentMessage[],
    signal?: AbortSignal
  ) => Promise<AgentMessage[]>
  getApiKey?: (provider: string) => Promise<string | undefined> | string | undefined
  finishTurn?: FinishTurn
  prepareRequest?: PrepareRequest
  prepareNextTurn?: (
    context: PrepareNextTurnContext
  ) => AgentLoopTurnUpdate | undefined | Promise<AgentLoopTurnUpdate | undefined>
  getSteeringMessages?: () => Promise<AgentMessage[]>
  getFollowUpMessages?: () => Promise<AgentMessage[]>
  toolExecution?: ToolExecutionMode
  beforeToolCall?: (
    context: BeforeToolCallContext,
    signal?: AbortSignal
  ) => Promise<BeforeToolCallResult | undefined>
  afterToolCall?: (
    context: AfterToolCallContext,
    signal?: AbortSignal
  ) => Promise<AfterToolCallResult | undefined>
}

export type ThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max"

export interface CustomAgentMessages {}

export type AgentMessage = Message | CustomAgentMessages[keyof CustomAgentMessages]

export interface AgentState {
  readonly systemPrompt: string
  model: Model<any>
  thinkingLevel: ThinkingLevel
  set tools(tools: AgentTool<any>[])
  get tools(): AgentTool<any>[]
  set messages(messages: AgentMessage[])
  get messages(): AgentMessage[]
  readonly isStreaming: boolean
  readonly streamingMessage?: AgentMessage
  readonly pendingToolCalls: ReadonlySet<string>
  readonly errorMessage?: string
}

export interface AgentToolResult<T = JsonValue | undefined> {
  content: (TextContent | ImageContent)[]
  details: T
  structuredContent?: JsonValue
  usage?: Usage
  isError?: boolean
  terminate?: boolean
}

export interface AgentToolCallOutcome {
  toolCall: AgentToolCall
  result: AgentToolResult<any>
  isError: boolean
  durationMs?: number
}

export type AgentToolUpdateCallback<T = any> = (partialResult: AgentToolResult<T>) => void

type IsAny<T> = boolean extends (T extends never ? true : false) ? true : false

export type AgentToolParams<TParameters> = IsAny<TParameters> extends true
  ? any
  : TParameters extends TSchema
    ? Static<TParameters>
    : unknown

export interface AgentTool<TParameters extends object = object, TDetails = any>
  extends Tool<TParameters> {
  label: string
  prepareArguments?: (args: unknown) => AgentToolParams<TParameters>
  outputSchema?: object
  execute: (
    toolCallId: string,
    params: AgentToolParams<TParameters>,
    signal?: AbortSignal,
    onUpdate?: AgentToolUpdateCallback<TDetails>
  ) => Promise<AgentToolResult<TDetails>>
  replay?: "never" | "safe"
  executionMode?: ToolExecutionMode
}

export interface AgentContext {
  messages: AgentMessage[]
  tools?: AgentTool<any>[]
}

export type AgentEvent =
  | { type: "agent_start" }
  | { type: "agent_end"; messages: AgentMessage[] }
  | { type: "turn_start" }
  | { type: "turn_end"; message: AgentMessage; toolResults: ToolResultMessage[] }
  | { type: "message_start"; message: AgentMessage }
  | {
      type: "message_update"
      message: AgentMessage
      assistantMessageEvent: AssistantMessageEvent
    }
  | { type: "message_end"; message: AgentMessage }
  | { type: "tool_execution_start"; toolCallId: string; toolName: string; args: any }
  | {
      type: "tool_execution_update"
      toolCallId: string
      toolName: string
      args: any
      partialResult: any
    }
  | {
      type: "tool_execution_end"
      toolCallId: string
      toolName: string
      result: any
      isError: boolean
      durationMs?: number
    }

export type AgentEventListener = (
  event: AgentEvent,
  signal: AbortSignal
) => void | Promise<void>

export interface AgentInitialState {
  systemPrompt?: string
  model?: Model<any>
  thinkingLevel?: ThinkingLevel
  tools?: AgentTool<any>[]
  messages?: AgentMessage[]
}

export interface AgentOptions {
  initialState?: AgentInitialState
  convertToLlm?: (messages: AgentMessage[]) => Message[] | Promise<Message[]>
  transformContext?: (
    messages: AgentMessage[],
    signal?: AbortSignal
  ) => Promise<AgentMessage[]>
  streamFn: StreamFn
  getApiKey?: (provider: string) => Promise<string | undefined> | string | undefined
  onPayload?: SimpleStreamOptions["onPayload"]
  onResponse?: SimpleStreamOptions["onResponse"]
  onProviderStreamEvent?: SimpleStreamOptions["onProviderStreamEvent"]
  beforeToolCall?: AgentLoopConfig["beforeToolCall"]
  afterToolCall?: AgentLoopConfig["afterToolCall"]
  finishTurn?: FinishTurn
  prepareRequest?: PrepareRequest
  prepareNextTurn?: (
    signal?: AbortSignal
  ) => AgentLoopTurnUpdate | undefined | Promise<AgentLoopTurnUpdate | undefined>
  prepareNextTurnWithContext?: (
    context: PrepareNextTurnContext,
    signal?: AbortSignal
  ) => AgentLoopTurnUpdate | undefined | Promise<AgentLoopTurnUpdate | undefined>
  steeringMode?: QueueMode
  followUpMode?: QueueMode
  sessionId?: string
  cacheRetention?: CacheRetention
  thinkingBudgets?: ThinkingBudgets
  transport?: Transport
  maxRetryDelayMs?: number
  toolExecution?: ToolExecutionMode
  identity?: ClientIdentity
}
