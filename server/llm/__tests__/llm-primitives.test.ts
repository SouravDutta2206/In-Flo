import { resolveTranscriptTools } from "../transcript-utils"
import assert from "node:assert/strict"
import test from "node:test"
import { Type } from "typebox"
import { estimateContextTokens, estimateMessageTokens } from "../context-estimate"
import { transformMessages } from "../message-transform"
import { isContextOverflow, isRetryableAssistantError, retryDelayMs } from "../error-classification"
import { AssistantMessageEventStream } from "../event-stream"
import { completeTextWithMetadata } from "../adapters/pi-adapter"
import { streamOllamaNative } from "../adapters/ollama-stream"
import { validateToolArguments } from "../tool-validation"
import type { AssistantMessage, Model, Message, ToolCall } from "../types"

const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }
const model: Model = {
  id: "target",
  name: "target",
  provider: "ollama",
  api: "ollama-chat",
  input: ["text"],
  reasoning: true,
  cost,
  baseUrl: "http://example.invalid",
  maxTokens: 2048,
  contextWindow: 8192,
}
const assistant: AssistantMessage = {
  role: "assistant",
  provider: model.provider,
  api: model.api,
  model: model.id,
  content: [
    { type: "thinking", thinking: "private", thinkingSignature: "signed", redacted: true },
    { type: "text", text: "answer" },
  ],
  timestamp: 2,
  stopReason: "stop",
  usage: { input: 10, output: 5, cacheRead: 3, cacheWrite: 2, totalTokens: 0, cost },
}
const user: Message = { role: "user", timestamp: 3, content: "1234567" }
const call: ToolCall = {
  type: "toolCall",
  id: "old",
  name: "read",
  arguments: { n: "3" },
  thoughtSignature: "foreign",
}

test("context includes schema changes, image weighting and trailing messages", () => {
  const toolsAdded = [{ name: "read", description: "read", parameters: { type: "object" } }],
    toolsRemoved = [{ name: "other" }]
  assert.equal(
    estimateMessageTokens({ role: "system", content: "", toolsAdded, toolsRemoved, timestamp: 0 }),
    Math.ceil((JSON.stringify(toolsAdded).length + JSON.stringify(toolsRemoved).length) / 3.5)
  )
  const image: Message = { ...user, content: [{ type: "image", mimeType: "image/png", data: "AA==" }] }
  assert.equal(estimateMessageTokens(image), 1372)
  assert.match(JSON.stringify(transformMessages([image], model)), /Image omitted/)
  assert.deepEqual(estimateContextTokens([assistant, user]), {
    usageTokens: 20,
    lastUsageIndex: 0,
    trailingTokens: 2,
    tokens: 22,
  })
  assert.equal(estimateContextTokens([{ ...user, timestamp: 9 }, assistant]).lastUsageIndex, null)
  for (const stopReason of ["error", "aborted"] as const)
    assert.equal(estimateContextTokens([assistant, { ...assistant, stopReason }]).lastUsageIndex, 0)
  assert.equal(
    estimateContextTokens([
      { ...assistant, usage: { ...assistant.usage, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } },
    ]).lastUsageIndex,
    null
  )
})
test("foreign reasoning is removed, local reasoning survives and tool results follow normalized IDs", () => {
  assert.deepEqual(transformMessages([assistant], model), [assistant])
  const source: AssistantMessage = {
    ...assistant,
    model: "other",
    content: [...assistant.content, call],
    stopReason: "toolUse",
  }
  const repaired = transformMessages([source, user], model, () => "new")
  assert.deepEqual(repaired[0].content, [
    assistant.content[1],
    { type: "toolCall", id: "new", name: "read", arguments: { n: "3" } },
  ])
  assert.ok(repaired[1].role === "toolResult" && repaired[1].isError && repaired[1].toolCallId === "new")
  const matched = transformMessages(
    [
      source,
      { role: "toolResult", toolName: "read", toolCallId: "old", content: [], isError: false, timestamp: 3 },
    ],
    model,
    () => "new"
  )
  assert.equal(matched.length, 2)
  assert.ok(matched[1].role === "toolResult" && matched[1].toolCallId === "new")
  assert.deepEqual(
    transformMessages(
      [
        {
          role: "toolResult",
          toolName: "read",
          toolCallId: "orphan",
          content: [],
          isError: false,
          timestamp: 1,
        },
        source,
        {
          role: "toolResult",
          toolName: "read",
          toolCallId: "old",
          content: [],
          isError: false,
          timestamp: 2,
        },
        {
          role: "toolResult",
          toolName: "read",
          toolCallId: "old",
          content: [],
          isError: false,
          timestamp: 3,
        },
      ],
      model,
      () => "new"
    ).length,
    2
  )
  assert.deepEqual(transformMessages([{ ...assistant, stopReason: "aborted" }], model), [])
})

