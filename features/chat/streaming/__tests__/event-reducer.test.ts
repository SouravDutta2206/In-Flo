import test from "node:test"
import assert from "node:assert/strict"
import type { AgentMessage } from "@/shared/contracts/chat/messages"
import { beginAssistantTurn, reduceAssistantEvent, settleOpenAssistantParts } from "../event-reducer"

const initial: AgentMessage = {
  id: "a",
  threadId: "t",
  role: "assistant",
  content: "",
  parts: [],
  createdAt: "2026-01-01",
}
test("text fragments coalesce without mutating previous render snapshots", () => {
  const first = reduceAssistantEvent(initial, { type: "text_delta", delta: "one" })
  const next = reduceAssistantEvent(first, { type: "text_delta", delta: " two" })
  assert.equal(next.content, "one two")
  assert.deepEqual(next.parts, [{ type: "text", text: "one two" }])
  assert.deepEqual(first.parts, [{ type: "text", text: "one" }])
  assert.deepEqual(initial.parts, [])
})
test("replayed starts cannot reopen completed tools or dismiss pending approval", () => {
  const tool = { callId: "a", name: "read_file", args: {} }
  const waiting = reduceAssistantEvent(initial, { type: "tool_approval_required", approvalId: "b", ...tool })
  const replay = reduceAssistantEvent(waiting, { type: "tool_start", ...tool })
  assert.equal(replay.parts.length, 1)
  assert.equal(replay.parts[0].type === "tool_call" && replay.parts[0].status, "awaiting_approval")
  const done = reduceAssistantEvent(replay, {
    type: "tool_end",
    callId: "a",
    status: "done",
    durationMs: 1,
    output: "ok",
  })
  const after = reduceAssistantEvent(done, { type: "tool_start", ...tool })
  assert.equal(after.parts[0].type === "tool_call" && after.parts[0].status, "done")
  assert.strictEqual(settleOpenAssistantParts(after.parts, "error"), after.parts)
})
test("termination clears unresolved prompts and leaves previous state intact", () => {
  const prompt = reduceAssistantEvent(initial, { type: "ask_user", requestId: "r", questions: ["Continue?"] })
  const [answered] = settleOpenAssistantParts(prompt.parts, "error")
  assert.equal(answered.type === "ask_user" && answered.status, "answered")
  assert.equal(prompt.parts[0].type === "ask_user" && prompt.parts[0].status, "pending")
})
test("thinking time uses the event timestamp, then the final duration", () => {
  const event = { type: "thinking_delta", delta: "a" } as const
  const second = reduceAssistantEvent(reduceAssistantEvent(initial, event), event, 400)
  assert.deepEqual(second.parts, [{ type: "thinking", text: "aa", durationMs: 400 }])
  const done = reduceAssistantEvent(second, { type: "thinking_done", durationMs: 600 })
  assert.deepEqual(done.parts, [{ type: "thinking", text: "aa", durationMs: 600 }])
})

test("replaying a post-steer turn replaces its partial text exactly once", () => {
  const delta = { type: "text_delta", delta: "hello" } as const
  const partial = { ...reduceAssistantEvent(initial, delta), runId: "run" }
  const [turn] = beginAssistantTurn(
    [partial],
    "t",
    { type: "assistant_turn_started", messageId: "a", provider: "p", model: "m" },
    "",
    "later"
  )
  assert.deepEqual(reduceAssistantEvent(turn, delta), { ...partial, provider: "p", model: "m" })
  assert.equal(partial.content, "hello")
})
test("run start reconciles optimistic and persisted assistant IDs", () => {
  const event = { type: "run_started", runId: "run", messageId: "a", model: "m", provider: "p" } as const
  const temp = { ...initial, id: "temporary" }
  for (const messages of [[temp], [temp, initial], []]) {
    const turns = beginAssistantTurn(messages, "t", event, temp.id, "now")
    assert.equal(turns.length, 1)
    assert.equal(turns[0].id, "a")
    assert.equal(turns[0].runId, "run")
  }
})
