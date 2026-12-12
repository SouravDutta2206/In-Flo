import { Type } from "typebox"
import type { AgentTool } from "@/server/agent/engine"
import { fetchWebPage, searchWeb } from "@/server/web/search"
import type { CitationRegistry } from "@/server/agent/turns/citation-registry"
import type { SourceItem } from "@/shared/contracts/chat/messages"
import { clampInt, defineTool, textResult } from "@/server/tools/shared/helpers"
import { syncSources } from "@/server/tools/shared/sync-sources"

export function createWebTools(opts: {
  tavilyApiKey: string
  citations: CitationRegistry
  onSourcesUpdated?: (sources: Record<string, SourceItem>) => void
}): AgentTool<any>[] {
  return [
    defineTool({
      name: "web_search",
      label: "Web Search",
      description:
        "Search the live web (DuckDuckGo with Tavily fallback). Returns numbered results [N] with titles, URLs, and snippets. Cite sources inline as [N]. Use web_fetch to read a promising URL in full.",
      parameters: Type.Object({
        query: Type.String({ description: "Search query string." }),
        max_results: Type.Optional(
          Type.Number({ description: "Maximum number of results to return (default 6, max 10)." })
        ),
      }),
      async execute(_id, params, signal) {
        const { results, provider } = await searchWeb({
          query: params.query,
          maxResults: clampInt(params.max_results, 6, 1, 10),
          tavilyApiKey: opts.tavilyApiKey,
          signal,
        })
        if (results.length === 0)
          return textResult("No web results found. Try rephrasing the query.", { provider, count: 0 })
        const lines = results.map(
          (r) =>
            `[${opts.citations.add({ url: r.url, title: r.title, snippet: r.snippet })}] ${r.title}\nURL: ${r.url}\nSnippet: ${r.snippet}`
        )
        const sources = syncSources(opts.citations, opts.onSourcesUpdated)
        return textResult(
          `Web Search Results (via ${provider}):\n\n${lines.join("\n\n")}\n\nCite relevant facts using [N] matching the numbers above.`,
          { provider, count: results.length, sources }
        )
      },
    }),
    defineTool({
      name: "web_fetch",
      label: "Fetch Web Page",
      description:
        "Fetch a specific web page URL and extract its readable Markdown content. Registers a citation ID [N] for inline citations.",
      parameters: Type.Object({
        url: Type.String({ description: "Full http:// or https:// URL to fetch." }),
      }),
      async execute(_id, params, signal) {
        const page = await fetchWebPage(params.url, 10_000, signal)
        const id = opts.citations.add({
          url: page.url,
          title: page.title,
          snippet: page.markdown.replace(/\s+/g, " ").slice(0, 180),
        })
        const sources = syncSources(opts.citations, opts.onSourcesUpdated)
        return textResult(`[${id}] ${page.title}\nURL: ${page.url}\n\n${page.markdown}`, {
          url: page.url,
          title: page.title,
          sources,
        })
      },
    }),
  ]
}
