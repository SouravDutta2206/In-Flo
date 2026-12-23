import {
  createInitialSystemMessage,
  getCurrentSystemMessage,
  getCurrentSystemPrompt,
  toToolDeclaration,
} from "@/server/llm/transcript-utils"
import {
  type Api,
  type AssistantMessage,
  type CacheRetention,
  type ClientIdentity,
  type ImageContent,
  type Message,
  type Model,
  type SimpleStreamOptions,
  type TextContent,
  type ThinkingBudgets,
  type Transport,
} from "@/server/llm/types"
import { runAgentLoop, runAgentLoopContinue } from "@/server/agent/engine/agent-loop"
import type {
  AgentContext,
  AgentEvent,
  AgentEventListener,
  AgentInitialState,
  AgentLoopConfig,
  AgentMessage,
  AgentOptions,
  AgentState,
  AgentTool,
  FinishTurn,
  QueueMode,
  StreamFn,
  ToolExecutionMode,
} from "@/server/agent/engine/types"

function defaultConvertToLlm(messages: AgentMessage[]): Message[] {
  return messages.filter(
    (message): message is Message =>
      message.role === "system" ||
      message.role === "user" ||
      message.role === "assistant" ||
      message.role === "toolResult"
  )
}

const EMPTY_USAGE = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
}

const DEFAULT_MODEL: Model<Api> = {
  id: "unknown",
  name: "unknown",
  api: "openai-completions",
  provider: "unknown",
  baseUrl: "",
  reasoning: false,
  input: [],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 0,
  maxTokens: 0,
}

interface MutableAgentState extends AgentState {
  isStreaming: boolean
  streamingMessage?: AgentMessage
  pendingToolCalls: Set<string>
  errorMessage?: string
}

function createMutableAgentState(initialState?: AgentInitialState): MutableAgentState {
  let tools: AgentTool[] = initialState?.tools?.slice() ?? []
  let messages: AgentMessage[] = initialState?.messages?.slice() ?? []
  const initialMessage = createInitialSystemMessage(initialState?.systemPrompt, tools.map(toToolDeclaration))
  if (messages[0]?.role !== "system" && initialMessage) {
    messages.unshift(initialMessage)
  }

  return {
    get systemPrompt() {
      return getCurrentSystemPrompt(messages as Message[])
    },
    model: initialState?.model ?? DEFAULT_MODEL,
    thinkingLevel: initialState?.thinkingLevel ?? "off",
    get tools() {
      return tools
    },
    set tools(nextTools: AgentTool[]) {
      tools = nextTools.slice()
    },
    get messages() {
      return messages
    },
    set messages(nextMessages: AgentMessage[]) {
      messages = nextMessages.slice()
    },
    isStreaming: false,
    streamingMessage: undefined,
    pendingToolCalls: new Set<string>(),
    errorMessage: undefined,
  }
}

class PendingMessageQueue {
  private messages: AgentMessage[] = []
  mode: QueueMode

  constructor(mode: QueueMode) {
    this.mode = mode
  }

  enqueue(message: AgentMessage): void {
    this.messages.push(message)
  }

  remove(message: AgentMessage): boolean {
    const index = this.messages.indexOf(message)
    if (index === -1) return false
    this.messages.splice(index, 1)
    return true
  }

  hasItems(): boolean {
    return this.messages.length > 0
  }

  drain(): AgentMessage[] {
    if (this.messages.length === 0) return []
    if (this.mode === "all") {
      const drained = this.messages
      this.messages = []
      return drained
    }
    const first = this.messages.shift()
    return first ? [first] : []
  }

  clear(): void {
    this.messages = []
  }
}

interface ActiveRun {
  promise: Promise<void>
  resolve: () => void
  abortController: AbortController
}

/**
 * Stateful Agent wrapper around the low-level agent loop with first-class
 * `cacheRetention`, mid-turn steering, and tool gating.
 */
export class Agent {
  private _state: MutableAgentState
  private listeners = new Set<AgentEventListener>()
  private steeringQueue: PendingMessageQueue
  private convertToLlm: (messages: AgentMessage[]) => Message[] | Promise<Message[]>
  private transformContext?: AgentLoopConfig["transformContext"]
  private streamFunction: StreamFn
  private getApiKey?: AgentLoopConfig["getApiKey"]
  private onPayload?: SimpleStreamOptions["onPayload"]
  private beforeToolCall?: AgentLoopConfig["beforeToolCall"]
  private afterToolCall?: AgentLoopConfig["afterToolCall"]
  private finishTurn?: FinishTurn
  private prepareNextTurnWithContext?: AgentOptions["prepareNextTurnWithContext"]
  private activeRun?: ActiveRun

