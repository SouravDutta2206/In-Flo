import { Type } from "typebox"
import type { AgentTool } from "@earendil-works/pi-agent-core"
import { listDocumentBanks } from "@/server/db"
import { indexFileIntoBank, queryDocuments } from "@/server/rag/documents"
import { fetchWebPage, searchWeb } from "@/server/web/search"
import type { CitationRegistry } from "@/server/agent/runtime-store"
import type { SourceItem, UploadedFileContext } from "@/types/agent"

export function createWebTools(opts: {
  tavilyApiKey: string
  citations: CitationRegistry
  onSourcesUpdated?: (sources: Record<string, SourceItem>) => void
}): AgentTool<any>[] {
  const webSearchTool: AgentTool<any> = {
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
    async execute(_toolCallId, params, signal) {
      const { results, provider } = await searchWeb({
        query: params.query,
        maxResults: params.max_results ?? 6,
        tavilyApiKey: opts.tavilyApiKey,
        signal,
      })

      if (results.length === 0) {
        return {
          content: [{ type: "text", text: "No web results found. Try rephrasing the query." }],
          details: { provider, count: 0 },
        }
      }

      const lines = results.map((r) => {
        const id = opts.citations.add({
          url: r.url,
          title: r.title,
          snippet: r.snippet,
        })
        return `[${id}] ${r.title}\nURL: ${r.url}\nSnippet: ${r.snippet}`
      })

      const allSources = opts.citations.getAll()
      opts.onSourcesUpdated?.(allSources)

      return {
        content: [
          {
            type: "text",
            text: `Web Search Results (via ${provider}):\n\n${lines.join("\n\n")}\n\nCite relevant facts using [N] matching the numbers above.`,
          },
        ],
        details: { provider, count: results.length, sources: allSources },
      }
    },
  }

  const webFetchTool: AgentTool<any> = {
    name: "web_fetch",
    label: "Fetch Web Page",
    description:
      "Fetch a specific web page URL and extract its readable Markdown content. Registers a citation ID [N] for inline citations.",
    parameters: Type.Object({
      url: Type.String({ description: "Full http:// or https:// URL to fetch." }),
    }),
    async execute(_toolCallId, params, signal) {
      const page = await fetchWebPage(params.url, 10_000, signal)
      const id = opts.citations.add({
        url: page.url,
        title: page.title,
        snippet: page.markdown.replace(/\s+/g, " ").slice(0, 180),
      })
      const allSources = opts.citations.getAll()
      opts.onSourcesUpdated?.(allSources)

      return {
        content: [
          {
            type: "text",
            text: `[${id}] ${page.title}\nURL: ${page.url}\n\n${page.markdown}`,
          },
        ],
        details: { url: page.url, title: page.title, sources: allSources },
      }
    },
  }

  return [webSearchTool, webFetchTool]
}

