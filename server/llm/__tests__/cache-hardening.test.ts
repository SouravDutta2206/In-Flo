import assert from "node:assert/strict"
import test from "node:test"
import { type Api, type AssistantMessage, type Model } from "@/server/llm/types"
import { AssistantMessageEventStream } from "@/server/llm/event-stream"
import { Type } from "typebox"
import { Agent, type AgentTool, type StreamFn } from "@/server/agent/engine"
import {
  PrefixStabilityTracker,
  canonicalizeJson,
  hardenProviderPayload,
  type PrefixDriftEvent,
} from "@/server/llm/caching/cache-hardening"

function makeModel(api: Api, provider: string, id: string): Model<Api> {
  return {
    id,
    name: id,
    api,
    provider,
    baseUrl: "https://example.invalid",
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 200_000,
    maxTokens: 8192,
  }
}

test("canonicalizeJson produces byte-identical JSON regardless of key insertion order", () => {
  const a = {
    z: 1,
    a: { d: true, b: [3, { y: "x", a: "w" }], c: undefined },
  }
  const b = {
    a: { b: [3, { a: "w", y: "x" }], d: true },
    z: 1,
  }
  assert.equal(JSON.stringify(canonicalizeJson(a)), JSON.stringify(canonicalizeJson(b)))
})

test("hardenProviderPayload respects wire cache directives across protocols", () => {
  const anthropicModel = makeModel("anthropic-messages", "anthropic", "claude-sonnet-4-5")
  anthropicModel.compat = { supportsCacheControlOnTools: false }
  const anthOut = hardenProviderPayload(
    {
      system: [{ type: "text", text: "System" }],
      tools: [
        {
          name: "read_file",
          input_schema: { required: ["path"], type: "object", properties: { path: { type: "string" } } },
        },
      ],
      messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
    },
    anthropicModel,
    { sessionId: "sess-1", cacheRetention: "long" }
  ) as { tools: { cache_control: unknown; input_schema: object }[]; system: { cache_control: unknown }[] }

  assert.deepEqual(anthOut.tools[0].cache_control, undefined)
  assert.deepEqual(anthOut.system[0].cache_control, undefined)
  assert.deepEqual(Object.keys(anthOut.tools[0].input_schema), ["properties", "required", "type"])

  // 2. OpenAI Responses (prompt_cache_key populated + clamped)
  const oaiRespModel = makeModel("openai-responses", "openai", "gpt-5")
  const longSessionId = "session-" + "x".repeat(100)
  const oaiRespOut = hardenProviderPayload(
    {
      instructions: "System",
      tools: [{ type: "function", name: "a", parameters: { z: 1, a: 2 } }],
      input: [],
    },
    oaiRespModel,
    { sessionId: longSessionId, cacheRetention: "short" }
  ) as { prompt_cache_key: string; tools: { parameters: object }[] }

  assert.equal(typeof oaiRespOut.prompt_cache_key, "string")
  assert.ok(oaiRespOut.prompt_cache_key.length <= 64)
  assert.deepEqual(Object.keys(oaiRespOut.tools[0].parameters), ["a", "z"])

  // 3. Google GenAI (canonicalizes config.tools & systemInstruction)
  const gemModel = makeModel("google-generative-ai", "google", "gemini-2.5-pro")
  const gemOut = hardenProviderPayload(
    {
      config: {
        systemInstruction: { parts: [{ text: "Sys" }], role: "user" },
        tools: [{ functionDeclarations: [{ name: "t", parameters: { z: 1, a: 2 } }] }],
      },
      contents: [],
    },
    gemModel,
    { sessionId: "sess-1", cacheRetention: "short" }
  ) as { config: { systemInstruction: object; tools: { functionDeclarations: { parameters: object }[] }[] } }

  assert.deepEqual(Object.keys(gemOut.config.systemInstruction), ["parts", "role"])
  assert.deepEqual(Object.keys(gemOut.config.tools[0].functionDeclarations[0].parameters), ["a", "z"])
})

