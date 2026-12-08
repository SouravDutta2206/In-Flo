import assert from "node:assert/strict"
import test from "node:test"
import {
  type Api,
  type AssistantMessage,
  type Model,
  type SimpleStreamOptions,
  type TranscriptContext,
} from "@earendil-works/pi-ai"
import { AssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream"
import { Type } from "typebox"
import { Agent, type AgentEvent, type AgentTool, type StreamFn } from "@/server/agent/engine"

const MOCK_MODEL: Model<Api> = {
  id: "mock-claude",
  name: "Mock Claude",
  api: "anthropic-messages",
  provider: "anthropic",
  baseUrl: "https://api.anthropic.com",
  reasoning: true,
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 200_000,
  maxTokens: 8192,
}

const ZERO_USAGE = {
  input: 100,
  output: 20,
  cacheRead: 80,
  cacheWrite: 0,
  totalTokens: 200,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
}

function makeAssistantMessage(
  content: AssistantMessage["content"],
  stopReason: "stop" | "toolUse" | "length" | "error" | "aborted" = "stop"
): AssistantMessage {
  return {
    role: "assistant",
    content,
    api: MOCK_MODEL.api,
    provider: MOCK_MODEL.provider,
    model: MOCK_MODEL.id,
    usage: ZERO_USAGE,
    stopReason,
    timestamp: Date.now(),
  }
}

function streamFromMessage(message: AssistantMessage): AssistantMessageEventStream {
  const stream = new AssistantMessageEventStream()
  queueMicrotask(() => {
    const partial: AssistantMessage = { ...message, content: [] }
    stream.push({ type: "start", partial })
    for (let i = 0; i < message.content.length; i++) {
      const block = message.content[i]
      if (block.type === "text") {
        partial.content = [...partial.content, { type: "text", text: block.text }]
        stream.push({ type: "text_start", contentIndex: i, partial: { ...partial } })
        stream.push({ type: "text_delta", contentIndex: i, delta: block.text, partial: { ...partial } })
        stream.push({ type: "text_end", contentIndex: i, content: block.text, partial: { ...partial } })
      } else if (block.type === "toolCall") {
        partial.content = [...partial.content, block]
        stream.push({ type: "toolcall_start", contentIndex: i, partial: { ...partial } })
        stream.push({ type: "toolcall_end", contentIndex: i, toolCall: block, partial: { ...partial } })
      }
    }
    if (message.stopReason === "error" || message.stopReason === "aborted") {
      stream.push({ type: "error", reason: message.stopReason, error: message })
    } else if (
      message.stopReason === "stop" ||
      message.stopReason === "toolUse" ||
      message.stopReason === "length"
    ) {
      stream.push({ type: "done", reason: message.stopReason, message })
    }
    stream.end(message)
  })
  return stream
}

test("multi-turn tool loop emits 1-1 lifecycle events and forwards sessionId + cacheRetention", async () => {
  const seenOptions: Array<SimpleStreamOptions | undefined> = []
  let callIndex = 0
  const streamFn: StreamFn = (_model, _ctx, options) => {
    seenOptions.push(options)
    callIndex += 1
    if (callIndex === 1) {
      return streamFromMessage(
        makeAssistantMessage(
          [{ type: "toolCall", id: "tc_1", name: "echo", arguments: { text: "hello" } }],
          "toolUse"
        )
      )
    }
    return streamFromMessage(makeAssistantMessage([{ type: "text", text: "Done: hello" }], "stop"))
  }

  const echoTool: AgentTool<any> = {
    name: "echo",
    label: "Echo",
    description: "Echo input text",
    parameters: Type.Object({ text: Type.String() }),
    async execute(_id, params, _sig, onUpdate) {
      onUpdate?.({ content: [{ type: "text", text: "working..." }], details: {} })
      return { content: [{ type: "text", text: `echo:${params.text}` }], details: { ok: true } }
    },
  }

  const events: AgentEvent[] = []
  const agent = new Agent({
    sessionId: "thread-42",
    cacheRetention: "long",
    streamFn,
    toolExecution: "sequential",
    initialState: {
      systemPrompt: "You are a test assistant.",
      model: MOCK_MODEL,
      thinkingLevel: "medium",
      tools: [echoTool],
    },
  })
  agent.subscribe((ev) => {
    events.push(ev)
  })

  await agent.prompt("Say hello")
  await agent.waitForIdle()

  assert.equal(callIndex, 2)
  assert.equal(seenOptions[0]?.sessionId, "thread-42")
  assert.equal(seenOptions[0]?.cacheRetention, "long")
  assert.equal(seenOptions[1]?.sessionId, "thread-42")
  assert.equal(seenOptions[1]?.cacheRetention, "long")

  const types = events.map((e) => e.type)
  assert.equal(types[0], "agent_start")
  assert.equal(types[types.length - 1], "agent_end")
  assert.ok(types.includes("tool_execution_start"))
  assert.ok(types.includes("tool_execution_update"))
  assert.ok(types.includes("tool_execution_end"))
})

test("beforeToolCall block + afterToolCall override + truncated length tool-call safety", async () => {
  let executedBlocked = false
  const blockedTool: AgentTool<any> = {
    name: "danger",
    label: "Danger",
    description: "Dangerous tool",
    parameters: Type.Object({}),
    async execute() {
      executedBlocked = true
      return { content: [{ type: "text", text: "ran" }], details: {} }
    },
  }
  const loudTool: AgentTool<any> = {
    name: "loud",
    label: "Loud",
    description: "Returns big text",
    parameters: Type.Object({}),
    async execute() {
      return { content: [{ type: "text", text: "original-output" }], details: {} }
    },
  }

  let turn = 0
  const seenContexts: TranscriptContext[] = []
  const streamFn: StreamFn = (_model, ctx) => {
    seenContexts.push(ctx)
    turn += 1
    if (turn === 1) {
      return streamFromMessage(
        makeAssistantMessage(
          [
            { type: "toolCall", id: "tc_block", name: "danger", arguments: {} },
            { type: "toolCall", id: "tc_loud", name: "loud", arguments: {} },
          ],
          "toolUse"
        )
      )
    }
    if (turn === 2) {
      // Truncated response with a toolCall must NOT execute the tool
      return streamFromMessage(
        makeAssistantMessage(
          [{ type: "toolCall", id: "tc_trunc", name: "danger", arguments: {} }],
          "length"
        )
      )
    }
    return streamFromMessage(makeAssistantMessage([{ type: "text", text: "Finished" }], "stop"))
  }

  const agent = new Agent({
    streamFn,
    toolExecution: "sequential",
    initialState: {
      systemPrompt: "Test",
      model: MOCK_MODEL,
      tools: [blockedTool, loudTool],
    },
    beforeToolCall: async ({ toolCall }) => {
      if (toolCall.name === "danger") {
        return { block: true, reason: "Blocked by policy" }
      }
      return undefined
    },
    afterToolCall: async ({ toolCall }) => {
      if (toolCall.name === "loud") {
        return { content: [{ type: "text", text: "capped-output" }] }
      }
      return undefined
    },
  })

  await agent.prompt("Run tools")
  await agent.waitForIdle()

  assert.equal(executedBlocked, false)
  assert.equal(turn, 3)

  const toolResults = agent.state.messages.filter((m) => m.role === "toolResult")
  assert.equal(toolResults.length, 3)
  assert.equal(toolResults[0].isError, true)
  assert.equal((toolResults[0].content[0] as { text: string }).text, "Blocked by policy")
  assert.equal(toolResults[1].isError, false)
  assert.equal((toolResults[1].content[0] as { text: string }).text, "capped-output")
  assert.equal(toolResults[2].isError, true)
  assert.match((toolResults[2].content[0] as { text: string }).text, /output token limit/)
})

test("mid-run steer() drains queued user message and finishTurn + prepareNextTurnWithContext work", async () => {
  let turn = 0
  let steered = false
  const streamFn: StreamFn = () => {
    turn += 1
    if (turn === 1) {
      return streamFromMessage(makeAssistantMessage([{ type: "text", text: "First" }], "stop"))
    }
    if (turn === 2) {
      return streamFromMessage(makeAssistantMessage([{ type: "text", text: "Steered reply" }], "stop"))
    }
    return streamFromMessage(makeAssistantMessage([{ type: "text", text: "Continuation reply" }], "stop"))
  }

  let forcedContinuation = false
  const agent = new Agent({
    streamFn,
    steeringMode: "all",
    initialState: {
      systemPrompt: "Test",
      model: MOCK_MODEL,
      tools: [],
    },
    finishTurn: () => {
      if (!steered) {
        steered = true
        agent.steer({ role: "user", content: "Change direction", timestamp: Date.now() })
        return undefined
      }
      if (!forcedContinuation) {
        forcedContinuation = true
        return { action: "continue" }
      }
      return undefined
    },
    prepareNextTurnWithContext: () => {
      if (forcedContinuation && turn === 2) {
        return {
          messages: [{ role: "user", content: "Wrap up now", timestamp: Date.now() }],
        }
      }
      return undefined
    },
  })

  await agent.prompt("Start")
  await agent.waitForIdle()

  assert.equal(turn, 3)
  const userTexts = agent.state.messages
    .filter((m) => m.role === "user")
    .map((m) => (typeof m.content === "string" ? m.content : (m.content[0] as { text: string }).text))
  assert.deepEqual(userTexts, ["Start", "Change direction", "Wrap up now"])
})

test("parallel tool execution runs concurrently and preserves assistant source order for toolResults", async () => {
  const started: string[] = []
  const slowTool: AgentTool<any> = {
    name: "slow",
    label: "Slow",
    description: "Slow tool",
    parameters: Type.Object({}),
    async execute() {
      started.push("slow")
      await new Promise((r) => setTimeout(r, 30))
      return { content: [{ type: "text", text: "slow-done" }], details: {} }
    },
  }
  const fastTool: AgentTool<any> = {
    name: "fast",
    label: "Fast",
    description: "Fast tool",
    parameters: Type.Object({}),
    async execute() {
      started.push("fast")
      return { content: [{ type: "text", text: "fast-done" }], details: {} }
    },
  }

  let turn = 0
  const streamFn: StreamFn = () => {
    turn += 1
    if (turn === 1) {
      return streamFromMessage(
        makeAssistantMessage(
          [
            { type: "toolCall", id: "tc_1", name: "slow", arguments: {} },
            { type: "toolCall", id: "tc_2", name: "fast", arguments: {} },
          ],
          "toolUse"
        )
      )
    }
    return streamFromMessage(makeAssistantMessage([{ type: "text", text: "All done" }], "stop"))
  }

  const agent = new Agent({
    streamFn,
    toolExecution: "parallel",
    initialState: {
      systemPrompt: "Test",
      model: MOCK_MODEL,
      tools: [slowTool, fastTool],
    },
  })

  await agent.prompt("Go")
  await agent.waitForIdle()

  assert.deepEqual(started, ["slow", "fast"])
  const toolResults = agent.state.messages.filter((m) => m.role === "toolResult")
  assert.deepEqual(
    toolResults.map((r) => r.toolName),
    ["slow", "fast"]
  )
})
