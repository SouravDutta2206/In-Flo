import { Type } from "typebox"
import type { AgentTool } from "@/server/agent/engine"
import { buildContext } from "@/server/rag/retrieval/context"
import { pageRows } from "@/server/rag/retrieval/search"
import { getDb, stmt, getDocumentBank } from "@/server/db"
import { formatRagContext, indexFileIntoBank, queryDocuments } from "@/server/rag/documents"
import type { CitationRegistry } from "@/server/agent/turns/citation-registry"
import type { SourceItem } from "@/shared/contracts/chat/messages"
import type { UploadedFileContext } from "@/shared/contracts/documents"
import { clampInt, defineTool, syncSources, textResult } from "@/server/tools/shared/helpers"

export function createDocumentTools(opts: {
  selectedBankIds: string[]
  attachedFiles: UploadedFileContext[]
  citations: CitationRegistry
  onSourcesUpdated?: (sources: Record<string, SourceItem>) => void
}): AgentTool[] {
  const selectedBankIds = new Set(opts.selectedBankIds)
  const fileIds = () => opts.attachedFiles.map((f) => f.id)
  const allowedFile = (id: string): { id: string; name: string } | undefined => {
    const attachedIds = fileIds()
    if (!opts.selectedBankIds.length && !attachedIds.length) return undefined
    const row = stmt(getDb(), "SELECT id, name, bank_id FROM document_files WHERE id = ?").get(id) as
      { id: string; name: string; bank_id: string | null } | undefined
    if (!row) return undefined
    if (row.bank_id ? selectedBankIds.has(row.bank_id) : attachedIds.includes(row.id)) {
      return { id: row.id, name: row.name }
    }
    return undefined
  }
  const unavailable = () =>
    textResult("File unavailable. Use list_documents to find an enabled file ID.", { count: 0 })
  function passages(chunks: ReturnType<typeof buildContext>, continuation = "") {
    if (!chunks.length) return textResult("No relevant passages found in indexed documents.", { count: 0 })
    const context = formatRagContext(chunks, opts.citations)
    const sources = syncSources(opts.citations, opts.onSourcesUpdated)
    return textResult(
      `Retrieved Document Passages:\n\n${context}\n\nCite passages inline using [N].${continuation}`,
      { count: chunks.length, sources }
    )
  }
  return [
    defineTool({
      name: "list_documents",
      label: "List Documents",
      description:
        "List enabled Document Banks, their indexed files, and files attached to this conversation.",
      parameters: Type.Object({}),
      async execute() {
        const banks = Array.from(selectedBankIds, getDocumentBank).filter((bank) => bank !== null)
        const lines: string[] =
          banks.length > 0 ? ["## Enabled Document Banks"] : ["No Document Banks are enabled for this turn."]
        for (const b of banks) {
          lines.push(`- **${b.name}** (id: \`${b.id}\`) — ${b.files.length} file(s)`)
          for (const f of b.files)
            lines.push(`  - ${f.name} (file_id: ${f.id}, ${f.chunks} chunks, ~${f.tokens} tokens)`)
        }
        if (opts.attachedFiles.length > 0) {
          lines.push(
            "\n## Attached Files in Current Chat",
            ...opts.attachedFiles.map(
              (f) => `- ${f.name} (file_id: ${f.id}, ${f.chunks} chunks, ~${f.tokens} tokens)`
            )
          )
        }
        return textResult(lines.join("\n"), {
          bankCount: banks.length,
          attachedCount: opts.attachedFiles.length,
        })
      },
    }),
    defineTool({
      name: "search_documents",
      label: "Search Documents (RAG)",
      description:
        "Semantically search enabled Document Banks and attached files. Returns ranked chunks with page numbers and numbered citation IDs [N]. Always cite facts from retrieved chunks using [N].",
      parameters: Type.Object({
        query: Type.String({ description: "Semantic search query." }),
        bank_ids: Type.Optional(
          Type.Array(Type.String(), {
            description:
              "Optional subset of enabled bank IDs. Omit to search every enabled bank, or pass an empty list to search attachments only.",
          })
        ),
        top_k: Type.Optional(Type.Number({ description: "Optional limit on chunks (1–20)." })),
      }),
      async execute(_id, params) {
        const bankIds = params.bank_ids
          ? params.bank_ids.filter((id) => selectedBankIds.has(id))
          : Array.from(selectedBankIds)
        return passages(
          await queryDocuments({
            query: params.query,
            bankIds,
            fileIds: fileIds(),
            topK: clampInt(params.top_k, 20, 1, 20),
          })
        )
      },
    }),
    defineTool({
      name: "get_document_outline",
      label: "Document Outline",
      description:
        "List indexed page or section previews with chunk offsets. Use a file_id from list_documents.",
      parameters: Type.Object({
        file_id: Type.String(),
        offset: Type.Optional(Type.Integer({ minimum: 0 })),
      }),
      async execute(_id, { file_id, offset = 0 }) {
        const file = allowedFile(file_id)
        if (!file) return unavailable()
        const rows = stmt(
          getDb(),
          `SELECT page,chunk_index,substr(content,1,120) AS preview
          FROM document_chunks WHERE file_id=? AND chunk_index>=? ORDER BY chunk_index LIMIT 81`
        ).all(file_id, offset) as { page: number; chunk_index: number; preview: string }[]
        const entries = new Map<string, number>()
        for (const row of rows.slice(0, 80)) {
          const label = `p. ${row.page} · ${row.preview.split("\n")[0]}`
          if (!entries.has(label)) entries.set(label, row.chunk_index)
        }
        return textResult(
          [
            file.name,
            ...Array.from(entries, ([label, index]) => `offset ${index} · ${label}`),
            rows[80] ? `Continue with offset ${rows[80].chunk_index}` : "End of index.",
          ].join("\n"),
          { count: entries.size }
        )
      },
    }),
    defineTool({
      name: "read_document",
      label: "Read Document",
      description:
        "Read indexed text from a file_id in list_documents. Pages are 1-based. Continue long reads with the returned chunk offset.",
      parameters: Type.Object({
        file_id: Type.String(),
        page: Type.Optional(Type.Integer({ minimum: 1 })),
        end_page: Type.Optional(Type.Integer({ minimum: 1 })),
        offset: Type.Optional(Type.Integer({ minimum: 0 })),
      }),
      async execute(_id, { file_id, page, end_page, offset = 0 }) {
        if (!allowedFile(file_id)) return unavailable()
        const rows = pageRows(file_id, page ?? 1, end_page ?? page ?? Number.MAX_SAFE_INTEGER, offset)
        const hits = rows.slice(0, 10).map((row) => ({ ...row, score: 1 }))
        return passages(
          buildContext(hits, 5000, 10, false),
          rows[10] ? ` Continue with offset ${rows[10].chunk_index}.` : ""
        )
      },
    }),
    defineTool({
      name: "save_to_document_bank",
      label: "Save Note to Bank",
      description:
        "Save a markdown document or distilled research note into a persistent Document Bank and immediately index it for future RAG retrieval.",
      executionMode: "sequential",
      parameters: Type.Object({
        bank_id: Type.String({ description: "Target Document Bank ID (use list_documents to find)." }),
        filename: Type.String({
          description: "Filename ending in .md or .txt (e.g., 'architecture-notes.md').",
        }),
        content: Type.String({ description: "Markdown or text content to store and index." }),
      }),
      async execute(_id, params) {
        if (!selectedBankIds.has(params.bank_id)) throw new Error("Document bank is not enabled")
        const safeName = /\.(md|txt)$/.test(params.filename) ? params.filename : `${params.filename}.md`
        const { bank, file } = await indexFileIntoBank(
          params.bank_id,
          safeName,
          Buffer.from(params.content, "utf-8")
        )
        return textResult(
          `Saved and indexed "${file.name}" into bank "${bank.name}" (${file.chunks} chunks, ~${file.tokens} tokens).`,
          { bankId: bank.id, file }
        )
      },
    }),
  ]
}
