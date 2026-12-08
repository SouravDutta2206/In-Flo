import {
  EventStream,
  PI_ATTRIBUTION,
  getCurrentTools,
  getToolStateChanges,
  mergeClientIdentity,
  normalizeContext,
  toToolDeclaration,
  validateToolArguments,
  type AssistantMessage,
  type ClientIdentity,
  type Message,
  type SystemMessage,
  type ToolResultMessage,
  type ToolStateChanges,
} from "@earendil-works/pi-ai"
import type {
  AgentContext,
  AgentEvent,
  AgentLoopConfig,
  AgentMessage,
  AgentTool,
  AgentToolCall,
  AgentToolCallOutcome,
  AgentToolResult,
  AgentTurnContext,
  StreamFn,
} from "./types"

export const DEFAULT_AGENT_IDENTITY: ClientIdentity = {
  attribution: PI_ATTRIBUTION,
}

export type AgentEventEmit = (event: AgentEvent) => void | Promise<void>

function createAgentStream(): EventStream<AgentEvent, AgentMessage[]> {
  return new EventStream<AgentEvent, AgentMessage[]>(
    (event) => event.type === "agent_end",
    (event) => (event.type === "agent_end" ? event.messages : [])
  )
}

/**
 * Start an agent loop with new prompt messages and return an async EventStream.
 */
export function agentLoop(
  prompts: AgentMessage[],
  context: AgentContext,
  config: AgentLoopConfig,
  signal: AbortSignal | undefined,
  streamFn: StreamFn
): EventStream<AgentEvent, AgentMessage[]> {
  const stream = createAgentStream()
  void runAgentLoop(
    prompts,
    context,
    config,
    async (event) => {
      stream.push(event)
    },
    signal,
    streamFn
  ).then((messages) => {
    stream.end(messages)
  })
  return stream
}

/**
 * Continue an agent loop from the current context without adding a new message.
 */
export function agentLoopContinue(
  context: AgentContext,
  config: AgentLoopConfig,
  signal: AbortSignal | undefined,
  streamFn: StreamFn
): EventStream<AgentEvent, AgentMessage[]> {
  if (context.messages.length === 0) {
    throw new Error("Cannot continue: no messages in context")
  }
  if (context.messages[context.messages.length - 1].role === "assistant") {
    throw new Error("Cannot continue from message role: assistant")
  }
  const stream = createAgentStream()
  void runAgentLoopContinue(
    context,
    config,
    async (event) => {
      stream.push(event)
    },
    signal,
    streamFn
  ).then((messages) => {
    stream.end(messages)
  })
  return stream
}

export async function runAgentLoop(
  prompts: AgentMessage[],
  context: AgentContext,
  config: AgentLoopConfig,
  emit: AgentEventEmit,
  signal: AbortSignal | undefined,
  streamFn: StreamFn
): Promise<AgentMessage[]> {
  const initialMessages = declareToolChanges(context, prompts)
  const newMessages = [...initialMessages]
  const currentContext: AgentContext = {
    ...context,
    messages: [...context.messages, ...initialMessages],
  }
  await emit({ type: "agent_start" })
  await emit({ type: "turn_start" })
  for (const message of initialMessages) {
    await emit({ type: "message_start", message })
    await emit({ type: "message_end", message })
  }
  await runLoop(currentContext, newMessages, config, signal, emit, streamFn)
  return newMessages
}

export async function runAgentLoopContinue(
  context: AgentContext,
  config: AgentLoopConfig,
  emit: AgentEventEmit,
  signal: AbortSignal | undefined,
  streamFn: StreamFn
): Promise<AgentMessage[]> {
  if (context.messages.length === 0) {
    throw new Error("Cannot continue: no messages in context")
  }
  if (context.messages[context.messages.length - 1].role === "assistant") {
    throw new Error("Cannot continue from message role: assistant")
  }
  const newMessages: AgentMessage[] = []
  const currentContext: AgentContext = { ...context, messages: [...context.messages] }
  await emit({ type: "agent_start" })
  await emit({ type: "turn_start" })
  await runLoop(currentContext, newMessages, config, signal, emit, streamFn)
  return newMessages
}

