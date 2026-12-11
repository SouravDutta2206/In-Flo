import { Type } from "typebox"
import type { AgentTool } from "@/server/agent/engine"
import { getDocumentBank } from "@/server/db"
import { indexFileIntoBank, queryDocuments } from "@/server/rag/documents"
import { fetchWebPage, searchWeb } from "@/server/web/search"
import type { CitationRegistry } from "@/server/agent/runtime-store"
import type { SourceItem, UploadedFileContext } from "@/types/agent"
import { clampInt, defineTool, textResult } from "@/server/tools/helpers"

function syncSources(citations: CitationRegistry, onSourcesUpdated?: (sources: Record<string, SourceItem>) => void) {
  const sources = citations.getAll()
  onSourcesUpdated?.(sources)
  return sources
}

export function createWebTools(opts: {
  tavilyApiKey: string
  citations: CitationRegistry
  onSourcesUpdated?: (sources: Record<string, SourceItem>) => void
}): AgentTool<any>[] {
  return [
    defineTool({
      name: "web_search", label: "Web Search",
      description: "Search the live web (DuckDuckGo with Tavily fallback). Returns numbered results [N] with titles, URLs, and snippets. Cite sources inline as [N]. Use web_fetch to read a promising URL in full.",
      parameters: Type.Object({
        query: Type.String({ description: "Search query string." }),
        max_results: Type.Optional(Type.Number({ description: "Maximum number of results to return (default 6, max 10)." })),
      }),
      async execute(_id, params, signal) {
        const { results, provider } = await searchWeb({ query: params.query, maxResults: clampInt(params.max_results, 6, 1, 10), tavilyApiKey: opts.tavilyApiKey, signal })
        if (results.length === 0) return textResult("No web results found. Try rephrasing the query.", { provider, count: 0 })
        const lines = results.map((r) => `[${opts.citations.add({ url: r.url, title: r.title, snippet: r.snippet })}] ${r.title}\nURL: ${r.url}\nSnippet: ${r.snippet}`)
        const sources = syncSources(opts.citations, opts.onSourcesUpdated)
        return textResult(`Web Search Results (via ${provider}):\n\n${lines.join("\n\n")}\n\nCite relevant facts using [N] matching the numbers above.`, { provider, count: results.length, sources })
      },
    }),
    defineTool({
      name: "web_fetch", label: "Fetch Web Page",
      description: "Fetch a specific web page URL and extract its readable Markdown content. Registers a citation ID [N] for inline citations.",
      parameters: Type.Object({ url: Type.String({ description: "Full http:// or https:// URL to fetch." }) }),
      async execute(_id, params, signal) {
        const page = await fetchWebPage(params.url, 10_000, signal)
        const id = opts.citations.add({ url: page.url, title: page.title, snippet: page.markdown.replace(/\s+/g, " ").slice(0, 180) })
        const sources = syncSources(opts.citations, opts.onSourcesUpdated)
        return textResult(`[${id}] ${page.title}\nURL: ${page.url}\n\n${page.markdown}`, { url: page.url, title: page.title, sources })
      },
    }),
  ]
}

export function createDocumentTools(opts: {
  selectedBankIds: string[]
  attachedFiles: UploadedFileContext[]
  citations: CitationRegistry
  onSourcesUpdated?: (sources: Record<string, SourceItem>) => void
}): AgentTool<any>[] {
  const selectedBankIds = new Set(opts.selectedBankIds)
  return [
    defineTool({
      name: "list_documents", label: "List Documents",
      description: "List enabled Document Banks, their indexed files, and files attached to this conversation.",
      parameters: Type.Object({}),
      async execute() {
        const banks = Array.from(selectedBankIds, getDocumentBank).filter((bank) => bank !== null)
        const lines: string[] = banks.length > 0 ? ["## Enabled Document Banks"] : ["No Document Banks are enabled for this turn."]
        for (const b of banks) {
          lines.push(`- **${b.name}** (id: \`${b.id}\`) — ${b.files.length} file(s)`)
          for (const f of b.files) lines.push(`  - ${f.name} (${f.chunks} chunks, ~${f.tokens} tokens)`)
        }
        if (opts.attachedFiles.length > 0) {
          lines.push("\n## Attached Files in Current Chat", ...opts.attachedFiles.map((f) => `- ${f.name} (${f.chunks} chunks, ~${f.tokens} tokens)`))
        }
        return textResult(lines.join("\n"), { bankCount: banks.length, attachedCount: opts.attachedFiles.length })
      },
    }),
    defineTool({
      name: "search_documents", label: "Search Documents (RAG)",
      description: "Semantically search enabled Document Banks and attached files. Returns ranked chunks with page numbers and numbered citation IDs [N]. Always cite facts from retrieved chunks using [N].",
      parameters: Type.Object({
        query: Type.String({ description: "Semantic search query." }),
        bank_ids: Type.Optional(Type.Array(Type.String(), { description: "Optional subset of enabled bank IDs. Omit to search every enabled bank, or pass an empty list to search attachments only." })),
        top_k: Type.Optional(Type.Number({ description: "Number of top chunks to return (default 6, max 12)." })),
      }),
      async execute(_id, params) {
        const bankIds = params.bank_ids
          ? params.bank_ids.filter((id) => selectedBankIds.has(id))
          : Array.from(selectedBankIds)
        const fileIds = opts.attachedFiles.map((f) => f.id).filter(Boolean), filenames = opts.attachedFiles.map((f) => f.name).filter(Boolean)
        if (!bankIds.length && !fileIds.length && !filenames.length) {
          return textResult("No enabled Document Banks or attached files are available to search.", { count: 0 })
        }
        const chunks = await queryDocuments({ query: params.query, bankIds, fileIds, filenames, topK: clampInt(params.top_k, 6, 1, 12) })
        if (chunks.length === 0) return textResult("No relevant passages found in indexed documents.", { count: 0 })
        const blocks = chunks.map((c) => {
          const id = opts.citations.add({ url: c.url, title: c.filename, score: Number(c.score.toFixed(3)), snippet: c.snippet })
          return `[${id}] ${c.bankName ? `${c.bankName} / ` : ""}${c.filename} (Page ${c.page}) (relevance: ${c.score.toFixed(2)})\n${c.content}`
        })
        const sources = syncSources(opts.citations, opts.onSourcesUpdated)
        return textResult(`Retrieved Document Passages:\n\n${blocks.join("\n\n---\n\n")}\n\nCite passages inline using [N] matching the numbers above.`, { count: chunks.length, sources })
      },
    }),
    defineTool({
      name: "save_to_document_bank", label: "Save Note to Bank",
      description: "Save a markdown document or distilled research note into a persistent Document Bank and immediately index it for future RAG retrieval.",
      executionMode: "sequential",
      parameters: Type.Object({
        bank_id: Type.String({ description: "Target Document Bank ID (use list_documents to find)." }),
        filename: Type.String({ description: "Filename ending in .md or .txt (e.g., 'architecture-notes.md')." }),
        content: Type.String({ description: "Markdown or text content to store and index." }),
      }),
      async execute(_id, params) {
        const safeName = /\.(md|txt)$/.test(params.filename) ? params.filename : `${params.filename}.md`
        const { bank, file } = await indexFileIntoBank(params.bank_id, safeName, Buffer.from(params.content, "utf-8"))
        return textResult(`Saved and indexed "${file.name}" into bank "${bank.name}" (${file.chunks} chunks, ~${file.tokens} tokens).`, { bankId: bank.id, file })
      },
    }),
  ]
}