export function createDocumentTools(opts: {
  selectedBankIds: string[]
  attachedFiles: UploadedFileContext[]
  citations: CitationRegistry
  onSourcesUpdated?: (sources: Record<string, SourceItem>) => void
}): AgentTool<any>[] {
  const listDocsTool: AgentTool<any> = {
    name: "list_documents",
    label: "List Documents",
    description:
      "List all available persistent Document Banks, their indexed files, and any files attached to this conversation.",
    parameters: Type.Object({}),
    async execute() {
      const banks = listDocumentBanks()
      const lines: string[] = []

      if (banks.length > 0) {
        lines.push("## Persistent Document Banks")
        for (const b of banks) {
          const active = opts.selectedBankIds.includes(b.id) ? " [ACTIVE]" : ""
          lines.push(`- **${b.name}** (id: \`${b.id}\`)${active} — ${b.files.length} file(s)`)
          for (const f of b.files) {
            lines.push(`  - ${f.name} (${f.chunks} chunks, ~${f.tokens} tokens)`)
          }
        }
      } else {
        lines.push("No persistent document banks exist yet.")
      }

      if (opts.attachedFiles.length > 0) {
        lines.push("\n## Attached Files in Current Chat")
        for (const f of opts.attachedFiles) {
          lines.push(`- ${f.name} (${f.chunks} chunks, ~${f.tokens} tokens)`)
        }
      }

      return {
        content: [{ type: "text", text: lines.join("\n") }],
        details: { bankCount: banks.length, attachedCount: opts.attachedFiles.length },
      }
    },
  }

  const searchDocsTool: AgentTool<any> = {
    name: "search_documents",
    label: "Search Documents (RAG)",
    description:
      "Semantically search indexed Document Banks and attached files. Returns ranked chunks with page numbers and numbered citation IDs [N]. Always cite facts from retrieved chunks using [N].",
    parameters: Type.Object({
      query: Type.String({ description: "Semantic search query." }),
      bank_ids: Type.Optional(
        Type.Array(Type.String(), {
          description:
            "Optional specific bank IDs to search. Defaults to all active document banks (or all banks if none explicitly selected).",
        })
      ),
      top_k: Type.Optional(
        Type.Number({ description: "Number of top chunks to return (default 6, max 12)." })
      ),
    }),
    async execute(_toolCallId, params) {
      const allBanks = listDocumentBanks()
      const targetBankIds =
        params.bank_ids && params.bank_ids.length > 0
          ? params.bank_ids
          : opts.selectedBankIds.length > 0
            ? opts.selectedBankIds
            : allBanks.map((b) => b.id)

      const fileIds = opts.attachedFiles.map((f) => f.id).filter(Boolean)
      const filenames = opts.attachedFiles.map((f) => f.name).filter(Boolean)

      if (targetBankIds.length === 0 && fileIds.length === 0 && filenames.length === 0) {
        return {
          content: [
            {
              type: "text",
              text: "No document banks or uploaded files are available to search.",
            },
          ],
          details: { count: 0 },
        }
      }

      const chunks = await queryDocuments({
        query: params.query,
        bankIds: targetBankIds,
        fileIds,
        filenames,
        topK: Math.min(Math.max(Number(params.top_k || 6), 1), 12),
      })

      if (chunks.length === 0) {
        return {
          content: [{ type: "text", text: "No relevant passages found in indexed documents." }],
          details: { count: 0 },
        }
      }

      const blocks = chunks.map((chunk) => {
        const id = opts.citations.add({
          url: chunk.url,
          title: chunk.filename,
          score: Number(chunk.score.toFixed(3)),
          snippet: chunk.snippet,
        })
        const loc = chunk.bankName
          ? `${chunk.bankName} / ${chunk.filename} (Page ${chunk.page})`
          : `${chunk.filename} (Page ${chunk.page})`
        return `[${id}] ${loc} (relevance: ${chunk.score.toFixed(2)})\n${chunk.content}`
      })

      const allSources = opts.citations.getAll()
      opts.onSourcesUpdated?.(allSources)

      return {
        content: [
          {
            type: "text",
            text: `Retrieved Document Passages:\n\n${blocks.join("\n\n---\n\n")}\n\nCite passages inline using [N] matching the numbers above.`,
          },
        ],
        details: { count: chunks.length, sources: allSources },
      }
    },
  }

  const saveToBankTool: AgentTool<any> = {
    name: "save_to_document_bank",
    label: "Save Note to Bank",
    description:
      "Save a markdown document or distilled research note into a persistent Document Bank and immediately index it for future RAG retrieval.",
    executionMode: "sequential",
    parameters: Type.Object({
      bank_id: Type.String({ description: "Target Document Bank ID (use list_documents to find)." }),
      filename: Type.String({ description: "Filename ending in .md or .txt (e.g., 'architecture-notes.md')." }),
      content: Type.String({ description: "Markdown or text content to store and index." }),
    }),
    async execute(_toolCallId, params) {
      const safeName = params.filename.endsWith(".md") || params.filename.endsWith(".txt")
        ? params.filename
        : `${params.filename}.md`
      const { bank, file } = await indexFileIntoBank(
        params.bank_id,
        safeName,
        Buffer.from(params.content, "utf-8")
      )
      return {
        content: [
          {
            type: "text",
            text: `Saved and indexed "${file.name}" into bank "${bank.name}" (${file.chunks} chunks, ~${file.tokens} tokens).`,
          },
        ],
        details: { bankId: bank.id, file },
      }
    },
  }

  return [listDocsTool, searchDocsTool, saveToBankTool]
}
