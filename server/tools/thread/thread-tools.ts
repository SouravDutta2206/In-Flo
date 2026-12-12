import { Type } from "typebox"
import type { AgentTool } from "@/server/agent/engine"
import { getThreadRecentMessages, listThreads, searchThreadsFts, updateThreadMetadata } from "@/server/db"
import { clampInt, defineTool, textResult, truncateOutput } from "@/server/tools/shared/helpers"

export function createThreadTools(): AgentTool<any>[] {
  return [
    defineTool({
      name: "thread_search",
      label: "Search Threads",
      description: "Search past conversations (titles and message contents) using SQLite full-text search.",
      parameters: Type.Object({
        query: Type.String({ description: "Keywords or phrase to search for." }),
        limit: Type.Optional(Type.Number({ description: "Max results (default 10)." })),
      }),
      async execute(_id, params) {
        const q = String(params.query || "").trim()
        const results = searchThreadsFts(q, clampInt(params.limit, 10, 1, 50))
        if (results.length === 0) return textResult(`No threads matched "${q}".`, { results: [] })
        return textResult(
          results
            .map(
              (r, i) =>
                `${i + 1}. [${r.space}] "${r.threadTitle}" (id: ${r.threadId}, updated: ${r.updatedAt})${r.snippet ? `\n   Snippet: ${r.snippet}` : ""}`
            )
            .join("\n"),
          { results }
        )
      },
    }),
    defineTool({
      name: "thread_list",
      label: "List Threads",
      description: "List recent conversation threads, optionally filtered by space ('chat' or 'code').",
      parameters: Type.Object({
        space: Type.Optional(Type.Union([Type.Literal("chat"), Type.Literal("code")])),
        limit: Type.Optional(Type.Number({ description: "Max threads to return (default 15)." })),
      }),
      async execute(_id, params) {
        const threads = listThreads(params.space, clampInt(params.limit, 15, 1, 50))
        if (threads.length === 0) return textResult("No threads found.", { threads: [] })
        return textResult(
          threads
            .map(
              (t, i) =>
                `${i + 1}. [${t.space}]${t.pinned ? " [pinned]" : ""} "${t.title}" (id: ${t.id}, updated: ${t.updatedAt})`
            )
            .join("\n"),
          { threads }
        )
      },
    }),
    defineTool({
      name: "thread_read",
      label: "Read Thread",
      description: "Read messages from a prior thread by its threadId to reference earlier context.",
      parameters: Type.Object({
        threadId: Type.String({ description: "The ID of the thread to read." }),
        maxMessages: Type.Optional(
          Type.Number({ description: "Max recent messages to include (default 12)." })
        ),
      }),
      async execute(_id, params) {
        const threadId = String(params.threadId || "").trim()
        if (!threadId) return textResult("Thread not found: (empty threadId)")
        const msgs = getThreadRecentMessages(threadId, clampInt(params.maxMessages, 12, 1, 40))
        if (msgs.length === 0)
          return textResult(`No messages found for thread: ${threadId}`, { threadId, messageCount: 0 })
        const body = msgs
          .map(
            (m) =>
              `### ${m.role.toUpperCase()} (${m.createdAt})\n${truncateOutput(m.content || "", 2000, "...")}`
          )
          .join("\n\n")
        return textResult(`Thread: ${threadId}\n\n${body}`, { threadId, messageCount: msgs.length })
      },
    }),
    defineTool({
      name: "thread_organize",
      label: "Organize Thread",
      description: "Rename, pin/unpin, or archive a thread by its threadId.",
      parameters: Type.Object({
        threadId: Type.String(),
        title: Type.Optional(Type.String()),
        pinned: Type.Optional(Type.Boolean()),
        archived: Type.Optional(Type.Boolean()),
      }),
      async execute(_id, params) {
        const updated = updateThreadMetadata(String(params.threadId || ""), {
          title: typeof params.title === "string" ? params.title : undefined,
          pinned: typeof params.pinned === "boolean" ? params.pinned : undefined,
          archived: typeof params.archived === "boolean" ? params.archived : undefined,
        })
        if (!updated) return textResult(`Thread not found: ${params.threadId}`)
        return textResult(
          `Updated thread "${updated.title}" (pinned=${updated.pinned}, archived=${updated.archived}).`,
          { threadId: updated.id }
        )
      },
    }),
  ]
}
