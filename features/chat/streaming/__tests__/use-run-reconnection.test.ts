import assert from "node:assert/strict"
import test from "node:test"
import { mergeReconnectedThreadMessages } from "@/features/chat/streaming/use-run-reconnection"
import type { AgentMessage } from "@/shared/contracts/chat/messages"

function msg(partial: Partial<AgentMessage> & Pick<AgentMessage, "id" | "role" | "content">): AgentMessage {
  return {
    threadId: "t-1",
    parts: partial.content ? [{ type: "text", text: partial.content }] : [],
    createdAt: "2026-01-01T00:00:00Z",
    ...partial,
  }
}

test("mergeReconnectedThreadMessages replaces stale optimistic user IDs in place without duplicating earlier messages", () => {
  const prevMsgs: AgentMessage[] = [
    msg({ id: "optimistic-u1", role: "user", content: "earlier user message" }),
    msg({ id: "a1", role: "assistant", content: "first reply", runId: "run-1" }),
    msg({ id: "a2", role: "assistant", content: "streaming...", runId: "run-2" }),
  ]

  const freshMsgs: AgentMessage[] = [
    msg({ id: "server-u1", role: "user", content: "earlier user message", runId: "run-1" }),
    msg({ id: "a1", role: "assistant", content: "first reply", runId: "run-1" }),
    msg({ id: "server-u2", role: "user", content: "/learn", runId: "run-2" }),
    msg({ id: "a2", role: "assistant", content: "", runId: "run-2" }),
  ]

  const merged = mergeReconnectedThreadMessages(prevMsgs, freshMsgs, "run-2")

  assert.deepEqual(
    merged.map((m) => [m.id, m.role, m.content]),
    [
      ["server-u1", "user", "earlier user message"],
      ["a1", "assistant", "first reply"],
      ["server-u2", "user", "/learn"],
      ["a2", "assistant", "streaming..."],
    ]
  )
})