async function runLoop(
  initialContext: AgentContext,
  newMessages: AgentMessage[],
  initialConfig: AgentLoopConfig,
  signal: AbortSignal | undefined,
  emit: AgentEventEmit,
  streamFunction: StreamFn
): Promise<void> {
  let currentContext = initialContext
  let config = initialConfig
  let lastCompletedTurn: AgentTurnContext | undefined
  let explicitContinuation = false

  let pendingMessages = (await config.getSteeringMessages?.()) || []

  while (true) {
    let hasMoreToolCalls = true

    while (hasMoreToolCalls || pendingMessages.length > 0) {
      let preparedMessages: AgentMessage[] = []

      if (lastCompletedTurn) {
        const nextTurnSnapshot = await config.prepareNextTurn?.(lastCompletedTurn)
        if (nextTurnSnapshot) {
          currentContext = nextTurnSnapshot.context ?? currentContext
          preparedMessages = nextTurnSnapshot.messages ?? []
          config = {
            ...config,
            model: nextTurnSnapshot.model ?? config.model,
            reasoning:
              nextTurnSnapshot.thinkingLevel === undefined
                ? config.reasoning
                : nextTurnSnapshot.thinkingLevel === "off"
                  ? undefined
                  : nextTurnSnapshot.thinkingLevel,
          }
        }
        if (pendingMessages.length === 0) {
          pendingMessages = (await config.getSteeringMessages?.()) || []
        }
        await emit({ type: "turn_start" })
      }

      for (const message of declareToolChanges(currentContext, [
        ...preparedMessages,
        ...pendingMessages,
      ])) {
        await emit({ type: "message_start", message })
        await emit({ type: "message_end", message })
        currentContext.messages.push(message)
        newMessages.push(message)
      }
      pendingMessages = []

      const requestUpdate = await config.prepareRequest?.(
        {
          context: currentContext,
          model: config.model,
          thinkingLevel: config.reasoning ?? "off",
        },
        signal
      )
      if (requestUpdate) {
        currentContext = requestUpdate.context ?? currentContext
        config = {
          ...config,
          model: requestUpdate.model ?? config.model,
          reasoning:
            requestUpdate.thinkingLevel === undefined
              ? config.reasoning
              : requestUpdate.thinkingLevel === "off"
                ? undefined
                : requestUpdate.thinkingLevel,
        }
      }

      const message = await streamAssistantResponse(
        currentContext,
        config,
        signal,
        emit,
        streamFunction
      )
      newMessages.push(message)

      if (message.stopReason === "error" || message.stopReason === "aborted") {
        lastCompletedTurn = {
          message,
          toolResults: [],
          context: currentContext,
          newMessages,
        }
        await config.finishTurn?.(lastCompletedTurn, signal)
        await emit({ type: "turn_end", message, toolResults: [] })
        await emit({ type: "agent_end", messages: newMessages })
        return
      }

      const toolCalls = message.content.filter(
        (c): c is AgentToolCall => c.type === "toolCall"
      )
      const toolResults: ToolResultMessage[] = []
      hasMoreToolCalls = false

      if (toolCalls.length > 0) {
        const executedToolBatch =
          message.stopReason === "length"
            ? await failToolCallsFromTruncatedMessage(toolCalls, emit)
            : await executeToolCalls(currentContext, message, config, signal, emit)

        toolResults.push(...executedToolBatch.messages)
        hasMoreToolCalls = !executedToolBatch.terminate
        for (const result of toolResults) {
          currentContext.messages.push(result)
          newMessages.push(result)
        }
      }

      lastCompletedTurn = {
        message,
        toolResults,
        context: currentContext,
        newMessages,
      }

      const decision = await config.finishTurn?.(lastCompletedTurn, signal)
      await emit({ type: "turn_end", message, toolResults })

      if (decision?.action === "end") {
        await emit({ type: "agent_end", messages: newMessages })
        return
      }

      explicitContinuation = decision?.action === "continue"
      pendingMessages = (await config.getSteeringMessages?.()) || []
      if (hasMoreToolCalls || pendingMessages.length > 0) {
        explicitContinuation = false
      }
    }

    const followUpMessages = (await config.getFollowUpMessages?.()) || []
    if (followUpMessages.length > 0) {
      explicitContinuation = false
      pendingMessages = followUpMessages
      continue
    }

    if (explicitContinuation) {
      explicitContinuation = false
      continue
    }

    break
  }

  await emit({ type: "agent_end", messages: newMessages })
}