test("PrefixStabilityTracker allows append-only turns + moving cache_control, flags real mutations", () => {
  const drifts: PrefixDriftEvent[] = []
  const tracker = new PrefixStabilityTracker({ onDrift: (d) => drifts.push(d) })
  const model = makeModel("anthropic-messages", "anthropic", "claude-sonnet-4-5")

  // Turn 1
  const p1 = {
    system: [{ type: "text", text: "Static system", cache_control: { type: "ephemeral" } }],
    tools: [{ name: "read_file", description: "Read", cache_control: { type: "ephemeral" } }],
    messages: [
      { role: "user", content: [{ type: "text", text: "Turn 1", cache_control: { type: "ephemeral" } }] },
    ],
  }
  assert.equal(tracker.check("t1", model, p1), null)

  // Turn 2: append-only, cache_control moved from msg 0 to msg 2 -> MUST NOT drift
  const p2 = {
    system: [{ type: "text", text: "Static system", cache_control: { type: "ephemeral" } }],
    tools: [{ name: "read_file", description: "Read", cache_control: { type: "ephemeral" } }],
    messages: [
      { role: "user", content: [{ type: "text", text: "Turn 1" }] },
      { role: "assistant", content: [{ type: "text", text: "Reply 1" }] },
      { role: "user", content: [{ type: "text", text: "Turn 2", cache_control: { type: "ephemeral" } }] },
    ],
  }
  assert.equal(tracker.check("t1", model, p2), null)
  assert.equal(drifts.length, 0)

  // Turn 3: mutate earlier message[0] -> MUST flag message_mutated at index 0
  const p3 = {
    ...p2,
    messages: [
      { role: "user", content: [{ type: "text", text: "Turn 1 EDITED" }] },
      p2.messages[1],
      p2.messages[2],
    ],
  }
  const d1 = tracker.check("t1", model, p3)
  assert.equal(d1?.kind, "message_mutated")
  assert.equal(d1?.messageIndex, 0)

  // Turn 4: strip tools -> MUST flag tools_changed
  const p4 = { ...p3, tools: [] }
  const d2 = tracker.check("t1", model, p4)
  assert.equal(d2?.kind, "tools_changed")

  // Reset (e.g. epoch compaction) clears baseline so fresh shorter history does not warn
  tracker.reset("t1")
  const compacted = {
    system: p1.system,
    tools: p1.tools,
    messages: [{ role: "user", content: [{ type: "text", text: "[Compacted Summary]" }] }],
  }
  assert.equal(tracker.check("t1", model, compacted), null)
})