  sessionId?: string
  cacheRetention?: CacheRetention
  thinkingBudgets?: ThinkingBudgets
  transport: Transport
  toolExecution: ToolExecutionMode
  identity?: ClientIdentity

  constructor(options: AgentOptions) {
    this._state = createMutableAgentState(options.initialState)
    this.convertToLlm = options.convertToLlm ?? defaultConvertToLlm
    this.transformContext = options.transformContext
    this.streamFunction = options.streamFn
    this.getApiKey = options.getApiKey
    this.onPayload = options.onPayload
    this.beforeToolCall = options.beforeToolCall
    this.afterToolCall = options.afterToolCall
    this.finishTurn = options.finishTurn
    this.prepareNextTurnWithContext = options.prepareNextTurnWithContext
    this.steeringQueue = new PendingMessageQueue(options.steeringMode ?? "one-at-a-time")
    this.sessionId = options.sessionId
    this.cacheRetention = options.cacheRetention
    this.thinkingBudgets = options.thinkingBudgets
    this.transport = options.transport ?? "auto"
    this.toolExecution = options.toolExecution ?? "parallel"
    this.identity = options.identity
  }

  subscribe(listener: AgentEventListener): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  get state(): AgentState {
    return this._state
  }

  set steeringMode(mode: QueueMode) {
    this.steeringQueue.mode = mode
  }

  get steeringMode(): QueueMode {
    return this.steeringQueue.mode
  }

  steer(message: AgentMessage): void {
    this.steeringQueue.enqueue(message)
  }

  removeSteer(message: AgentMessage): boolean {
    return this.steeringQueue.remove(message)
  }

  clearSteeringQueue(): void {
    this.steeringQueue.clear()
  }

  hasQueuedMessages(): boolean {
    return this.steeringQueue.hasItems()
  }

  get signal(): AbortSignal | undefined {
    return this.activeRun?.abortController.signal
  }

  abort(): void {
    this.activeRun?.abortController.abort()
  }

  waitForIdle(): Promise<void> {
    return this.activeRun?.promise ?? Promise.resolve()
  }

  replaceMessages(messages: AgentMessage[]): void {
    if (this.activeRun) throw new Error("Cannot replace messages during a run")
    this._state.messages = messages.slice()
    this._state.errorMessage = undefined
  }

  reset(): void {
    if (this.activeRun) {
      throw new Error("Agent is already processing. Wait for completion before resetting.")
    }
    const baseline = getCurrentSystemMessage(this._state.messages as Message[])
    this._state.messages = baseline ? [baseline] : []
    this._state.isStreaming = false
    this._state.streamingMessage = undefined
    this._state.pendingToolCalls.clear()
    this._state.errorMessage = undefined
    this.clearSteeringQueue()
  }

  async prompt(input: string | AgentMessage | AgentMessage[], images?: ImageContent[]): Promise<void> {
    if (this.activeRun) {
      throw new Error(
        "Agent is already processing a prompt. Use steer() to queue messages, or wait for completion."
      )
    }
    const messages = this.normalizePromptInput(input, images)
    await this.runPromptMessages(messages)
  }

  async continue(): Promise<void> {
    if (this.activeRun) {
      throw new Error("Agent is already processing. Wait for completion before continuing.")
    }
    const lastMessage = this._state.messages[this._state.messages.length - 1]
    if (!lastMessage || this._state.messages.every((message) => message.role === "system")) {
      throw new Error("No messages to continue from")
    }
    if (lastMessage.role === "assistant") {
      const queuedSteering = this.steeringQueue.drain()
      if (queuedSteering.length > 0) {
        await this.runPromptMessages(queuedSteering, { skipInitialSteeringPoll: true })
        return
      }
      throw new Error("Cannot continue from message role: assistant")
    }
    await this.runContinuation()
  }

  private normalizePromptInput(
    input: string | AgentMessage | AgentMessage[],
    images?: ImageContent[]
  ): AgentMessage[] {
    if (Array.isArray(input)) return input
    if (typeof input !== "string") return [input]
    const content: (TextContent | ImageContent)[] = [{ type: "text", text: input }]
    if (images && images.length > 0) {
      content.push(...images)
    }
    return [{ role: "user", content, timestamp: Date.now() }]
  }

  private async runPromptMessages(
    messages: AgentMessage[],
    options: { skipInitialSteeringPoll?: boolean } = {}
  ): Promise<void> {
    await this.runWithLifecycle(async (signal) => {
      await runAgentLoop(
        messages,
        this.createContextSnapshot(),
        this.createLoopConfig(options),
        (event) => this.processEvents(event),
        signal,
        this.streamFunction
      )
    })
  }