const NO_TOOL_CHANGES: ToolStateChanges = { toolsAdded: [], toolsRemoved: [] }

function withToolChanges(
  message: SystemMessage,
  changes: ToolStateChanges
): SystemMessage {
  const { toolsAdded: _added, toolsRemoved: _removed, ...rest } = message
  return {
    ...rest,
    ...(changes.toolsAdded.length > 0 ? { toolsAdded: changes.toolsAdded } : {}),
    ...(changes.toolsRemoved.length > 0 ? { toolsRemoved: changes.toolsRemoved } : {}),
  }
}

/**
 * Keep the transcript's declared tool set synchronized with `context.tools`
 * via append-only system delta messages so earlier transcript entries are never mutated.
 */
function declareToolChanges(
  context: AgentContext,
  pendingMessages: AgentMessage[]
): AgentMessage[] {
  let systemIndex = -1
  for (let i = pendingMessages.length - 1; i >= 0; i--) {
    if (pendingMessages[i].role === "system") {
      systemIndex = i
      break
    }
  }

  const pending = systemIndex >= 0 ? (pendingMessages[systemIndex] as SystemMessage) : undefined
  const baseline = pending
    ? pendingMessages.map((message, index) =>
        index === systemIndex ? withToolChanges(pending, NO_TOOL_CHANGES) : message
      )
    : pendingMessages

  const changes = getToolStateChanges(
    getCurrentTools([...(context.messages as Message[]), ...(baseline as Message[])]),
    (context.tools ?? []).map(toToolDeclaration)
  )
  const unchanged = changes.toolsAdded.length === 0 && changes.toolsRemoved.length === 0

  if (pending) {
    if (unchanged && !pending.toolsAdded?.length && !pending.toolsRemoved?.length) {
      return pendingMessages
    }
    return baseline.map((message, index) =>
      index === systemIndex ? withToolChanges(pending, changes) : message
    )
  }

  if (unchanged) {
    return pendingMessages
  }

  const update = withToolChanges(
    { role: "system", content: "", timestamp: Date.now() },
    changes
  )
  const insertIndex = pendingMessages.findIndex((message) => message.role !== "system")
  const index = insertIndex === -1 ? pendingMessages.length : insertIndex
  return [...pendingMessages.slice(0, index), update, ...pendingMessages.slice(index)]
}

