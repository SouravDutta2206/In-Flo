import { getDb, stmt } from "@/server/db"
import { composerCitationId, findComposerCitations, isPdfCitation } from "@/shared/chat/composer-citation"
import type { CitationRegistry } from "@/server/agent/turns/citation-registry"
import { CHUNK_OVERLAP } from "@/server/rag/ingestion/chunking"

export interface RetrievedChunk {
  content: string
  score: number
  url: string
  filename: string
  fileId: string
  page: number
  bankName?: string
  snippet: string
}

function pageUrl(filename: string, page: number, bankName?: string) {
  return `${bankName ? `bank://${bankName}/` : ""}${filename}#page=${page}`
}

function pageKey(fileId: string, page: number) {
  return `file:${fileId}:${page}`
}

function snippet(text: string) {
  return text.replace(/\s+/g, " ").trim().slice(0, 180)
}

// A selection is already evidence, even when its page has no indexed chunks.
export function registerPdfSources(prompt: string, citations: CitationRegistry) {
  const references: string[] = []
  let index = 0
  for (const { quote } of findComposerCitations(prompt)) {
    index++
    if (!isPdfCitation(quote)) continue
    const { relativePath, page, text } = quote
    const bank =
      "documentId" in quote
        ? (stmt(
            getDb(),
            "SELECT b.name FROM document_files f JOIN document_banks b ON b.id = f.bank_id WHERE f.id = ?"
          ).get(quote.documentId) as { name: string } | undefined)
        : undefined
    const key =
      "documentId" in quote
        ? pageKey(quote.documentId, page)
        : JSON.stringify([quote.workspaceRoot, relativePath, page])
    const id = citations.add(
      {
        url: pageUrl(relativePath, page, bank?.name),
        title: relativePath,
        snippet: snippet(text),
        pdf: { ...quote, text: snippet(text) },
        selected: true,
        fileId: "documentId" in quote ? quote.documentId : undefined,
      },
      { key, selected: true }
    )
    references.push(`${composerCitationId(quote, index)} → [${id}]`)
  }
  return references.length
    ? `Cite the selected PDF passages inline using these source numbers: ${references.join(", ")}.\n`
    : ""
}

export function formatRagContext(chunks: RetrievedChunk[], citations: CitationRegistry) {
  return chunks
    .map((chunk) => {
      const id = citations.add(
        {
          url: chunk.url,
          title: chunk.filename,
          fileId: chunk.fileId,
          score: Number(chunk.score.toFixed(3)),
          snippet: chunk.snippet,
          ...(/\.pdf$/i.test(chunk.filename) && {
            pdf: {
              kind: "pdf" as const,
              documentId: chunk.fileId,
              relativePath: chunk.filename,
              page: chunk.page,
              text: chunk.snippet,
            },
          }),
        },
        { key: pageKey(chunk.fileId, chunk.page) }
      )
      const label = chunk.bankName ? `${chunk.bankName} / ${chunk.filename}` : chunk.filename
      return `[${id}] Source: ${label} (Page ${chunk.page})\n${chunk.content}`
    })
    .join("\n\n---\n\n")
}

export type Passage = {
  id: string
  file_id: string
  filename: string
  bank: string | null
  page: number
  chunk_index: number
  content: string
}
export const SELECT_PASSAGE = `SELECT c.id,c.file_id,c.filename,c.page,c.chunk_index,c.content,b.name AS bank
  FROM document_chunks c LEFT JOIN document_banks b ON b.id=c.bank_id`

function joinText(left: string, right: string) {
  const section = left.match(/^Section: .*\n/)?.[0]
  if (section && right.startsWith(section)) right = right.slice(section.length)
  for (let n = Math.min(CHUNK_OVERLAP, left.length, right.length); n >= 8; n--) {
    if (left.endsWith(right.slice(0, n))) return left + right.slice(n)
  }
  return left + "\n" + right
}

type Hit = Passage & { score: number }

// Reserve space for ranked hits first, then expand their immediate neighborhoods.
// A page boundary always starts a new source, even inside a continuous window.
export function buildContext(hits: Hit[], budget: number, limit: number, expand = true) {
  const chosen = new Map<string, Hit>()
  const seen = new Set<string>()
  let remaining = Math.floor(budget * 3.5)
  function take(hit: Hit) {
    const key = hit.file_id + ":" + hit.page + ":" + hit.content.trim().replace(/\s+/g, " ")
    if (chosen.has(hit.id) || (expand && seen.has(key)) || remaining <= 0 || chosen.size >= limit) return
    const cost = hit.filename.length + (hit.bank?.length ?? 0) + 50
    if (remaining <= cost) return
    if (hit.content.length + cost > remaining && chosen.size) return
    const content = hit.content.slice(0, remaining - cost)
    chosen.set(hit.id, { ...hit, content })
    seen.add(key)
    remaining -= content.length + cost
  }
  // Leave room for context around the strongest matches before filling the tail.
  const seeds = expand ? Math.max(1, Math.ceil(limit / 2)) : limit
  for (const hit of hits) {
    take(hit)
    if (chosen.size >= seeds || (expand && remaining < budget * 1.5)) break
  }
  if (expand) {
    const neighbors = stmt(
      getDb(),
      SELECT_PASSAGE + " WHERE c.file_id=? AND c.chunk_index IN (?,?) ORDER BY c.chunk_index"
    )
    for (const hit of [...chosen.values()].slice(0, 3)) {
      if (chosen.size >= limit || remaining < 60) break
      const section = (text: string) => text.match(/^Section: .*/)?.[0]
      const rows = neighbors.all(hit.file_id, hit.chunk_index - 1, hit.chunk_index + 1) as Passage[]
      for (const row of rows) {
        if (Math.abs(row.page - hit.page) <= 1 && section(row.content) === section(hit.content))
          take({ ...row, score: hit.score * 0.9 })
      }
    }
  }
  if (expand) for (const hit of hits) take(hit)
  const windows: RetrievedChunk[] = []
  let previous: Hit | undefined
  for (const hit of [...chosen.values()].sort(
    (a, b) => a.file_id.localeCompare(b.file_id) || a.chunk_index - b.chunk_index
  )) {
    const last = windows.at(-1)
    if (
      last &&
      previous?.file_id === hit.file_id &&
      last.page === hit.page &&
      previous.chunk_index + 1 === hit.chunk_index
    ) {
      last.content = joinText(last.content, hit.content)
      if (hit.score > last.score) {
        last.score = hit.score
        last.snippet = snippet(hit.content)
      }
    } else {
      windows.push({
        fileId: hit.file_id,
        filename: hit.filename,
        page: hit.page,
        bankName: hit.bank ?? undefined,
        content: hit.content,
        score: hit.score,
        snippet: snippet(hit.content),
        url: pageUrl(hit.filename, hit.page, hit.bank ?? undefined),
      })
    }
    previous = hit
  }
  return windows.sort((a, b) => b.score - a.score)
}
