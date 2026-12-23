import { describe, it } from "node:test"
import assert from "node:assert/strict"
import type { AgentMessage, MessagePart } from "@/shared/contracts/chat/messages"
import {
  classifyToolAction,
  extractCommandFromArgs,
  extractFilePathFromArgs,
  getHandoffDividerParts,
  groupAssistantParts,
  isPairedTurnAssistant,
  splitExpandedWorkParts,
  summarizeWorkParts,
  type ToolCallPart,
} from "@/features/chat/messages/activity/work-summary"
import { formatToolActionLabel } from "@/features/chat/messages/activity/tool-labels"

function tool(
  callId: string,
  name: string,
  args: Record<string, unknown> = {},
  status: ToolCallPart["status"] = "done"
): ToolCallPart {
  return { type: "tool_call", callId, name, args, status }
}

describe("summarizeWorkParts (T3 Code parity)", () => {
  it("formats top-2 priority buckets and folds remaining into 'performed N other actions'", () => {
    const parts = [
      tool("1", "read_file", { path: "a.ts" }),
      tool("2", "read_file", { path: "b.ts" }),
      tool("3", "run_command", { command: "npm test" }),
      tool("4", "run_command", { command: "npm run typecheck" }),
      tool("5", "edit_file", { path: "a.ts" }),
      tool("6", "custom_mcp_tool", {}),
    ]

    const res = summarizeWorkParts(parts)
    // Priority 0: command (2) and edit (1) win over read (2) and other (1).
    // Remaining count = 2 reads + 1 other = 3 other actions.
    assert.equal(res.summary, "Ran 2 commands, changed 1 file, and performed 3 other actions")
    assert.equal(res.hasFailure, false)
    assert.equal(res.summaryKind, "mixed")
  })

  it("uses singular 'performed 1 other action' when 1 action remains", () => {
    const parts = [
      tool("1", "run_command", { command: "ls" }),
      tool("2", "custom_tool", {}),
      tool("3", "read_file", { path: "x.ts" }),
    ]
    const res = summarizeWorkParts(parts)
    // Priority 0: command (1), Priority 1: read (1), Priority 2: other (1) -> remaining 1
    assert.equal(res.summary, "Ran 1 command, read 1 file, and performed 1 other action")
  })

  it("deduplicates repeated reads/edits of the same file path", () => {
    const parts = [
      tool("1", "read_file", { path: "src/app.ts" }),
      tool("2", "read_file", { path: "src/app.ts" }),
      tool("3", "edit_file", { path: "src/app.ts" }),
      tool("4", "edit_file", { path: "src/app.ts" }),
    ]
    const res = summarizeWorkParts(parts)
    assert.equal(res.summary, "Read 1 file and changed 1 file")
  })

  it("uses 'Used N tools' for generic/unknown tools and flags failures", () => {
    const parts = [
      tool("1", "run_command", { command: "echo hi" }),
      tool("2", "mcp_foo", {}, "error"),
      tool("3", "mcp_bar", {}),
    ]
    const res = summarizeWorkParts(parts)
    assert.equal(res.summary, "Ran 1 command and used 2 tools")
    assert.equal(res.hasFailure, true)
  })

  it("summarizes reasoning-only work as Thought / Thought (×N)", () => {
    assert.equal(summarizeWorkParts([{ type: "thinking", text: "hmm" }]).summary, "Thought")
    assert.equal(
      summarizeWorkParts([
        { type: "thinking", text: "first" },
        { type: "thinking", text: "second" },
      ]).summary,
      "Thought (×2)"
    )
  })
})

