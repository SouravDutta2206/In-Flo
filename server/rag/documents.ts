import crypto from "node:crypto"
import { v4 as uuidv4 } from "uuid"
import { getDb, getDocumentBank } from "@/server/db"
import {
  cosineSimilarity,
  deserializeEmbedding,
  embedQuery,
  embedTexts,
  serializeEmbedding,
} from "@/server/rag/embeddings"
import type { DocumentBank, DocumentBankFile, SourceItem, UploadedFileContext } from "@/types/agent"

const CHUNK_SIZE = 800
const CHUNK_OVERLAP = 80
const DEFAULT_TOP_K = 6

export interface RetrievedChunk {
  content: string
  score: number
  url: string
  filename: string
  page: number
  bankName?: string
  snippet: string
}

const TEXT_EXTENSIONS = new Set([
  ".txt",
  ".md",
  ".markdown",
  ".json",
  ".csv",
  ".ts",
  ".tsx",
  ".js",
  ".jsx",
  ".py",
  ".go",
  ".rs",
  ".java",
  ".c",
  ".cpp",
  ".h",
  ".css",
  ".html",
  ".xml",
  ".yaml",
  ".yml",
  ".toml",
  ".sql",
  ".sh",
  ".ps1",
])

export function isSupportedDocumentFilename(filename: string): boolean {
  const lower = filename.toLowerCase()
  if (lower.endsWith(".pdf")) return true
  for (const ext of TEXT_EXTENSIONS) {
    if (lower.endsWith(ext)) return true
  }
  return false
}

function cleanExtractedText(text: string): string {
  if (!text) return ""
  return text
    .replace(/[ \t]+/g, " ")
    .replace(/-\n/g, "")
    .replace(/(?<!\n)\n(?!\n)/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .replace(/ *\n */g, "\n")
    .split("\n")
    .map((line) => line.trim())
    .join("\n")
    .trim()
}

/** Recursive separator-aware chunker preserving paragraph/sentence boundaries. */
export function splitText(
  text: string,
  chunkSize = CHUNK_SIZE,
  chunkOverlap = CHUNK_OVERLAP
): string[] {
  const cleaned = text.trim()
  if (!cleaned) return []
  if (cleaned.length <= chunkSize) return [cleaned]

  const chunks: string[] = []
  let start = 0
  while (start < cleaned.length) {
    let end = Math.min(start + chunkSize, cleaned.length)
    if (end < cleaned.length) {
      // Prefer splitting on paragraph, newline, sentence, or space
      const slice = cleaned.slice(start, end)
      const breakIdx = Math.max(
        slice.lastIndexOf("\n\n"),
        slice.lastIndexOf("\n"),
        slice.lastIndexOf(". "),
        slice.lastIndexOf(" ")
      )
      if (breakIdx > chunkSize * 0.4) {
        end = start + breakIdx + 1
      }
    }
    const piece = cleaned.slice(start, end).trim()
    if (piece) chunks.push(piece)
    if (end >= cleaned.length) break
    start = Math.max(end - chunkOverlap, start + 1)
  }
  return chunks
}

/** Extract page-indexed text from PDF or text/code files. */
export async function extractDocumentPages(
  filename: string,
  buffer: Buffer
): Promise<Array<{ page: number; text: string }>> {
  const lower = filename.toLowerCase()

  if (lower.endsWith(".pdf")) {
    const { extractText } = await import("unpdf")
    const uint8 = new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength)
    const result = await extractText(uint8, { mergePages: false })
    const pages: Array<{ page: number; text: string }> = []
    const pageTexts = Array.isArray(result.text) ? result.text : [String(result.text || "")]
    pageTexts.forEach((raw, idx) => {
      const cleaned = cleanExtractedText(raw)
      if (cleaned) {
        pages.push({ page: idx + 1, text: cleaned })
      }
    })
    return pages
  }

  // Plain text / Markdown / Code files
  const decoded = buffer.toString("utf-8").trim()
  if (!decoded) return []
  // Split long text files into logical ~4000-char virtual pages so page citations stay useful
  if (decoded.length <= 4000) {
    return [{ page: 1, text: decoded }]
  }
  const virtualPages = splitText(decoded, 4000, 0)
  return virtualPages.map((text, idx) => ({ page: idx + 1, text }))
}

function buildChunksFromPages(pages: Array<{ page: number; text: string }>): {
  chunks: Array<{ page: number; chunkIndex: number; content: string }>
  tokens: number
} {
  const chunks: Array<{ page: number; chunkIndex: number; content: string }> = []
  let totalChars = 0
  let globalIdx = 0

  for (const p of pages) {
    totalChars += p.text.length
    const pageChunks = splitText(p.text, CHUNK_SIZE, CHUNK_OVERLAP)
    for (const content of pageChunks) {
      chunks.push({ page: p.page, chunkIndex: globalIdx++, content })
    }
  }

  return { chunks, tokens: Math.max(1, Math.ceil(totalChars / 4)) }
}