test("estimateContextTokens folds superseded system patches instead of double-counting", () => {
  const patches: Message[] = Array.from({ length: 6 }, (_, i) => ({
    role: "system",
    content: "",
    sections: { project_instructions: `v${i} ` + "x".repeat(14_000) },
    timestamp: i,
  }))
  const tokens = estimateContextTokens([...patches, user]).tokens
  assert.ok(tokens < 5000, `expected folded system tokens < 5000, got ${tokens}`)
})
test("Ollama wire payload excludes another provider's reasoning", async (t) => {
  t.mock.method(globalThis, "fetch", async () => Response.json({ capabilities: ["thinking"] }))
  let body = ""
  const result = await streamOllamaNative(
    model,
    { messages: [{ ...assistant, provider: "other" }, user] },
    {
      fetch: async (_, init) => {
        body = String(init?.body)
        return Response.json({ message: { content: "ok" }, done: true })
      },
    }
  ).result()
  assert.equal(result.stopReason, "stop", result.errorMessage)
  assert.match(body, /answer/)
  assert.doesNotMatch(body, /private/)
})
test("utility completions preserve length and usage and opt out of caching by default", async () => {
  for (const cacheRetention of [undefined, "short"] as const) {
    const result = await completeTextWithMetadata(
      { model, apiKey: "", systemPrompt: "", userPrompt: "hello", cacheRetention },
      (_, __, options) => {
        assert.equal(options?.cacheRetention, cacheRetention ?? "none")
        const stream = new AssistantMessageEventStream()
        stream.push({ type: "done", reason: "length", message: { ...assistant, stopReason: "length" } })
        return stream
      }
    )
    assert.deepEqual(result, {
      text: "answer",
      usage: assistant.usage,
      stopReason: "length",
      model: model.id,
      provider: model.provider,
    })
  }
})
test("overflow wins over retryable status and network errors use bounded retry hints", () => {
  for (const phrase of [
    "prompt is too long",
    "context_length_exceeded",
    "input token count exceeds the maximum number of tokens",
    "prompt too long; exceeded max context length",
    "maximum context length is 8000 tokens",
    "Request too large for model",
  ]) {
    assert.ok(isContextOverflow(phrase), phrase)
    assert.equal(isRetryableAssistantError({ status: 429, message: phrase }), false)
  }
  assert.ok(isContextOverflow(assistant, 12))
  for (const status of [429, 500, 502, 503, 504]) assert.ok(isRetryableAssistantError({ status }))
  for (const status of [400, 401, 403])
    assert.equal(isRetryableAssistantError({ status, message: "rate limit" }), false)
  for (const message of ["overloaded", "rate limit", "fetch failed", "ECONNRESET"])
    assert.ok(isRetryableAssistantError(new Error(message)))
  assert.equal(isRetryableAssistantError({ ...assistant, stopReason: "aborted", errorMessage: "503" }), false)
  assert.equal(retryDelayMs(0, "retry-after: 4"), 4000)
  assert.ok(retryDelayMs(100) <= 60000)
})
test("TypeBox coerces arguments without mutating history and rejects invalid values", () => {
  const tool = { name: "read", description: "read", parameters: Type.Object({ n: Type.Integer() }) }
  assert.deepEqual(validateToolArguments(tool, call), { n: 3 })
  assert.equal(call.arguments.n, "3")
  assert.throws(() => validateToolArguments(tool, { ...call, arguments: { n: "no" } }), /read/)
})