async function streamAssistantResponse(
  context: AgentContext,
  config: AgentLoopConfig,
  signal: AbortSignal | undefined,
  emit: AgentEventEmit,
  streamFunction: StreamFn
): Promise<AssistantMessage> {
  let messages = context.messages
  if (config.transformContext) {
    messages = await config.transformContext(messages, signal)
  }

  const llmMessages = await config.convertToLlm(messages)
  const llmContext = normalizeContext({ messages: llmMessages })

  const resolvedApiKey =
    (config.getApiKey ? await config.getApiKey(config.model.provider) : undefined) ||
    config.apiKey

  const response = await streamFunction(config.model, llmContext, {
    ...config,
    apiKey: resolvedApiKey,
    identity: mergeClientIdentity(DEFAULT_AGENT_IDENTITY, config.identity),
    signal,
  })

  const result = async (): Promise<AssistantMessage> =>
    Object.assign(await response.result(), {
      thinkingLevel: config.reasoning ?? "off",
    }) as AssistantMessage

  let partialMessage: AssistantMessage | null = null
  let addedPartial = false

  for await (const event of response) {
    switch (event.type) {
      case "start":
        partialMessage = event.partial
        context.messages.push(partialMessage)
        addedPartial = true
        await emit({ type: "message_start", message: { ...partialMessage } })
        break
      case "text_start":
      case "text_delta":
      case "text_end":
      case "thinking_start":
      case "thinking_delta":
      case "thinking_end":
      case "toolcall_start":
      case "toolcall_delta":
      case "toolcall_end":
        if (partialMessage) {
          partialMessage = event.partial
          context.messages[context.messages.length - 1] = partialMessage
          await emit({
            type: "message_update",
            assistantMessageEvent: event,
            message: { ...partialMessage },
          })
        }
        break
      case "done":
      case "error": {
        const finalMessage = await result()
        if (addedPartial) {
          context.messages[context.messages.length - 1] = finalMessage
        } else {
          context.messages.push(finalMessage)
          await emit({ type: "message_start", message: { ...finalMessage } })
        }
        await emit({ type: "message_end", message: finalMessage })
        return finalMessage
      }
    }
  }

  const finalMessage = await result()
  if (addedPartial) {
    context.messages[context.messages.length - 1] = finalMessage
  } else {
    context.messages.push(finalMessage)
    await emit({ type: "message_start", message: { ...finalMessage } })
  }
  await emit({ type: "message_end", message: finalMessage })
  return finalMessage
}

async function failToolCallsFromTruncatedMessage(
  toolCalls: AgentToolCall[],
  emit: AgentEventEmit
): Promise<{ messages: ToolResultMessage[]; terminate: boolean }> {
  const messages: ToolResultMessage[] = []
  for (const toolCall of toolCalls) {
    await emit({
      type: "tool_execution_start",
      toolCallId: toolCall.id,
      toolName: toolCall.name,
      args: toolCall.arguments,
    })
    const finalized: AgentToolCallOutcome = {
      toolCall,
      result: createErrorToolResult(
        `Tool call "${toolCall.name}" was not executed: the response hit the output token limit, so its arguments may be truncated. Re-issue the tool call with complete arguments.`
      ),
      isError: true,
    }
    await emitToolExecutionEnd(finalized, emit)
    const toolResultMessage = createToolResultMessage(finalized)
    await emitToolResultMessage(toolResultMessage, emit)
    messages.push(toolResultMessage)
  }
  return { messages, terminate: false }
}

async function executeToolCalls(
  currentContext: AgentContext,
  assistantMessage: AssistantMessage,
  config: AgentLoopConfig,
  signal: AbortSignal | undefined,
  emit: AgentEventEmit
): Promise<{ messages: ToolResultMessage[]; terminate: boolean }> {
  const toolCalls = assistantMessage.content.filter(
    (c): c is AgentToolCall => c.type === "toolCall"
  )
  const hasSequentialToolCall = toolCalls.some(
    (tc) => currentContext.tools?.find((t) => t.name === tc.name)?.executionMode === "sequential"
  )
  if (config.toolExecution === "sequential" || hasSequentialToolCall) {
    return executeToolCallsSequential(currentContext, assistantMessage, toolCalls, config, signal, emit)
  }
  return executeToolCallsParallel(currentContext, assistantMessage, toolCalls, config, signal, emit)
}

