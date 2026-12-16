import assert from "node:assert/strict"
import test from "node:test"
import { TurnMessageAccumulator } from "@/server/agent/turns/turn-accumulator"
import { RunEventBus, type LiveRun } from "@/server/agent/runs/run-event-bus"
import { AcpClientCallbackManager } from "@/server/agent/acp/connection/client-callbacks"
import {
  createAcpSessionUpdateHandler,
  type AcpUpdateHandlerContext,
} from "@/server/agent/acp/connection/update-mapper"
import type { RunEvent } from "@/shared/contracts/runs/events"

function toolSession() {
  const events: RunEvent[] = []
  const accumulator = new TurnMessageAccumulator({
    threadId: "thread",
    runId: "run",
    agentId: "agent",
    modelId: "model",
    provider: "acp",
    ephemeral: true,
  })
  const handle = createAcpSessionUpdateHandler({
    pooled: { callbacks: new AcpClientCallbackManager(process.cwd()) } as AcpUpdateHandlerContext["pooled"],
    dbSessionId: "session",
    agentId: "agent",
    accumulator,
    toolStartTimes: new Map(),
    emit: (event) => events.push(event),
    onStreamingStarted() {},
    onContextUsage() {},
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
    sessionUpdate: "tool_call_update",
    status: "completed",
    content: [{ type: "content", content: { type: "text", text: "On branch test" } }],
    rawOutput: { metadata: { status: "completed", exit: 0 } },
  })
  assert.equal(part()?.output, "On branch test")
  assert.equal(events.find((e) => e.type === "tool_end")?.output, "On branch test")
})

test("Codex terminal deltas accumulate before and after completion", () => {
  const { send, part, events } = toolSession()
  const append = (data: string) =>
    send({
      sessionUpdate: "tool_call_update",
      _meta: { terminal_output_delta: { terminal_id: "git", data } },
    })
  send({ sessionUpdate: "tool_call", content: [{ type: "terminal", terminalId: "git" }] })
  append("## test")
  send({ sessionUpdate: "tool_call_update", status: "completed" })
  append("...origin/test\n")
  assert.equal(part()?.status, "done")
  assert.equal(part()?.output, "## test...origin/test\n")
  assert.deepEqual(events.at(-1), {
    type: "tool_update",
    callId: "git",
    output: "...origin/test\n",
    append: true,
  })
})

test("interleaved terminal streams send deltas live and retain one snapshot per tool for replay", () => {
  const { send, part, events } = toolSession()
  const bus = new RunEventBus()
  const run = { events: [], nextSeq: 1, subscribers: new Set(), startupPhase: null } as unknown as LiveRun
  let liveChars = 0
  const unsubscribe = bus.subscribeRunEvents(run, 0, ({ event }) => {
    if (event.type === "tool_update") liveChars += event.output.length
  })
  bus.pushEvent(run, { type: "run_started", runId: "run", messageId: "msg", provider: "acp", model: "test" })
  send({ sessionUpdate: "tool_call" })
  send({ sessionUpdate: "tool_call", toolCallId: "other" })
  const chunk = "a".repeat(256)
  for (let i = 0; i < 2000; i++) {
    send({ sessionUpdate: "tool_call_update", _meta: { terminal_output_delta: { data: chunk } } })
    send({
      sessionUpdate: "tool_call_update",
      toolCallId: "other",
      _meta: { terminal_output_delta: { data: "b" } },
    })
  }
  for (const event of events) bus.pushEvent(run, event)
  unsubscribe()
  assert.equal(liveChars, 2000 * 257)
  assert.equal(run.events.length, 5)
  assert.equal(run.events[0].event.type, "run_started")
  const replay: RunEvent[] = []
  bus.subscribeRunEvents(run, 1500, (entry) => replay.push(entry.event))()
  assert.deepEqual(replay, [
    { type: "tool_update", callId: "git", output: chunk.repeat(2000) },
    { type: "tool_update", callId: "other", output: "b".repeat(2000) },
  ])
  assert.equal(part()?.output, chunk.repeat(2000))
  bus.pushEvent(run, { type: "tool_end", callId: "git", status: "done", output: "complete", durationMs: 10 })
  bus.pushEvent(run, { type: "tool_update", callId: "git", append: true, output: "!" })
  assert.deepEqual(run.events.at(-1)?.event, { type: "tool_update", callId: "git", output: "complete!" })
})

test("ACP tool_call preserves structured kind alongside display title", () => {
  const { send, part, events } = toolSession()
  send({
    sessionUpdate: "tool_call",
    title: "File ../t3code/apps/web/src/components/DiffPanel.tsx",
    kind: "read",
    rawInput: { Path: "D:\\Projects\\t3code\\apps\\web\\src\\components\\DiffPanel.tsx" },
    status: "in_progress",
  })
  send({
    sessionUpdate: "tool_call_update",
    status: "completed",
    content: [{ type: "content", content: { type: "text", text: "export function DiffPanel() {}" } }],
  })
  assert.equal(part()?.kind, "read")
  assert.equal(part()?.name, "File ../t3code/apps/web/src/components/DiffPanel.tsx")
  const startEvent = events.find((e) => e.type === "tool_start")
  assert.equal(startEvent?.kind, "read")
})