test("tool folding counts system updates and leaves later additions in place", () => {
  const first = { name: "first", parameters: {}, description: "" }
  const second = { ...first, name: "second" }
  const messages: Message[] = [
    { role: "system", timestamp: 0, content: "", toolsAdded: [first] },
    user,
    { role: "system", timestamp: 4, content: "", toolsAdded: [second] },
  ]
  assert.deepEqual(resolveTranscriptTools(messages, "none"), {
    requestTools: [first, second],
    foldedSystemMessages: 2,
  })
  assert.deepEqual(resolveTranscriptTools(messages, "additions"), {
    requestTools: [first],
    foldedSystemMessages: 1,
  })
  messages.push({ role: "system", timestamp: 5, content: "", toolsRemoved: [{ name: first.name }] })
  assert.deepEqual(resolveTranscriptTools(messages, "additions"), {
    requestTools: [second],
    foldedSystemMessages: 3,
  })
})

test("throttling errors with token wording are retryable, not overflow, and zero-output length near ceiling is overflow", () => {
  const rateLimit = { status: 429, message: "429 rate_limit_exceeded: too many tokens per minute (TPM)" }
  assert.equal(isContextOverflow(rateLimit), false)
  assert.equal(isRetryableAssistantError(rateLimit), true)
  assert.equal(isRetryableAssistantError({ status: 529, message: "overloaded_error" }), true)
  assert.equal(isRetryableAssistantError(new Error("stream ended: premature close")), true)
  assert.equal(retryDelayMs(0, { headers: { "retry-after-ms": "2500" } }), 2500)

  const zeroOutputLength: AssistantMessage = {
    ...assistant,
    stopReason: "length",
    content: [],
    usage: {
      input: 9500,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 9500,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
  }
  assert.equal(isContextOverflow(zeroOutputLength, 10_000), true)
  assert.equal(
    isContextOverflow({ ...zeroOutputLength, usage: { ...zeroOutputLength.usage, output: 50 } }, 10_000),
    false
  )
})

test("transformMessages defers mid-exchange system patches and only normalizes IDs across models", () => {
  const toolAssistant: AssistantMessage = {
    ...assistant,
    stopReason: "toolUse",
    content: [{ type: "toolCall", id: "orig_1", name: "read_file", arguments: { path: "a.ts" } }],
  }
  const sysPatch: Message = { role: "system", content: "patch", timestamp: 2 }
  const toolResult: Message = {
    role: "toolResult",
    toolCallId: "orig_1",
    toolName: "read_file",
    content: [{ type: "text", text: "ok" }],
    isError: false,
    timestamp: 3,
  }
  const normalizedSame = transformMessages([toolAssistant, sysPatch, toolResult], model, () => "rewritten")
  assert.equal(normalizedSame.length, 3)
  assert.equal(normalizedSame[0].role, "assistant")
  assert.equal(normalizedSame[1].role, "toolResult")
  assert.equal((normalizedSame[1] as Extract<Message, { role: "toolResult" }>).toolCallId, "orig_1")
  assert.equal((normalizedSame[1] as Extract<Message, { role: "toolResult" }>).isError, false)
  assert.equal(normalizedSame[2].role, "system")

  const normalizedCross = transformMessages(
    [toolAssistant, toolResult],
    { ...model, id: "other-model" },
    () => "rewritten"
  )
  assert.equal((normalizedCross[1] as Extract<Message, { role: "toolResult" }>).toolCallId, "rewritten")
})

test("estimateContextTokens skips invalidated assistant usage before minUsageIndex", () => {
  const inflated: AssistantMessage = {
    ...assistant,
    timestamp: user.timestamp + 1,
    usage: { ...assistant.usage, totalTokens: 50_000, input: 50_000 },
  }
  const msgs: Message[] = [user, inflated, { role: "user", content: "tiny follow-up", timestamp: 9 }]
  assert.ok(estimateContextTokens(msgs).tokens >= 50_000)
  assert.ok(estimateContextTokens(msgs, { minUsageIndex: 2 }).tokens < 200)
})
