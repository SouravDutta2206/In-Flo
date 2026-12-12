import assert from "node:assert/strict"
import test from "node:test"
import { TurnMessageAccumulator } from "../../turn-accumulator"
import { AcpClientCallbackManager } from "../client-callbacks"
import { createAcpSessionUpdateHandler, type AcpUpdateHandlerContext } from "../update-mapper"
import type { RunEvent } from "@/types/agent"

function toolSession() {
  const events: RunEvent[] = []
  const accumulator = new TurnMessageAccumulator({
    threadId: "thread", runId: "run", agentId: "agent", modelId: "model", provider: "acp", ephemeral: true,
  })
  const handle = createAcpSessionUpdateHandler({
    pooled: { callbacks: new AcpClientCallbackManager(process.cwd()) } as AcpUpdateHandlerContext["pooled"],
    dbSessionId: "session", agentId: "agent", accumulator, toolStartTimes: new Map(),
    emit: event => events.push(event), onStreamingStarted() {}, onContextUsage() {},
  })
  return {
    send: (update: Record<string, unknown>) => handle({ update: { toolCallId: "git", ...update } }),
    part: () => accumulator.getToolPart("git"),
    events,
  }
}

test("OpenCode displays content instead of raw execution metadata", () => {
  const { send, part, events } = toolSession()
  send({ sessionUpdate: "tool_call", status: "pending" })
  send({
    sessionUpdate: "tool_call_update", status: "completed",
    content: [{ type: "content", content: { type: "text", text: "On branch test" } }],
    rawOutput: { metadata: { status: "completed", exit: 0 } },
  })
  assert.equal(part()?.output, "On branch test")
  assert.equal(events.find(e => e.type === "tool_end")?.output, "On branch test")
})

test("Codex terminal deltas accumulate before and after completion", () => {
  const { send, part, events } = toolSession()
  const append = (data: string) => send({
    sessionUpdate: "tool_call_update", _meta: { terminal_output_delta: { terminal_id: "git", data } },
  })
  send({ sessionUpdate: "tool_call", content: [{ type: "terminal", terminalId: "git" }] })
  append("## test")
  send({ sessionUpdate: "tool_call_update", status: "completed" })
  append("...origin/test\n")
  assert.equal(part()?.status, "done")
  assert.equal(part()?.output, "## test...origin/test\n")
  assert.deepEqual(events.at(-1), { type: "tool_update", callId: "git", output: part()?.output })
})