  private async runContinuation(): Promise<void> {
    await this.runWithLifecycle(async (signal) => {
      await runAgentLoopContinue(
        this.createContextSnapshot(),
        this.createLoopConfig(),
        (event) => this.processEvents(event),
        signal,
        this.streamFunction
      )
    })
  }

  private createContextSnapshot(): AgentContext {
    return {
      messages: this._state.messages.slice(),
      tools: this._state.tools.slice(),
    }
  }

  private createLoopConfig(options: { skipInitialSteeringPoll?: boolean } = {}): AgentLoopConfig {
    let skipInitialSteeringPoll = options.skipInitialSteeringPoll === true
    return {
      model: this._state.model,
      reasoning: this._state.thinkingLevel === "off" ? undefined : this._state.thinkingLevel,
      sessionId: this.sessionId,
      cacheRetention: this.cacheRetention,
      onPayload: this.onPayload,
      transport: this.transport,
      thinkingBudgets: this.thinkingBudgets,
      identity: this.identity,
      toolExecution: this.toolExecution,
      beforeToolCall: this.beforeToolCall,
      afterToolCall: this.afterToolCall,
      finishTurn: this.finishTurn,
      prepareNextTurn: this.prepareNextTurnWithContext
        ? async (context) => {
            const update = await this.prepareNextTurnWithContext!(context, this.signal)
            if (update?.context) this._state.messages = update.context.messages.slice()
            return update
          }
        : undefined,
      convertToLlm: this.convertToLlm,
      transformContext: this.transformContext,
      getApiKey: this.getApiKey,
      getSteeringMessages: async () => {
        if (skipInitialSteeringPoll) {
          skipInitialSteeringPoll = false
          return []
        }
        return this.steeringQueue.drain()
      },
    }
  }

  private async runWithLifecycle(executor: (signal: AbortSignal) => Promise<void>): Promise<void> {
    if (this.activeRun) {
      throw new Error("Agent is already processing.")
    }
    const abortController = new AbortController()
    let resolvePromise: () => void = () => {}
    const promise = new Promise<void>((resolve) => {
      resolvePromise = resolve
    })
    this.activeRun = { promise, resolve: resolvePromise, abortController }
    this._state.isStreaming = true
    this._state.streamingMessage = undefined
    this._state.errorMessage = undefined

    try {
      await executor(abortController.signal)
    } catch (error) {
      await this.handleRunFailure(error, abortController.signal.aborted)
    } finally {
      this.finishRun()
    }
  }

  private async handleRunFailure(error: unknown, aborted: boolean): Promise<void> {
    const failureMessage: AssistantMessage = {
      role: "assistant",
      content: [{ type: "text", text: "" }],
      api: this._state.model.api,
      provider: this._state.model.provider,
      model: this._state.model.id,
      usage: EMPTY_USAGE,
      stopReason: aborted ? "aborted" : "error",
      errorMessage: error instanceof Error ? error.message : String(error),
      timestamp: Date.now(),
    }
    await this.processEvents({ type: "message_start", message: failureMessage })
    await this.processEvents({ type: "message_end", message: failureMessage })
    await this.processEvents({ type: "turn_end", message: failureMessage, toolResults: [] })
    await this.processEvents({ type: "agent_end", messages: [failureMessage] })
  }

  private finishRun(): void {
    this._state.isStreaming = false
    this._state.streamingMessage = undefined
    this._state.pendingToolCalls.clear()
    this.activeRun?.resolve()
    this.activeRun = undefined
  }

  private async processEvents(event: AgentEvent): Promise<void> {
    switch (event.type) {
      case "message_start":
      case "message_update":
        this._state.streamingMessage = event.message
        break
      case "message_end":
        this._state.streamingMessage = undefined
        this._state.messages.push(event.message)
        break
      case "tool_execution_start":
        this._state.pendingToolCalls.add(event.toolCallId)
        break
      case "tool_execution_end":
        this._state.pendingToolCalls.delete(event.toolCallId)
        break
      case "turn_end":
        if (event.message.role === "assistant") {
          if (event.message.stopReason === "error") {
            this._state.errorMessage = event.message.errorMessage || "Model request failed"
          } else if (event.message.stopReason === "aborted") {
            this._state.errorMessage = event.message.errorMessage || "Request aborted"
          } else if (event.message.errorMessage) {
            this._state.errorMessage = event.message.errorMessage
          }
        }
        break
      case "agent_end":
        this._state.streamingMessage = undefined
        break
    }

    const signal = this.activeRun?.abortController.signal
    if (!signal) {
      throw new Error("Agent listener invoked outside active run")
    }
    for (const listener of this.listeners) {
      await listener(event, signal)
    }
  }
}