async function executeToolCallsSequential(
  currentContext: AgentContext,
  assistantMessage: AssistantMessage,
  toolCalls: AgentToolCall[],
  config: AgentLoopConfig,
  signal: AbortSignal | undefined,
  emit: AgentEventEmit
): Promise<{ messages: ToolResultMessage[]; terminate: boolean }> {
  const finalizedCalls: AgentToolCallOutcome[] = []
  const messages: ToolResultMessage[] = []

  for (const toolCall of toolCalls) {
    await emit({
      type: "tool_execution_start",
      toolCallId: toolCall.id,
      toolName: toolCall.name,
      args: toolCall.arguments,
    })

    const preparation = await prepareToolCall(
      currentContext,
      assistantMessage,
      toolCall,
      config,
      signal
    )

    let finalized: AgentToolCallOutcome
    if (preparation.kind === "immediate") {
      finalized = {
        toolCall,
        result: preparation.result,
        isError: preparation.isError,
      }
    } else {
      const executed = await executePreparedToolCall(
        preparation,
        signal,
        emitToolExecutionUpdate(toolCall, emit)
      )
      finalized = await finalizeExecutedToolCall(
        currentContext,
        assistantMessage,
        preparation,
        executed,
        config,
        signal
      )
    }

    await emitToolExecutionEnd(finalized, emit)
    const toolResultMessage = createToolResultMessage(finalized)
    await emitToolResultMessage(toolResultMessage, emit)
    finalizedCalls.push(finalized)
    messages.push(toolResultMessage)
  }

  return {
    messages,
    terminate: shouldTerminateToolBatch(finalizedCalls),
  }
}

async function executeToolCallsParallel(
  currentContext: AgentContext,
  assistantMessage: AssistantMessage,
  toolCalls: AgentToolCall[],
  config: AgentLoopConfig,
  signal: AbortSignal | undefined,
  emit: AgentEventEmit
): Promise<{ messages: ToolResultMessage[]; terminate: boolean }> {
  const entries: Array<AgentToolCallOutcome | (() => Promise<AgentToolCallOutcome>)> = []

  for (const toolCall of toolCalls) {
    await emit({
      type: "tool_execution_start",
      toolCallId: toolCall.id,
      toolName: toolCall.name,
      args: toolCall.arguments,
    })

    const preparation = await prepareToolCall(
      currentContext,
      assistantMessage,
      toolCall,
      config,
      signal
    )

    if (preparation.kind === "immediate") {
      const finalized: AgentToolCallOutcome = {
        toolCall,
        result: preparation.result,
        isError: preparation.isError,
      }
      await emitToolExecutionEnd(finalized, emit)
      entries.push(finalized)
      continue
    }

    entries.push(async () => {
      if (signal?.aborted) {
        const finalized: AgentToolCallOutcome = {
          toolCall,
          result: createErrorToolResult("Operation aborted"),
          isError: true,
        }
        await emitToolExecutionEnd(finalized, emit)
        return finalized
      }
      const executed = await executePreparedToolCall(
        preparation,
        signal,
        emitToolExecutionUpdate(toolCall, emit)
      )
      const finalized = await finalizeExecutedToolCall(
        currentContext,
        assistantMessage,
        preparation,
        executed,
        config,
        signal
      )
      await emitToolExecutionEnd(finalized, emit)
      return finalized
    })
  }

  const orderedFinalizedCalls = await Promise.all(
    entries.map((entry) => (typeof entry === "function" ? entry() : Promise.resolve(entry)))
  )

  const messages: ToolResultMessage[] = []
  for (const finalized of orderedFinalizedCalls) {
    const toolResultMessage = createToolResultMessage(finalized)
    await emitToolResultMessage(toolResultMessage, emit)
    messages.push(toolResultMessage)
  }

  return {
    messages,
    terminate: shouldTerminateToolBatch(orderedFinalizedCalls),
  }
}

function shouldTerminateToolBatch(finalizedCalls: AgentToolCallOutcome[]): boolean {
  return (
    finalizedCalls.length > 0 &&
    finalizedCalls.every((finalized) => finalized.result.terminate === true)
  )
}

