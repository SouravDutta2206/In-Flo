import test from "node:test"
import assert from "node:assert/strict"
import { extractHistoricalItems } from "@/server/agent/recovery/handoff"
import type { AgentMessage } from "@/shared/contracts/chat/messages"

test("extractHistoricalItems separates multiple assistant text parts with blank lines", () => {
  const msg: AgentMessage = {
    id: "m1",
    threadId: "t1",
    role: "assistant",
    content: "First chunk.Second chunk.Final summary.",
    runId: "r1",
    runOrdinal: 1,
    agentId: "acp:codex",
    createdAt: new Date().toISOString(),
    parts: [
      { type: "text", text: "First chunk." },
      {
        type: "tool_call",
        callId: "c1",
        name: "git status",
        args: { command: "git status" },
        status: "done",
      },
      { type: "text", text: "Second chunk." },
      { type: "text", text: "Final summary." },
    ],
  }

  const items = extractHistoricalItems([msg], { excludeRunId: "r2", minOrdinalExclusive: 0 })
  const assistantMsg = items.find((i) => i.kind === "assistant_message")
  assert.ok(assistantMsg)
  assert.equal(assistantMsg.text, "First chunk.\n\nSecond chunk.\n\nFinal summary.")
})

test("extractHistoricalItems detects ACP command args, preserves errors, and caps done commands", () => {
  const toolParts: AgentMessage["parts"] = [
    {
      type: "tool_call",
      callId: "c-err",
      name: "pnpm test",
      args: { command: "pnpm test" },
      status: "error",
      output: "failed",
    },
    ...Array.from({ length: 8 }, (_, idx) => ({
      type: "tool_call" as const,
      callId: `c-${idx}`,
      name: `cmd-${idx}`,
      args: { command: `echo ${idx}` },
      status: "done" as const,
    })),
    {
      type: "tool_call",
      callId: "c-edit",
      name: "Edit file hooks/use-active-workspace.ts",
      args: { path: "hooks/use-active-workspace.ts" },
      status: "done",
    },
  ]

  const msg: AgentMessage = {
    id: "m2",
    threadId: "t1",
    role: "assistant",
    content: "Done.",
    runId: "r1",
    runOrdinal: 1,
    agentId: "acp:codex",
    createdAt: new Date().toISOString(),
    parts: toolParts,
  }

  const items = extractHistoricalItems([msg], { excludeRunId: "r2", minOrdinalExclusive: 0 })
  const cmds = items.filter((i) => i.kind === "command_execution")
  const fileChanges = items.filter((i) => i.kind === "file_change")

  // 1 failed command + last 5 done commands = 6
  assert.equal(cmds.length, 6)
  assert.match(cmds[0].text, /pnpm test/)
  assert.match(cmds[1].text, /echo 3/)
  assert.match(cmds[5].text, /echo 7/)
  assert.equal(fileChanges.length, 1)
  assert.match(fileChanges[0].text, /hooks\/use-active-workspace\.ts/)
})
