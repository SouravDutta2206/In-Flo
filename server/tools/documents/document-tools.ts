import { Type } from "typebox"
import type { AgentTool } from "@/server/agent/engine"
import { readAttachmentPages } from "@/server/attachments/attachment-sidecar"
import { buildDocumentOutline } from "@/server/documents/extraction/document-pages"
import { buildContext } from "@/server/rag/retrieval/context"
import { pageRows } from "@/server/rag/retrieval/search"
import { getChatAttachmentMeta, getDb, getDocumentBank, stmt, type ChatDocumentMetaRecord } from "@/server/db"
import { formatRagContext, indexFileIntoBank, queryDocuments } from "@/server/rag/documents"
import type { CitationRegistry } from "@/server/agent/turns/citation-registry"
import type { SourceItem } from "@/shared/contracts/chat/messages"
import type { UploadedFileContext } from "@/shared/contracts/documents"
import { clampInt, defineTool, syncSources, textResult } from "@/server/tools/shared/helpers"

const READ_DOCUMENT_MAX_CHARS = 20_000
const GREP_MAX_PATTERN_CHARS = 200
const GREP_CONTEXT_LINES = 2
const GREP_MAX_LINE_CHARS = 500
const GREP_MAX_OUTPUT_CHARS = 20_000
const GREP_SEPARATOR = "\n\n---\n\n"
const OUTLINE_PAGE_LIMIT = 80

type ResolvedToolFile =
  | {
      kind: "chat"
      id: string
      name: string
      storageExt: string | null
      meta: ChatDocumentMetaRecord | null
    }
  | {
      kind: "bank"
      id: string
      name: string
    }
  | {
      kind: "released"
      name: string
    }

function parseLiteralOrTerms(pattern: string, caseSensitive: boolean): string[] {
  const seen = new Set<string>()
  const terms: string[] = []
  for (const part of pattern.split("|")) {
    const trimmed = part.trim()
    if (!trimmed) continue
    const normalized = caseSensitive ? trimmed : trimmed.toLowerCase()
    if (!seen.has(normalized)) {
      seen.add(normalized)
      terms.push(normalized)
    }
  }
  return terms
}

function grepSnippetLine(line: string, terms: string[], caseSensitive: boolean): string {
  if (line.length <= GREP_MAX_LINE_CHARS) return line
  const haystack = caseSensitive ? line : line.toLowerCase()
  const term = terms.find((term) => haystack.includes(term))
  const center = term ? haystack.indexOf(term) + Math.floor(term.length / 2) : 0
  const width = GREP_MAX_LINE_CHARS - 6 // Reserve space for both ellipses.
  const start = Math.max(0, Math.min(center - Math.floor(width / 2), line.length - width))
  const end = start + width
  return (start ? "..." : "") + line.slice(start, end) + (end < line.length ? "..." : "")
}