function prepareToolCallArguments(tool: AgentTool<any>, toolCall: AgentToolCall): AgentToolCall {
  if (!tool.prepareArguments) return toolCall
  const preparedArguments = tool.prepareArguments(toolCall.arguments)
  if (preparedArguments === toolCall.arguments) return toolCall
  return {
    ...toolCall,
    arguments: preparedArguments,
  }
}

type PreparedToolCall =
  | {
      kind: "immediate"
      result: AgentToolResult<any>
      isError: boolean
    }
  | {
      kind: "prepared"
      toolCall: AgentToolCall
      tool: AgentTool<any>
      args: unknown
    }

async function prepareToolCall(
  currentContext: AgentContext,
  assistantMessage: AssistantMessage,
  toolCall: AgentToolCall,
  config: Pick<AgentLoopConfig, "beforeToolCall">,
  signal: AbortSignal | undefined,
  tools: AgentTool<any>[] = currentContext.tools ?? []
): Promise<PreparedToolCall> {
  if (signal?.aborted) {
    return {
      kind: "immediate",
      result: createErrorToolResult("Operation aborted"),
      isError: true,
    }
  }

  const tool = tools.find((t) => t.name === toolCall.name)
  if (!tool) {
    return {
      kind: "immediate",
      result: createErrorToolResult(`Tool ${toolCall.name} not found`),
      isError: true,
    }
  }

  try {
    const preparedToolCall = prepareToolCallArguments(tool, toolCall)
    const validatedArgs = validateToolArguments(tool, preparedToolCall)

    if (config.beforeToolCall) {
      const beforeResult = await config.beforeToolCall(
        {
          assistantMessage,
          toolCall,
          args: validatedArgs,
          context: currentContext,
        },
        signal
      )
      if (signal?.aborted) {
        return {
          kind: "immediate",
          result: createErrorToolResult("Operation aborted"),
          isError: true,
        }
      }
      if (beforeResult?.block) {
        const result = createErrorToolResult(
          beforeResult.reason || "Tool execution was blocked"
        )
        if (beforeResult.terminate === true) {
          result.terminate = true
        }
        return {
          kind: "immediate",
          result,
          isError: true,
        }
      }
    }

    return {
      kind: "prepared",
      toolCall,
      tool,
      args: validatedArgs,
    }
  } catch (error) {
    return {
      kind: "immediate",
      result: createErrorToolResult(error instanceof Error ? error.message : String(error)),
      isError: true,
    }
  }
}

function emitToolExecutionUpdate(toolCall: AgentToolCall, emit: AgentEventEmit) {
  return (partialResult: AgentToolResult<any>) =>
    emit({
      type: "tool_execution_update",
      toolCallId: toolCall.id,
      toolName: toolCall.name,
      args: toolCall.arguments,
      partialResult,
    })
}

export async function runToolCall(
  toolCall: AgentToolCall,
  options: Pick<AgentLoopConfig, "beforeToolCall" | "afterToolCall"> & {
    assistantMessage: AssistantMessage
    context: AgentContext
    tools?: AgentTool<any>[]
    signal?: AbortSignal
    onUpdate?: (partialResult: AgentToolResult<any>) => void | Promise<void>
  }
): Promise<AgentToolCallOutcome> {
  const { assistantMessage, context, signal } = options
  const preparation = await prepareToolCall(
    context,
    assistantMessage,
    toolCall,
    options,
    signal,
    options.tools
  )
  if (preparation.kind === "immediate") {
    return { toolCall, result: preparation.result, isError: preparation.isError }
  }
  const executed = await executePreparedToolCall(
    preparation,
    signal,
    options.onUpdate ?? (() => {})
  )
  return finalizeExecutedToolCall(context, assistantMessage, preparation, executed, options, signal)
}