function chunkHash(prefix: string, filename: string, page: number, chunkIndex: number): string {
  return crypto
    .createHash("sha256")
    .update(`${prefix}:${filename}:${page}:${chunkIndex}`)
    .digest("hex")
    .slice(0, 32)
}

/** Index an uploaded file into a persistent Document Bank. */
export async function indexFileIntoBank(
  bankId: string,
  filename: string,
  buffer: Buffer
): Promise<{ bank: DocumentBank; file: DocumentBankFile }> {
  const db = getDb()
  const bank = getDocumentBank(bankId)
  if (!bank) throw new Error("Document bank not found")

  const pages = await extractDocumentPages(filename, buffer)
  if (pages.length === 0) {
    throw new Error(`Could not extract text from ${filename}`)
  }

  const { chunks, tokens } = buildChunksFromPages(pages)
  if (chunks.length === 0) {
    throw new Error(`No text chunks generated from ${filename}`)
  }

  const embeddings = await embedTexts(chunks.map((c) => c.content))
  const now = new Date().toISOString()

  // Remove existing file with same name in this bank (re-upload case)
  db.prepare("DELETE FROM document_files WHERE bank_id = ? AND name = ?").run(bankId, filename)

  const fileId = uuidv4()
  db.prepare(`
    INSERT INTO document_files (id, bank_id, thread_id, name, tokens, chunks, uploaded_at)
    VALUES (?, ?, NULL, ?, ?, ?, ?)
  `).run(fileId, bankId, filename, tokens, chunks.length, now)

  const insertChunk = db.prepare(`
    INSERT INTO document_chunks (id, file_id, bank_id, thread_id, filename, page, chunk_index, content, embedding)
    VALUES (?, ?, ?, NULL, ?, ?, ?, ?, ?)
  `)

  for (let i = 0; i < chunks.length; i++) {
    const c = chunks[i]
    insertChunk.run(
      chunkHash(fileId, filename, c.page, c.chunkIndex),
      fileId,
      bankId,
      filename,
      c.page,
      c.chunkIndex,
      c.content,
      serializeEmbedding(embeddings[i])
    )
  }

  db.prepare("UPDATE document_banks SET updated_at = ? WHERE id = ?").run(now, bankId)

  const updatedBank = getDocumentBank(bankId)!
  const fileInfo: DocumentBankFile = {
    id: fileId,
    name: filename,
    tokens,
    chunks: chunks.length,
    uploadedAt: now,
  }
  return { bank: updatedBank, file: fileInfo }
}

/** Delete a single file (and its chunks via CASCADE) from a Document Bank. */
export function deleteFileFromBank(bankId: string, filename: string): DocumentBank | null {
  const db = getDb()
  db.prepare("DELETE FROM document_files WHERE bank_id = ? AND name = ?").run(bankId, filename)
  db.prepare("UPDATE document_banks SET updated_at = ? WHERE id = ?").run(
    new Date().toISOString(),
    bankId
  )
  return getDocumentBank(bankId)
}

/** Index a temporary chat-attached file into the SQLite vector store. */
export async function indexChatAttachment(
  filename: string,
  buffer: Buffer,
  threadId?: string | null
): Promise<UploadedFileContext> {
  const db = getDb()
  const pages = await extractDocumentPages(filename, buffer)
  if (pages.length === 0) {
    throw new Error(`Could not extract text from ${filename}`)
  }

  const { chunks, tokens } = buildChunksFromPages(pages)
  const embeddings = await embedTexts(chunks.map((c) => c.content))
  const now = new Date().toISOString()

  // Remove duplicate attachment with same filename (bank_id IS NULL)
  if (threadId) {
    db.prepare(
      "DELETE FROM document_files WHERE bank_id IS NULL AND thread_id = ? AND name = ?"
    ).run(threadId, filename)
  } else {
    db.prepare("DELETE FROM document_files WHERE bank_id IS NULL AND name = ?").run(filename)
  }

  const fileId = uuidv4()
  db.prepare(`
    INSERT INTO document_files (id, bank_id, thread_id, name, tokens, chunks, uploaded_at)
    VALUES (?, NULL, ?, ?, ?, ?, ?)
  `).run(fileId, threadId ?? null, filename, tokens, chunks.length, now)

  const insertChunk = db.prepare(`
    INSERT INTO document_chunks (id, file_id, bank_id, thread_id, filename, page, chunk_index, content, embedding)
    VALUES (?, ?, NULL, ?, ?, ?, ?, ?, ?)
  `)

  for (let i = 0; i < chunks.length; i++) {
    const c = chunks[i]
    insertChunk.run(
      chunkHash(fileId, filename, c.page, c.chunkIndex),
      fileId,
      threadId ?? null,
      filename,
      c.page,
      c.chunkIndex,
      c.content,
      serializeEmbedding(embeddings[i])
    )
  }

  return {
    id: fileId,
    name: filename,
    tokens,
    chunks: chunks.length,
    status: "uploaded",
  }
}

