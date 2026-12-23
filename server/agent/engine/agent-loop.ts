import { mapConcurrent } from "@/server/infrastructure/async-lock"
import {
  getCurrentTools,
  getToolStateChanges,
  mergeClientIdentity,
  normalizeContext,
  toToolDeclaration,
} from "@/server/llm/transcript-utils"
import { validateToolArguments } from "@/server/llm/tool-validation"
import {
  type AssistantMessage,
  type ClientIdentity,
  type Message,
  type SystemMessage,
  type ToolResultMessage,
  type ToolStateChanges,
} from "@/server/llm/types"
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
} from "@/server/agent/engine/types"

export const DEFAULT_AGENT_IDENTITY: ClientIdentity = {
  attribution: { name: "In-Flo", url: "http://localhost:3000" },
}

export type AgentEventEmit = (event: AgentEvent) => void | Promise<void>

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
  let pendingMessages = (await config.getSteeringMessages?.()) || []
  let continueLoop = true
  let toolsSynced = false
  let lastDeclaredTools = currentContext.tools

  while (continueLoop) {
    continueLoop = false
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

    if (preparedMessages.length > 0 || pendingMessages.length > 0 || !toolsSynced) {
      const combined =
        preparedMessages.length === 0
          ? pendingMessages
          : pendingMessages.length === 0
            ? preparedMessages
            : [...preparedMessages, ...pendingMessages]
      for (const message of declareToolChanges(currentContext, combined)) {
        await emit({ type: "message_start", message })
        await emit({ type: "message_end", message })
        currentContext.messages.push(message)
        newMessages.push(message)
      }
      toolsSynced = true
      lastDeclaredTools = currentContext.tools
    } else if (currentContext.tools !== lastDeclaredTools) {
      for (const message of declareToolChanges(currentContext, [])) {
        await emit({ type: "message_start", message })
        await emit({ type: "message_end", message })
        currentContext.messages.push(message)
        newMessages.push(message)
      }
      lastDeclaredTools = currentContext.tools
    }
    pendingMessages = []

    const message = await streamAssistantResponse(currentContext, config, signal, emit, streamFunction)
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

    const toolCalls = message.content.filter((c): c is AgentToolCall => c.type === "toolCall")
    const toolResults: ToolResultMessage[] = []
    let hasMoreToolCalls = false

    if (toolCalls.length > 0) {
      const executedToolBatch =
        message.stopReason === "length"
          ? await failToolCallsFromTruncatedMessage(toolCalls, emit)
          : await executeToolCalls(currentContext, message, toolCalls, config, signal, emit)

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

    pendingMessages = (await config.getSteeringMessages?.()) || []
    continueLoop = hasMoreToolCalls || pendingMessages.length > 0 || decision?.action === "continue"
  }

  await emit({ type: "agent_end", messages: newMessages })
}

const NO_TOOL_CHANGES: ToolStateChanges = { toolsAdded: [], toolsRemoved: [] }

function withToolChanges(message: SystemMessage, changes: ToolStateChanges): SystemMessage {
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
function declareToolChanges(context: AgentContext, pendingMessages: AgentMessage[]): AgentMessage[] {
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

  const update = withToolChanges({ role: "system", content: "", timestamp: Date.now() }, changes)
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
    (config.getApiKey ? await config.getApiKey(config.model.provider) : undefined) || config.apiKey

  const response = await streamFunction(config.model, llmContext, {
    ...config,
    apiKey: resolvedApiKey,
    identity: mergeClientIdentity(DEFAULT_AGENT_IDENTITY, config.identity),
    signal,
  })

  const resolveFinal = async (): Promise<AssistantMessage> =>
    Object.assign(await response.result(), {
      thinkingLevel: config.reasoning ?? "off",
    }) as AssistantMessage

  let partialMessage: AssistantMessage | null = null
  let addedPartial = false

  const finalizeStream = async (): Promise<AssistantMessage> => {
    const finalMessage = await resolveFinal()
    if (addedPartial) {
      context.messages[context.messages.length - 1] = finalMessage
    } else {
      context.messages.push(finalMessage)
      await emit({ type: "message_start", message: finalMessage })
    }
    await emit({ type: "message_end", message: finalMessage })
    return finalMessage
  }

  for await (const event of response) {
    switch (event.type) {
      case "start":
        partialMessage = event.partial
        context.messages.push(partialMessage)
        addedPartial = true
        await emit({ type: "message_start", message: partialMessage })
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
            message: partialMessage,
          })
        }
        break
      case "done":
      case "error":
        return finalizeStream()
    }
  }

  return finalizeStream()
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