async function executePreparedToolCall(
  prepared: Extract<PreparedToolCall, { kind: "prepared" }>,
  signal: AbortSignal | undefined,
  onUpdate: (partialResult: AgentToolResult<any>) => void | Promise<void>
): Promise<{ result: AgentToolResult<any>; isError: boolean; durationMs: number }> {
  const updateEvents: Promise<void>[] = []
  let acceptingUpdates = true
  const startedAt = performance.now()
  const elapsed = () => Math.round(performance.now() - startedAt)

  try {
    const result = await prepared.tool.execute(
      prepared.toolCall.id,
      prepared.args,
      signal,
      (partialResult) => {
        if (!acceptingUpdates) return
        updateEvents.push(Promise.resolve(onUpdate(partialResult)))
      }
    )
    const durationMs = elapsed()
    acceptingUpdates = false
    await Promise.all(updateEvents)
    return { result, isError: result.isError === true, durationMs }
  } catch (error) {
    const durationMs = elapsed()
    acceptingUpdates = false
    await Promise.all(updateEvents)
    return {
      result: createErrorToolResult(error instanceof Error ? error.message : String(error)),
      isError: true,
      durationMs,
    }
  } finally {
    acceptingUpdates = false
  }
}

async function finalizeExecutedToolCall(
  currentContext: AgentContext,
  assistantMessage: AssistantMessage,
  prepared: Extract<PreparedToolCall, { kind: "prepared" }>,
  executed: { result: AgentToolResult<any>; isError: boolean; durationMs: number },
  config: Pick<AgentLoopConfig, "afterToolCall">,
  signal: AbortSignal | undefined
): Promise<AgentToolCallOutcome> {
  let result = executed.result
  let isError = executed.isError

  if (config.afterToolCall) {
    try {
      const afterResult = await config.afterToolCall(
        {
          assistantMessage,
          toolCall: prepared.toolCall,
          args: prepared.args,
          result,
          isError,
          context: currentContext,
        },
        signal
      )
      if (afterResult) {
        const structuredContent =
          afterResult.structuredContent ??
          (afterResult.content ? undefined : result.structuredContent)
        result = {
          ...result,
          content: afterResult.content ?? result.content,
          details: afterResult.details ?? result.details,
          usage: afterResult.usage ?? result.usage,
          terminate: afterResult.terminate ?? result.terminate,
        }
        if (structuredContent === undefined) {
          delete result.structuredContent
        } else {
          result.structuredContent = structuredContent
        }
        isError = afterResult.isError ?? isError
      }
    } catch (error) {
      result = createErrorToolResult(error instanceof Error ? error.message : String(error))
      isError = true
    }
  }

  return {
    toolCall: prepared.toolCall,
    result,
    isError,
    durationMs: executed.durationMs,
  }
}

function createErrorToolResult(message: string): AgentToolResult<Record<string, never>> {
  return {
    content: [{ type: "text", text: message }],
    details: {},
  }
}

async function emitToolExecutionEnd(
  finalized: AgentToolCallOutcome,
  emit: AgentEventEmit
): Promise<void> {
  await emit({
    type: "tool_execution_end",
    toolCallId: finalized.toolCall.id,
    toolName: finalized.toolCall.name,
    result: finalized.result,
    isError: finalized.isError,
    ...(finalized.durationMs === undefined ? {} : { durationMs: finalized.durationMs }),
  })
}

function createToolResultMessage(finalized: AgentToolCallOutcome): ToolResultMessage {
  return {
    role: "toolResult",
    toolCallId: finalized.toolCall.id,
    toolName: finalized.toolCall.name,
    content: finalized.result.content ?? [],
    details: finalized.result.details,
    usage: finalized.result.usage,
    isError: finalized.isError,
    ...(finalized.durationMs === undefined ? {} : { durationMs: finalized.durationMs }),
    timestamp: Date.now(),
  }
}

async function emitToolResultMessage(
  toolResultMessage: ToolResultMessage,
  emit: AgentEventEmit
): Promise<void> {
  await emit({ type: "message_start", message: toolResultMessage })
  await emit({ type: "message_end", message: toolResultMessage })
}