export function clearChatAttachments(threadId?: string | null): void {
  const db = getDb()
  if (threadId) {
    db.prepare("DELETE FROM document_files WHERE bank_id IS NULL AND thread_id = ?").run(threadId)
  } else {
    db.prepare("DELETE FROM document_files WHERE bank_id IS NULL").run()
  }
}

export function deleteChatAttachment(fileIdOrName: string): void {
  const db = getDb()
  db.prepare("DELETE FROM document_files WHERE bank_id IS NULL AND (id = ? OR name = ?)").run(
    fileIdOrName,
    fileIdOrName
  )
}

/** Lightweight lexical overlap boost so exact filenames/terms rank strongly alongside dense cosine. */
function lexicalBoost(query: string, content: string): number {
  const qTokens = query
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length >= 3)
  if (qTokens.length === 0) return 0
  const lower = content.toLowerCase()
  let hits = 0
  for (const tok of qTokens) {
    if (lower.includes(tok)) hits++
  }
  return (hits / qTokens.length) * 0.15
}

/**
 * Semantic + lexical hybrid query across Document Banks and/or chat-attached files.
 * Returns chunks with `bank://BankName/file.pdf#page=N` or `file.pdf#page=N` URLs
 * matching In-Flo's in-UI CitationLink and SourcesFooter components.
 */
export async function queryDocuments(opts: {
  query: string
  bankIds?: string[]
  filenames?: string[]
  fileIds?: string[]
  topK?: number
}): Promise<RetrievedChunk[]> {
  const db = getDb()
  const topK = opts.topK ?? DEFAULT_TOP_K
  const bankIds = opts.bankIds?.filter(Boolean) || []
  const filenames = opts.filenames?.filter(Boolean) || []
  const fileIds = opts.fileIds?.filter(Boolean) || []

  if (bankIds.length === 0 && filenames.length === 0 && fileIds.length === 0) {
    return []
  }

  // Resolve bank names for bank:// URL formatting
  const bankNameMap = new Map<string, string>()
  if (bankIds.length > 0) {
    const placeholders = bankIds.map(() => "?").join(",")
    const rows = db
      .prepare(`SELECT id, name FROM document_banks WHERE id IN (${placeholders})`)
      .all(...bankIds) as Array<{ id: string; name: string }>
    for (const r of rows) bankNameMap.set(r.id, r.name)
  }

  const conditions: string[] = []
  const params: Array<string> = []

  if (bankIds.length > 0) {
    conditions.push(`bank_id IN (${bankIds.map(() => "?").join(",")})`)
    params.push(...bankIds)
  }
  if (fileIds.length > 0) {
    conditions.push(`(bank_id IS NULL AND file_id IN (${fileIds.map(() => "?").join(",")}))`)
    params.push(...fileIds)
  } else if (filenames.length > 0) {
    conditions.push(`(bank_id IS NULL AND filename IN (${filenames.map(() => "?").join(",")}))`)
    params.push(...filenames)
  }

  if (conditions.length === 0) return []

  const rows = db
    .prepare(
      `SELECT id, bank_id, filename, page, content, embedding
       FROM document_chunks
       WHERE ${conditions.join(" OR ")}`
    )
    .all(...params) as Array<{
    id: string
    bank_id: string | null
    filename: string
    page: number
    content: string
    embedding: Uint8Array
  }>

  if (rows.length === 0) return []

  const qVec = await embedQuery(opts.query)

  const scored: RetrievedChunk[] = rows.map((r) => {
    const vec = deserializeEmbedding(r.embedding)
    const sim = cosineSimilarity(qVec, vec)
    const score = Math.max(0, Math.min(1, sim + lexicalBoost(opts.query, r.content)))
    const bankName = r.bank_id ? bankNameMap.get(r.bank_id) || "Document Bank" : undefined
    const url = bankName
      ? `bank://${bankName}/${r.filename}#page=${r.page}`
      : `${r.filename}#page=${r.page}`
    const snippet = r.content.replace(/\s+/g, " ").trim().slice(0, 180)
    return {
      content: r.content,
      score,
      url,
      filename: r.filename,
      page: r.page,
      bankName,
      snippet,
    }
  })

  scored.sort((a, b) => b.score - a.score)
  return scored.slice(0, topK)
}

/** Format retrieved chunks into numbered [1], [2] RAG context + SourceItem map for UI citations. */
export function formatRagContext(
  chunks: RetrievedChunk[],
  startIndex = 1
): { context: string; sources: Record<string, SourceItem> } {
  const sources: Record<string, SourceItem> = {}
  const blocks: string[] = []

  chunks.forEach((chunk, i) => {
    const id = String(startIndex + i)
    sources[id] = {
      url: chunk.url,
      title: chunk.filename,
      score: Number(chunk.score.toFixed(3)),
      snippet: chunk.snippet,
    }
    const label = chunk.bankName
      ? `${chunk.bankName} / ${chunk.filename} (Page ${chunk.page})`
      : `${chunk.filename} (Page ${chunk.page})`
    blocks.push(`[${id}] Source: ${label}\n${chunk.content}`)
  })

  return {
    context: blocks.join("\n\n---\n\n"),
    sources,
  }
}