async function runPreparedToolCall(
  currentContext: AgentContext,
  assistantMessage: AssistantMessage,
  toolCall: AgentToolCall,
  preparation: Exclude<Awaited<ReturnType<typeof prepareToolCall>>, { kind: "immediate" }>,
  config: AgentLoopConfig,
  signal: AbortSignal | undefined,
  emit: AgentEventEmit
): Promise<AgentToolCallOutcome> {
  const executed = await executePreparedToolCall(preparation, signal, emitToolExecutionUpdate(toolCall, emit))
  return finalizeExecutedToolCall(currentContext, assistantMessage, preparation, executed, config, signal)
}

async function executeToolCalls(
  currentContext: AgentContext,
  assistantMessage: AssistantMessage,
  toolCalls: AgentToolCall[],
  config: AgentLoopConfig,
  signal: AbortSignal | undefined,
  emit: AgentEventEmit
): Promise<{ messages: ToolResultMessage[]; terminate: boolean }> {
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

    const preparation = await prepareToolCall(currentContext, assistantMessage, toolCall, config, signal)
    const finalized: AgentToolCallOutcome =
      preparation.kind === "immediate"
        ? { toolCall, result: preparation.result, isError: preparation.isError }
        : await runPreparedToolCall(
            currentContext,
            assistantMessage,
            toolCall,
            preparation,
            config,
            signal,
            emit
          )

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

    const preparation = await prepareToolCall(currentContext, assistantMessage, toolCall, config, signal)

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
      const finalized: AgentToolCallOutcome = signal?.aborted
        ? { toolCall, result: createErrorToolResult("Operation aborted"), isError: true }
        : await runPreparedToolCall(
            currentContext,
            assistantMessage,
            toolCall,
            preparation,
            config,
            signal,
            emit
          )
      await emitToolExecutionEnd(finalized, emit)
      return finalized
    })
  }

  const orderedFinalizedCalls = await mapConcurrent(entries, 4, async (entry) =>
    typeof entry === "function" ? entry() : entry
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
  return finalizedCalls.length > 0 && finalizedCalls.every((finalized) => finalized.result.terminate === true)
}

function prepareToolCallArguments(tool: AgentTool, toolCall: AgentToolCall): AgentToolCall {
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
      result: AgentToolResult<unknown>
      isError: boolean
    }
  | {
      kind: "prepared"
      toolCall: AgentToolCall
      tool: AgentTool
      args: unknown
    }

async function prepareToolCall(
  currentContext: AgentContext,
  assistantMessage: AssistantMessage,
  toolCall: AgentToolCall,
  config: Pick<AgentLoopConfig, "beforeToolCall">,
  signal: AbortSignal | undefined,
  tools: AgentTool[] = currentContext.tools ?? []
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
        const result = createErrorToolResult(beforeResult.reason || "Tool execution was blocked")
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
  return (partialResult: AgentToolResult<unknown>) =>
    emit({
      type: "tool_execution_update",
      toolCallId: toolCall.id,
      toolName: toolCall.name,
      args: toolCall.arguments,
      partialResult,
    })
}

async function executePreparedToolCall(
  prepared: Extract<PreparedToolCall, { kind: "prepared" }>,
  signal: AbortSignal | undefined,
  onUpdate: (partialResult: AgentToolResult<unknown>) => void | Promise<void>
): Promise<{ result: AgentToolResult<unknown>; isError: boolean; durationMs: number }> {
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
  executed: { result: AgentToolResult<unknown>; isError: boolean; durationMs: number },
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
          afterResult.structuredContent ?? (afterResult.content ? undefined : result.structuredContent)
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

async function emitToolExecutionEnd(finalized: AgentToolCallOutcome, emit: AgentEventEmit): Promise<void> {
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
    details: finalized.result.details as ToolResultMessage["details"],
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