describe("groupAssistantParts (T3 Code turn-fold grouping)", () => {
  it("shows content-only errors after work once during streaming and replay", () => {
    const work: MessagePart[] = [{ type: "thinking", text: "Checking" }, tool("1", "read_file", {})]
    const error = { type: "text" as const, text: "Error: 429" }
    for (const isStreaming of [true, false]) {
      for (const text of ["", "   ", error.text]) {
        const segments = groupAssistantParts([...work, { type: "text", text }], {
          isStreaming,
          fallbackContent: error.text,
        })
        assert.deepEqual(
          segments.map((s) => (s.kind === "work" ? s.parts : s.part)),
          [work, error]
        )
      }
    }
  })

  it("groups tool calls separated by an intermediate text message into one collapsible section", () => {
    const parts: MessagePart[] = [
      { type: "thinking", text: "Checking files" },
      tool("1", "read_file", { path: "a.ts" }),
      { type: "text", text: "Let me check the second file as well." },
      tool("2", "read_file", { path: "b.ts" }),
      tool("3", "edit_file", { path: "a.ts" }),
      { type: "text", text: "I have updated a.ts to fix the issue." },
    ]

    const segments = groupAssistantParts(parts, { isStreaming: false })
    assert.equal(segments.length, 2)
    assert.equal(segments[0]!.kind, "work")
    assert.equal(segments[0]!.parts.length, 5)
    assert.equal(segments[1]!.kind, "part")
    assert.deepEqual(segments[1]!.part, {
      type: "text",
      text: "I have updated a.ts to fix the issue.",
    })

    // Inside the expanded fold, tools and intermediate text split cleanly in order
    const chunks = splitExpandedWorkParts(segments[0]!.parts)
    assert.deepEqual(
      chunks.map((c) => c.kind),
      ["tools", "text", "tools"]
    )
  })

  it("folds intermediate text during streaming once another tool call arrives, while keeping trailing text visible", () => {
    const midStream: MessagePart[] = [
      tool("1", "read_file", { path: "a.ts" }),
      { type: "text", text: "Let me run tests now." },
      tool("2", "run_command", { command: "npm test" }, "running"),
    ]
    const midSegments = groupAssistantParts(midStream, { isStreaming: true })
    assert.equal(midSegments.length, 1)
    assert.equal(midSegments[0]!.kind, "work")
    assert.equal(midSegments[0]!.parts.length, 3)

    const trailingStream: MessagePart[] = [...midStream, { type: "text", text: "All tests pass!" }]
    const trailingSegments = groupAssistantParts(trailingStream, { isStreaming: true })
    assert.equal(trailingSegments.length, 2)
    assert.equal(trailingSegments[0]!.kind, "work")
    assert.equal(trailingSegments[1]!.kind, "part")
  })

  it("retains text immediately before an ask_user card outside the fold", () => {
    const parts: MessagePart[] = [
      tool("1", "read_file", { path: "a.ts" }),
      { type: "text", text: "Before I continue, which option do you prefer?" },
      {
        type: "ask_user",
        requestId: "req-1",
        questions: ["Pick A or B"],
        status: "pending",
      },
    ]

    const segments = groupAssistantParts(parts, { isStreaming: false })
    assert.deepEqual(
      segments.map((s) => (s.kind === "work" ? "work" : s.part.type)),
      ["work", "text", "ask_user"]
    )
  })

  it("retains a substantive earlier answer when the terminal reply is only a short sign-off", () => {
    const substantive =
      "Here is a thorough explanation of the root cause and the exact changes made across the codebase. " +
      "First, we identified the race condition in the event loop. Second, we refactored the state reducer " +
      "so updates apply atomically without losing intermediate tool output."
    const parts: MessagePart[] = [
      tool("1", "edit_file", { path: "a.ts" }),
      { type: "text", text: substantive },
      tool("2", "thread_organize", {}),
      { type: "text", text: "All set!" },
    ]

    const segments = groupAssistantParts(parts, { isStreaming: false })
    assert.deepEqual(
      segments.map((s) => (s.kind === "work" ? "work" : s.part.type)),
      ["work", "text", "work", "text"]
    )
  })
})