test("byte-prefix regression: multi-turn tool loop + wrap-up turn keeps serialized prefix byte-identical", async () => {
  const model = makeModel("anthropic-messages", "anthropic", "claude-sonnet-4-5")
  const drifts: PrefixDriftEvent[] = []
  const tracker = new PrefixStabilityTracker({ onDrift: (d) => drifts.push(d) })
  const capturedPayloads: Array<{ tools: string; system: string; messages: string[] }> = []

  const readTool: AgentTool = {
    name: "read_file",
    label: "Read",
    description: "Read a file",
    parameters: Type.Object({ path: Type.String() }),
    async execute(_id, params) {
      return {
        content: [{ type: "text", text: `contents of ${(params as { path: string }).path}` }],
        details: {},
      }
    },
  }

  let turn = 0
  let wrapUpRequested = false

  const streamFn: StreamFn = (m, ctx, opts) => {
    // Simulate wire payload construction + hardening
    const rawPayload = {
      system: [{ type: "text", text: "Frozen static system prompt" }],
      tools: [
        {
          name: readTool.name,
          description: readTool.description,
          input_schema: readTool.parameters,
        },
      ],
      messages: ctx.messages.filter((msg) => msg.role !== "system"),
    }
    const hardened = hardenProviderPayload(rawPayload, m, {
      sessionId: opts?.sessionId,
      cacheRetention: opts?.cacheRetention,
    }) as typeof rawPayload
    tracker.check(opts?.sessionId, m, hardened)

    capturedPayloads.push({
      tools: JSON.stringify(hardened.tools),
      system: JSON.stringify(hardened.system),
      messages: hardened.messages.map((msg: unknown) => JSON.stringify(msg)),
    })

    turn += 1
    const msg: AssistantMessage =
      turn === 1
        ? {
            role: "assistant",
            content: [{ type: "toolCall", id: "tc_1", name: "read_file", arguments: { path: "a.ts" } }],
            api: m.api,
            provider: m.provider,
            model: m.id,
            usage: {
              input: 10,
              output: 10,
              cacheRead: 0,
              cacheWrite: 10,
              totalTokens: 30,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
            },
            stopReason: "toolUse",
            timestamp: 1000,
          }
        : {
            role: "assistant",
            content: [{ type: "text", text: "Final wrap-up answer" }],
            api: m.api,
            provider: m.provider,
            model: m.id,
            usage: {
              input: 10,
              output: 10,
              cacheRead: 20,
              cacheWrite: 0,
              totalTokens: 40,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
            },
            stopReason: "stop",
            timestamp: 2000,
          }

    const s = new AssistantMessageEventStream()
    queueMicrotask(() => {
      s.push({ type: "done", reason: msg.stopReason as "stop" | "toolUse", message: msg })
      s.end(msg)
    })
    return s
  }

  const agent = new Agent({
    sessionId: "prefix-test-session",
    cacheRetention: "short",
    streamFn,
    toolExecution: "sequential",
    initialState: {
      systemPrompt: "Frozen static system prompt",
      model,
      tools: [readTool],
    },
    beforeToolCall: async () => {
      if (wrapUpRequested) {
        return { block: true, reason: "Wrap-up mode" }
      }
      return undefined
    },
    finishTurn: (t) => {
      if (t.toolResults.length > 0 && !wrapUpRequested) {
        wrapUpRequested = true
        return { action: "continue" }
      }
      return undefined
    },
    prepareNextTurnWithContext: () => {
      if (wrapUpRequested && turn === 1) {
        return {
          messages: [{ role: "user", content: "Wrap up without calling tools.", timestamp: 1500 }],
        }
      }
      return undefined
    },
  })

  await agent.prompt("Inspect a.ts")
  await agent.waitForIdle()

  assert.equal(capturedPayloads.length, 2)
  assert.equal(drifts.length, 0)
  // Exact byte-for-byte prefix assertions between turn 1 and turn 2 (wrap-up turn)
  assert.equal(capturedPayloads[0].tools, capturedPayloads[1].tools)
  assert.equal(capturedPayloads[0].system, capturedPayloads[1].system)
  for (let i = 0; i < capturedPayloads[0].messages.length; i++) {
    assert.equal(capturedPayloads[0].messages[i], capturedPayloads[1].messages[i])
  }
})

test("Anthropic single text blocks match strings and offsets count UTF-8 bytes", () => {
  const tracker = new PrefixStabilityTracker({ onDrift: () => {} })
  const model = makeModel("anthropic-messages", "anthropic", "claude")
  const check = (content: unknown, next: string) =>
    tracker.check("a", model, {
      messages: [
        { role: "user", content },
        { role: "assistant", content: next },
      ],
    })
  assert.equal(check("hi 🌏", "ok"), null)
  assert.equal(check([{ type: "text", text: "hi 🌏", cache_control: { type: "ephemeral" } }], "ok"), null)
  assert.equal(
    check("hi 🌏", "changed")?.firstDiffByte,
    Buffer.byteLength(JSON.stringify([[], "", { content: "hi 🌏", role: "user" }]))
  )
})
