import { Type } from "typebox"
import type { AgentTool } from "@earendil-works/pi-agent-core"
import {
  getThreadWithMessages,
  listThreads,
  searchThreadsFts,
  updateThread,
} from "@/server/db"

export function createThreadTools(): AgentTool<any>[] {
  const threadSearchTool: AgentTool<any> = {
    name: "thread_search",
    label: "Search Threads",
    description:
      "Search past conversations (titles and message contents) using SQLite full-text search.",
    parameters: Type.Object({
      query: Type.String({ description: "Keywords or phrase to search for." }),
      limit: Type.Optional(Type.Number({ description: "Max results (default 10)." })),
    }),
    async execute(_toolCallId, params) {
      const q = String(params.query || "").trim()
      const limit = typeof params.limit === "number" ? params.limit : 10
      const results = searchThreadsFts(q, limit)
      if (results.length === 0) {
        return {
          content: [{ type: "text", text: `No threads matched "${q}".` }],
          details: { results: [] },
        }
      }
      const lines = results.map(
        (r, i) =>
          `${i + 1}. [${r.space}] "${r.threadTitle}" (id: ${r.threadId}, updated: ${r.updatedAt})${r.snippet ? `\n   Snippet: ${r.snippet}` : ""}`
      )
      return {
        content: [{ type: "text", text: lines.join("\n") }],
        details: { results },
      }
    },
  }

  const threadListTool: AgentTool<any> = {
    name: "thread_list",
    label: "List Threads",
    description: "List recent conversation threads, optionally filtered by space ('chat' or 'code').",
    parameters: Type.Object({
      space: Type.Optional(Type.Union([Type.Literal("chat"), Type.Literal("code")])),
      limit: Type.Optional(Type.Number({ description: "Max threads to return (default 15)." })),
    }),
    async execute(_toolCallId, params) {
      const limit = typeof params.limit === "number" ? Math.min(Math.max(params.limit, 1), 50) : 15
      const threads = listThreads({ space: params.space }).slice(0, limit)
      if (threads.length === 0) {
        return {
          content: [{ type: "text", text: "No threads found." }],
          details: { threads: [] },
        }
      }
      const lines = threads.map(
        (t, i) =>
          `${i + 1}. [${t.space}]${t.pinned ? " [pinned]" : ""} "${t.title}" (id: ${t.id}, updated: ${t.updatedAt})`
      )
      return {
        content: [{ type: "text", text: lines.join("\n") }],
        details: { threads },
      }
    },
  }

  const threadReadTool: AgentTool<any> = {
    name: "thread_read",
    label: "Read Thread",
    description: "Read messages from a prior thread by its threadId to reference earlier context.",
    parameters: Type.Object({
      threadId: Type.String({ description: "The ID of the thread to read." }),
      maxMessages: Type.Optional(
        Type.Number({ description: "Max recent messages to include (default 12)." })
      ),
    }),
    async execute(_toolCallId, params) {
      const thread = getThreadWithMessages(String(params.threadId || ""))
      if (!thread) {
        return {
          content: [{ type: "text", text: `Thread not found: ${params.threadId}` }],
          details: {},
        }
      }
      const maxMsgs =
        typeof params.maxMessages === "number"
          ? Math.min(Math.max(params.maxMessages, 1), 40)
          : 12
      const msgs = (thread.messages || []).slice(-maxMsgs)
      const body = msgs
        .map((m) => `### ${m.role.toUpperCase()} (${m.createdAt})\n${(m.content || "").slice(0, 2000)}`)
        .join("\n\n")
      return {
        content: [
          {
            type: "text",
            text: `Thread: "${thread.title}" (${thread.space})\n\n${body || "(No messages)"}`,
          },
        ],
        details: { threadId: thread.id, messageCount: msgs.length },
      }
    },
  }

  const threadOrganizeTool: AgentTool<any> = {
    name: "thread_organize",
    label: "Organize Thread",
    description: "Rename, pin/unpin, or archive a thread by its threadId.",
    parameters: Type.Object({
      threadId: Type.String(),
      title: Type.Optional(Type.String()),
      pinned: Type.Optional(Type.Boolean()),
      archived: Type.Optional(Type.Boolean()),
    }),
    async execute(_toolCallId, params) {
      const updated = updateThread(String(params.threadId || ""), {
        title: typeof params.title === "string" ? params.title : undefined,
        pinned: typeof params.pinned === "boolean" ? params.pinned : undefined,
        archived: typeof params.archived === "boolean" ? params.archived : undefined,
      })
      if (!updated) {
        return {
          content: [{ type: "text", text: `Thread not found: ${params.threadId}` }],
          details: {},
        }
      }
      return {
        content: [
          {
            type: "text",
            text: `Updated thread "${updated.title}" (pinned=${updated.pinned}, archived=${updated.archived}).`,
          },
        ],
        details: { threadId: updated.id },
      }
    },
  }

  return [threadSearchTool, threadListTool, threadReadTool, threadOrganizeTool]
}