describe("ACP tool classification and labels", () => {
  it("classifies ACP 'File <path>' reads as read even when path segments contain web/docs/edit/shell/browser", () => {
    const paths = [
      [
        "File ../t3code/apps/web/src/components/DiffPanel.tsx",
        "D:\\Projects\\t3code\\apps\\web\\src\\components\\DiffPanel.tsx",
      ],
      ["File ../t3code/docs/internals/10_web-ui.md", "D:\\Projects\\t3code\\docs\\internals\\10_web-ui.md"],
      [
        "File ../t3code/apps/web/src/components/FileEditor.tsx",
        "D:\\Projects\\t3code\\apps\\web\\src\\components\\FileEditor.tsx",
      ],
      [
        "File ../t3code/patches/@pierre__diffs@1.7.0-beta.4.patch",
        "D:\\Projects\\t3code\\patches\\@pierre__diffs@1.7.0-beta.4.patch",
      ],
      [
        "File features/workspace/workspace-shell.tsx",
        "D:\\projects\\In-Flo\\features\\workspace\\workspace-shell.tsx",
      ],
      [
        "File features/workspace/explorer/file-browser-panel.tsx",
        "D:\\projects\\In-Flo\\features\\workspace\\explorer\\file-browser-panel.tsx",
      ],
      [
        "File server/tools/coding/coding-tools.ts",
        "D:\\projects\\In-Flo\\server\\tools\\coding\\coding-tools.ts",
      ],
    ] as const

    for (const [name, fullPath] of paths) {
      const part = tool("id", name, { Path: fullPath })
      assert.equal(classifyToolAction(part), "read", `expected read for ${name}`)
      assert.equal(extractFilePathFromArgs(part.args), fullPath.replace(/\\/g, "/"))
      const label = formatToolActionLabel(part, false)
      assert.equal(label.verb, "Read")
      assert.equal(label.filePath, fullPath.replace(/\\/g, "/"))
    }
  })

  it("classifies ACP 'File <path>' with edit/write args as edit and prefers structured ACP kind", () => {
    const editPart = tool("e1", "File ../t3code/apps/web/src/App.tsx", {
      Path: "D:\\Projects\\t3code\\apps\\web\\src\\App.tsx",
      Target: "old",
      Replacement: "new",
    })
    assert.equal(classifyToolAction(editPart), "edit")
    assert.equal(formatToolActionLabel(editPart, false).verb, "Edited")

    const writePart = tool("w1", "File ../t3code/apps/web/src/New.tsx", {
      Path: "D:\\Projects\\t3code\\apps\\web\\src\\New.tsx",
      Content: "export {}",
    })
    assert.equal(classifyToolAction(writePart), "edit")
    assert.equal(formatToolActionLabel(writePart, false).verb, "Wrote")

    const kindReadPart: ToolCallPart = {
      ...tool("k1", "apps/web/src/index.ts", { Path: "D:\\Projects\\t3code\\apps\\web\\src\\index.ts" }),
      kind: "read",
    }
    assert.equal(classifyToolAction(kindReadPart), "read")
  })

  it("classifies ACP shell calls using CommandLine even when command text contains 'tools'", () => {
    const cmd = "git status --short; Get-ChildItem server/tools"
    const part = tool("c1", cmd, { CommandLine: cmd, WaitMsBeforeAsync: 5000 })
    assert.equal(classifyToolAction(part), "command")
    assert.equal(extractCommandFromArgs(part.args), cmd)
    const label = formatToolActionLabel(part, false)
    assert.equal(label.verb, "Ran")
    assert.equal(label.target, cmd)
  })

  it("pairs same-run or optimistic turns and extracts handoff dividers", () => {
    const base = { threadId: "t1", content: "", parts: [], createdAt: "2026-01-01T00:00:00.000Z" }
    const divider = {
      type: "handoff_divider" as const,
      fromAgentName: "OpenCode",
      toAgentName: "Built-in Agent",
      strategy: "delta_since_target_last_seen" as const,
      coveredTurns: 1,
      omittedItems: 0,
    }
    const user: AgentMessage = { ...base, id: "u1", role: "user", runId: "r1" }
    const optimisticUser: AgentMessage = { ...base, id: "u-temp", role: "user" }
    const assistant: AgentMessage = {
      ...base,
      id: "a1",
      role: "assistant",
      runId: "r1",
      parts: [divider, { type: "text", text: "Done" }],
    }
    const otherRunAssistant: AgentMessage = { ...base, id: "a2", role: "assistant", runId: "r2" }

    assert.equal(isPairedTurnAssistant(user, assistant), true)
    assert.equal(isPairedTurnAssistant(optimisticUser, assistant), true)
    assert.equal(isPairedTurnAssistant(user, otherRunAssistant), false)
    assert.equal(isPairedTurnAssistant(undefined, assistant), false)
    assert.deepEqual(getHandoffDividerParts(assistant), [divider])
    assert.deepEqual(getHandoffDividerParts(otherRunAssistant), [])
  })
})