export function createDocumentTools(opts: {
  selectedBankIds: string[]
  attachedFiles?: UploadedFileContext[]
  getAttachedFiles?: () => UploadedFileContext[]
  citations: CitationRegistry
  onSourcesUpdated?: (sources: Record<string, SourceItem>) => void
}): AgentTool[] {
  const selectedBankIds = new Set(opts.selectedBankIds)
  const getActiveAttached = (): UploadedFileContext[] =>
    opts.getAttachedFiles ? opts.getAttachedFiles() : (opts.attachedFiles ?? [])

  const resolveAllowedFile = (id: string): ResolvedToolFile | undefined => {
    const active = getActiveAttached()
    const matchedActive = active.find((f) => f.id === id)
    if (matchedActive) {
      const meta = getChatAttachmentMeta(id)
      if (meta && meta.attachmentState === "released") {
        return { kind: "released", name: meta.name }
      }
      return {
        kind: "chat",
        id: matchedActive.id,
        name: meta?.name ?? matchedActive.name,
        storageExt: meta?.storageExt ?? matchedActive.storageExt ?? null,
        meta,
      }
    }

    const dbRow = stmt(
      getDb(),
      "SELECT id, name, bank_id, attachment_state FROM document_files WHERE id = ?"
    ).get(id) as
      { id: string; name: string; bank_id: string | null; attachment_state: string | null } | undefined
    if (!dbRow) return undefined
    if (dbRow.bank_id && selectedBankIds.has(dbRow.bank_id)) {
      return { kind: "bank", id: dbRow.id, name: dbRow.name }
    }
    if (dbRow.bank_id === null && dbRow.attachment_state === "released") {
      return { kind: "released", name: dbRow.name }
    }
    return undefined
  }

  const unavailable = (resolved?: ResolvedToolFile) =>
    resolved?.kind === "released"
      ? textResult(`Attachment "${resolved.name}" was released by the user.`, { count: 0 })
      : textResult("File unavailable. Use list_documents to find an enabled file ID.", { count: 0 })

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
        "List enabled Document Banks, their indexed files, and active files attached to this conversation.",
      parameters: Type.Object({}),
      async execute() {
        const banks = Array.from(selectedBankIds, getDocumentBank).filter((bank) => bank !== null)
        const activeFiles = getActiveAttached()
        const lines: string[] =
          banks.length > 0 ? ["## Enabled Document Banks"] : ["No Document Banks are enabled for this turn."]
        for (const b of banks) {
          lines.push(`- **${b.name}** (id: \`${b.id}\`) — ${b.files.length} file(s)`)
          for (const f of b.files)
            lines.push(`  - ${f.name} (file_id: ${f.id}, ${f.chunks} chunks, ~${f.tokens} tokens)`)
        }
        if (activeFiles.length > 0) {
          lines.push(
            "\n## Attached Files in Current Chat",
            ...activeFiles.map((f) => {
              const countLabel =
                typeof f.pageCount === "number" && f.pageCount > 0
                  ? `${f.pageCount} pages`
                  : `${f.chunks} chunks`
              return `- ${f.name} (file_id: ${f.id}, ${countLabel}, ~${f.tokens} tokens)`
            })
          )
        }
        return textResult(lines.join("\n"), {
          bankCount: banks.length,
          attachedCount: activeFiles.length,
        })
      },
    }),
    defineTool({
      name: "search_documents",
      label: "Search Document Banks (RAG)",
      description:
        "Semantically search enabled Document Banks. Returns ranked chunks with page numbers and numbered citation IDs [N]. Always cite facts from retrieved chunks using [N]. For files attached to this chat, use grep_document, get_document_outline, or read_document.",
      parameters: Type.Object({
        query: Type.String({ description: "Semantic search query." }),
        bank_ids: Type.Optional(
          Type.Array(Type.String(), {
            description: "Optional subset of enabled Document Bank IDs. Omit to search every enabled bank.",
          })
        ),
        top_k: Type.Optional(Type.Number({ description: "Optional limit on chunks (1–20)." })),
      }),
      async execute(_id, params) {
        const bankIds = params.bank_ids
          ? params.bank_ids.filter((id) => selectedBankIds.has(id))
          : Array.from(selectedBankIds)
        if (bankIds.length === 0) {
          return textResult(
            "No Document Banks are enabled for this turn. For attached chat files, use grep_document, get_document_outline, or read_document.",
            { count: 0 }
          )
        }
        return passages(
          await queryDocuments({
            query: params.query,
            bankIds,
            fileIds: [],
            topK: clampInt(params.top_k, 20, 1, 20),
          })
        )
      },
    }),
    defineTool({
      name: "grep_document",
      label: "Search Inside Document",
      description:
        "Search an attached chat document or Document Bank file for literal terms or pipe-separated OR terms (e.g. 'mutex|lock|spinlock'). Returns matching lines with ±2 context lines, page numbers, and numbered citation IDs [N].",
      parameters: Type.Object({
        file_id: Type.String({ description: "File ID from [Turn Context] or list_documents." }),
        pattern: Type.String({
          description: "Literal search term or pipe-separated OR terms (e.g. 'revenue|ARR|margin').",
        }),
        case_sensitive: Type.Optional(Type.Boolean({ description: "Default false (case-insensitive)." })),
        max_matches: Type.Optional(
          Type.Integer({
            minimum: 1,
            maximum: 50,
            description: "Max matching excerpts to return (default 20).",
          })
        ),
      }),
      async execute(_id, params) {
        const file = resolveAllowedFile(params.file_id)
        if (!file || file.kind === "released") {
          return unavailable(file)
        }

        const caseSensitive = Boolean(params.case_sensitive)
        const maxMatches = clampInt(params.max_matches, 20, 1, 50)
        const normalizedPattern = (params.pattern || "").slice(0, GREP_MAX_PATTERN_CHARS)
        const terms = parseLiteralOrTerms(normalizedPattern, caseSensitive)
        if (terms.length === 0) {
          return textResult("Pattern must contain at least one non-empty search term.", { count: 0 })
        }

        let pages: Array<{ page: number; markdown: string }> = []
        if (file.kind === "chat" && file.storageExt !== null) {
          pages = readAttachmentPages(file.id, file.name, file.storageExt) ?? []
        } else {
          const rows = stmt(
            getDb(),
            "SELECT page, content FROM document_chunks WHERE file_id = ? ORDER BY chunk_index ASC"
          ).all(file.id) as Array<{ page: number; content: string }>
          const byPage = new Map<number, string[]>()
          for (const row of rows) {
            const list = byPage.get(row.page) ?? []
            list.push(row.content)
            byPage.set(row.page, list)
          }
          pages = Array.from(byPage.entries())
            .sort((a, b) => a[0] - b[0])
            .map(([page, parts]) => ({ page, markdown: parts.join("\n\n") }))
        }

        const excerpts: string[] = []
        let totalMatches = 0
        const header = `${file.name} — matches for "${normalizedPattern}":\n\n`
        // Leave room for match counts, the budget notice and citation instructions.
        let remaining = GREP_MAX_OUTPUT_CHARS - header.length - 128
        let budgetReached = false

        for (const page of pages) {
          const lines = page.markdown.split("\n")
          for (let lineIdx = 0; lineIdx < lines.length; lineIdx++) {
            const rawLine = lines[lineIdx]!
            const haystack = caseSensitive ? rawLine : rawLine.toLowerCase()
            if (!terms.some((term) => haystack.includes(term))) continue
            totalMatches += 1
            if (budgetReached || excerpts.length >= maxMatches) continue

            const from = Math.max(0, lineIdx - GREP_CONTEXT_LINES)
            const to = Math.min(lines.length, lineIdx + GREP_CONTEXT_LINES + 1)
            const snippetLines = lines
              .slice(from, to)
              .map((line) => grepSnippetLine(line, terms, caseSensitive))
            const passage = ` [Page ${page.page}]\n${snippetLines.join("\n")}`
            const separatorLength = excerpts.length ? GREP_SEPARATOR.length : 0
            // Allow for a numeric citation before registering a source for the excerpt.
            if (excerpts.length && separatorLength + 12 + passage.length > remaining) {
              budgetReached = true
              continue
            }
            const citationId = opts.citations.add(
              {
                fileId: file.id,
                title: `${file.name} (Page ${page.page})`,
                url: `${file.name}#page=${page.page}`,
                snippet: snippetLines[lineIdx - from]!.trim().slice(0, 180),
              },
              { key: `file:${file.id}:${page.page}` }
            )
            const excerpt = `[${citationId}]${passage}`
            remaining -= separatorLength + excerpt.length
            excerpts.push(excerpt)
          }
        }

        if (totalMatches === 0) {
          return textResult(`No matches for "${normalizedPattern}" in ${file.name}.`, {
            count: 0,
            totalMatches: 0,
          })
        }

        const sources = syncSources(opts.citations, opts.onSourcesUpdated)
        const footer =
          totalMatches > excerpts.length
            ? `\n\nShowing ${excerpts.length} of ${totalMatches} total matches.${budgetReached ? " Character budget reached." : ""} Cite passages inline using [N].`
            : `\n\nFound ${totalMatches} match(es). Cite passages inline using [N].`
        return textResult(`${header}${excerpts.join(GREP_SEPARATOR)}${footer}`, {
          count: excerpts.length,
          totalMatches,
          sources,
        })
      },
    }),
    defineTool({
      name: "get_document_outline",
      label: "Document Outline",
      description:
        "List page or section previews for a document. Use a file_id from [Turn Context] or list_documents.",
      parameters: Type.Object({
        file_id: Type.String(),
        offset: Type.Optional(Type.Integer({ minimum: 0 })),
      }),
      async execute(_id, { file_id, offset = 0 }) {
        const file = resolveAllowedFile(file_id)
        if (!file || file.kind === "released") {
          return unavailable(file)
        }

        if (file.kind === "chat" && file.storageExt !== null) {
          let outline = file.meta?.outline ?? []
          if (outline.length === 0) {
            const pages = readAttachmentPages(file.id, file.name, file.storageExt) ?? []
            outline = buildDocumentOutline(pages)
          }
          const slice = outline.slice(offset, offset + OUTLINE_PAGE_LIMIT)
          const hasMore = offset + OUTLINE_PAGE_LIMIT < outline.length
          return textResult(
            [
              `${file.name} (${outline.length} page/section entries)`,
              ...slice.map((entry) => `p. ${entry.page} · ${entry.title} (${entry.chars} chars)`),
              hasMore ? `Continue with offset ${offset + OUTLINE_PAGE_LIMIT}` : "End of outline.",
            ].join("\n"),
            { count: slice.length, total: outline.length }
          )
        }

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
        "Read pages or sections from a file_id in [Turn Context] or list_documents. Pages are 1-based. Output is capped at 20,000 chars per call; continue long reads with the returned next_page and optional offset.",
      parameters: Type.Object({
        file_id: Type.String(),
        start_page: Type.Optional(Type.Integer({ minimum: 1 })),
        page: Type.Optional(Type.Integer({ minimum: 1 })),
        end_page: Type.Optional(Type.Integer({ minimum: 1 })),
        offset: Type.Optional(Type.Integer({ minimum: 0 })),
      }),
      async execute(_id, { file_id, start_page, page, end_page, offset = 0 }) {
        const file = resolveAllowedFile(file_id)
        if (!file || file.kind === "released") {
          return unavailable(file)
        }

        if (file.kind === "chat" && file.storageExt !== null) {
          const allPages = readAttachmentPages(file.id, file.name, file.storageExt)
          if (!allPages || allPages.length === 0) {
            return textResult(`No extractable text available in ${file.name}.`, { count: 0 })
          }
          const firstPage = start_page ?? page ?? 1
          const lastPage =
            end_page ?? (page !== undefined && start_page === undefined ? page : Number.MAX_SAFE_INTEGER)
          const selected = allPages.filter((p) => p.page >= firstPage && p.page <= lastPage)
          if (selected.length === 0) {
            return textResult(
              `No pages in range ${firstPage}..${lastPage === Number.MAX_SAFE_INTEGER ? "end" : lastPage} for ${file.name} (total pages: ${allPages.length}).`,
              { count: 0 }
            )
          }

          const blocks: string[] = []
          const prefix = "Retrieved Document Passages:\n\n"
          const suffix = "\n\nCite passages inline using [N]."
          const separator = "\n\n---\n\n"
          // Reserve the longest continuation before accepting any pages.
          const continuationBudget =
            ` Continue with start_page=${Number.MAX_SAFE_INTEGER}, offset=${Number.MAX_SAFE_INTEGER}.`.length
          let remaining = READ_DOCUMENT_MAX_CHARS - prefix.length - suffix.length - continuationBudget
          let nextPage: number | undefined
          let nextOffset: number | undefined

          for (let i = 0; i < selected.length; i++) {
            const entry = selected[i]!
            const charOffset = i === 0 ? Math.max(0, offset) : 0
            const remainingText = charOffset > 0 ? entry.markdown.slice(charOffset) : entry.markdown
            if (!remainingText) continue

            const source = ` Source: ${file.name.slice(0, 1024)} (Page ${entry.page})\n`
            if (blocks.length) {
              remaining -= separator.length
              // Avoid registering a citation for a page that won't fit.
              if (source.length + `[${Number.MAX_SAFE_INTEGER}]`.length + remainingText.length > remaining) {
                nextPage = entry.page
                break
              }
            }
            const cid = opts.citations.add(
              {
                fileId: file.id,
                title: `${file.name} (Page ${entry.page})`,
                url: `${file.name}#page=${entry.page}`,
                snippet: remainingText.replace(/\s+/g, " ").slice(0, 180),
              },
              { key: `file:${file.id}:${entry.page}` }
            )
            const header = `[${cid}]${source}`
            const slice = remainingText.slice(0, remaining - header.length)
            blocks.push(header + slice)
            remaining -= header.length + slice.length
            if (slice.length < remainingText.length) {
              nextPage = entry.page
              nextOffset = charOffset + slice.length
              break
            }
          }

          if (blocks.length === 0) {
            return textResult(`Offset ${offset} is past the end of page ${firstPage} in ${file.name}.`, {
              count: 0,
            })
          }

          const sources = syncSources(opts.citations, opts.onSourcesUpdated)
          const continuation =
            nextPage !== undefined
              ? nextOffset && nextOffset > 0
                ? ` Continue with start_page=${nextPage}, offset=${nextOffset}.`
                : ` Continue with start_page=${nextPage}.`
              : ""
          return textResult(prefix + blocks.join(separator) + suffix + continuation, {
            count: blocks.length,
            ...(nextPage !== undefined ? { next_page: nextPage } : {}),
            ...(nextOffset !== undefined && nextOffset > 0 ? { next_offset: nextOffset } : {}),
            sources,
          })
        }

        const firstPage = start_page ?? page ?? 1
        const lastPage = end_page ?? start_page ?? page ?? Number.MAX_SAFE_INTEGER
        const rows = pageRows(file_id, firstPage, lastPage, offset)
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
