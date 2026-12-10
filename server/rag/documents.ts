import crypto from "node:crypto"
import { v4 as uuidv4 } from "uuid"
import { getDb, getDocumentBank } from "@/server/db"
import {
  deserializeEmbedding,
  dotProduct,
  embedQuery,
  embedTexts,
  serializeEmbedding,
} from "@/server/rag/embeddings"
import type { DocumentBank, DocumentBankFile, SourceItem, UploadedFileContext } from "@/types/agent"

const CHUNK_SIZE = 800
const CHUNK_OVERLAP = 80
const DEFAULT_TOP_K = 6
const CANDIDATE_POOL = 40
const RRF_K = 60
const DENSE_WEIGHT = 0.65
const BM25_WEIGHT = 0.35
const MMR_LAMBDA = 0.78
const MIN_DENSE_RELEVANCE = 0.18
const FALLBACK_MIN_DENSE = 0.12

export interface RetrievedChunk {
  content: string
  score: number
  url: string
  filename: string
  page: number
  bankName?: string
  snippet: string
}

interface CachedChunkVec {
  id: string
  fileId: string
  bankId: string | null
  filename: string
  page: number
  chunkIndex: number
  vec: Float32Array
}

interface BuiltChunk {
  page: number
  chunkIndex: number
  content: string
  embedText: string
}

const globalForRag = globalThis as unknown as {
  __infloVectorCache?: Map<string, CachedChunkVec[]>
}

function getVectorCache(): Map<string, CachedChunkVec[]> {
  if (!globalForRag.__infloVectorCache) {
    globalForRag.__infloVectorCache = new Map<string, CachedChunkVec[]>()
  }
  return globalForRag.__infloVectorCache
}

export function invalidateVectorCache(opts?: {
  bankId?: string
  fileId?: string
  allAttachments?: boolean
  all?: boolean
}): void {
  const cache = getVectorCache()
  if (!opts || opts.all) {
    cache.clear()
    return
  }
  if (opts.bankId) {
    cache.delete(`bank:${opts.bankId}`)
  }
  if (opts.fileId) {
    cache.delete(`file:${opts.fileId}`)
  }
  if (opts.allAttachments) {
    for (const key of Array.from(cache.keys())) {
      if (key.startsWith("file:")) {
        cache.delete(key)
      }
    }
  }
}

function runInTransaction<T>(db: ReturnType<typeof getDb>, fn: () => T): T {
  db.exec("BEGIN IMMEDIATE")
  try {
    const result = fn()
    db.exec("COMMIT")
    return result
  } catch (err) {
    try {
      db.exec("ROLLBACK")
    } catch {
      // ignore rollback errors
    }
    throw err
  }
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

const CODE_EXTENSIONS = new Set([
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
  ".sql",
  ".sh",
  ".ps1",
])

const STOP_WORDS = new Set([
  "a",
  "an",
  "and",
  "are",
  "as",
  "at",
  "be",
  "by",
  "can",
  "did",
  "do",
  "does",
  "for",
  "from",
  "how",
  "in",
  "is",
  "it",
  "of",
  "on",
  "or",
  "that",
  "the",
  "this",
  "to",
  "was",
  "what",
  "when",
  "where",
  "which",
  "who",
  "why",
  "with",
])

export function isSupportedDocumentFilename(filename: string): boolean {
  const lower = filename.toLowerCase()
  if (lower.endsWith(".pdf")) return true
  for (const ext of TEXT_EXTENSIONS) {
    if (lower.endsWith(ext)) return true
  }
  return false
}

function isMarkdownFilename(filename: string): boolean {
  const lower = filename.toLowerCase()
  return lower.endsWith(".md") || lower.endsWith(".markdown")
}

function isCodeFilename(filename: string): boolean {
  const lower = filename.toLowerCase()
  for (const ext of CODE_EXTENSIONS) {
    if (lower.endsWith(ext)) return true
  }
  return false
}

function cleanExtractedText(text: string): string {
  if (!text) return ""
  return text
    .replace(/\r\n/g, "\n")
    .replace(/[ \t]+/g, " ")
    .replace(/-\n/g, "")
    // Keep newlines before list bullets/numbers and headings, flatten soft wraps
    .replace(/(?<!\n)\n(?!\n|[-*•]\s|\d+[.)]\s|#{1,6}\s)/g, " ")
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

/** Structure-aware Markdown chunker preserving heading breadcrumbs. */
function chunkMarkdownText(
  filename: string,
  text: string,
  page: number,
  startIndex: number
): BuiltChunk[] {
  const lines = text.replace(/\r\n/g, "\n").split("\n")
  const headingStack: Array<{ level: number; text: string }> = []
  const sections: Array<{ breadcrumb: string; body: string }> = []
  let currentLines: string[] = []
  let inFence = false

  const flushSection = () => {
    const body = currentLines.join("\n").trim()
    currentLines = []
    if (!body) return
    const breadcrumb = headingStack.map((h) => h.text).join(" > ")
    sections.push({ breadcrumb, body })
  }

  for (const line of lines) {
    const trimmed = line.trim()
    if (trimmed.startsWith("```") || trimmed.startsWith("~~~")) {
      inFence = !inFence
      currentLines.push(line)
      continue
    }

    if (!inFence) {
      const headingMatch = trimmed.match(/^(#{1,6})\s+(.+?)\s*#*$/)
      if (headingMatch) {
        flushSection()
        const level = headingMatch[1].length
        const title = headingMatch[2].trim()
        while (headingStack.length > 0 && headingStack[headingStack.length - 1].level >= level) {
          headingStack.pop()
        }
        headingStack.push({ level, text: title })
        continue
      }
    }
    currentLines.push(line)
  }
  flushSection()

  const chunks: BuiltChunk[] = []
  let idx = startIndex
  for (const section of sections) {
    const headerPrefix = section.breadcrumb ? `Section: ${section.breadcrumb}\n` : ""
    const maxBodyLen = Math.max(200, CHUNK_SIZE - headerPrefix.length)
    const pieces = splitText(section.body, maxBodyLen, CHUNK_OVERLAP)
    for (const piece of pieces) {
      const content = headerPrefix ? `${headerPrefix}${piece}` : piece
      const embedText = `${filename}${section.breadcrumb ? ` > ${section.breadcrumb}` : ""}\n${piece}`
      chunks.push({ page, chunkIndex: idx++, content, embedText })
    }
  }
  return chunks
}

/** Structure-aware code chunker preferring top-level declaration and block boundaries. */
function chunkCodeText(
  filename: string,
  text: string,
  page: number,
  startIndex: number
): BuiltChunk[] {
  const normalized = text.replace(/\r\n/g, "\n").trim()
  if (!normalized) return []

  const rawBlocks = normalized
    .split(
      /\n(?=(?:export\s+)?(?:default\s+)?(?:async\s+)?(?:function|class|interface|type|enum|def|fn|struct|impl|func|public|private|protected)\b)|\n{2,}/
    )
    .map((b) => b.trim())
    .filter(Boolean)

  const packed: string[] = []
  let current = ""
  for (const block of rawBlocks) {
    if (block.length > CHUNK_SIZE) {
      if (current) {
        packed.push(current)
        current = ""
      }
      packed.push(...splitText(block, CHUNK_SIZE, CHUNK_OVERLAP))
      continue
    }
    if (!current) {
      current = block
    } else if (current.length + 2 + block.length <= CHUNK_SIZE) {
      current = `${current}\n\n${block}`
    } else {
      packed.push(current)
      current = block
    }
  }
  if (current) packed.push(current)

  return packed.map((content, offset) => ({
    page,
    chunkIndex: startIndex + offset,
    content,
    embedText: `File: ${filename}\n${content}`,
  }))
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

export function buildChunksFromPages(
  filename: string,
  pages: Array<{ page: number; text: string }>
): {
  chunks: BuiltChunk[]
  tokens: number
} {
  const chunks: BuiltChunk[] = []
  let totalChars = 0
  let globalIdx = 0
  const isMd = isMarkdownFilename(filename)
  const isCode = isCodeFilename(filename)

  for (const p of pages) {
    totalChars += p.text.length
    if (isMd) {
      const mdChunks = chunkMarkdownText(filename, p.text, p.page, globalIdx)
      chunks.push(...mdChunks)
      globalIdx += mdChunks.length
    } else if (isCode) {
      const codeChunks = chunkCodeText(filename, p.text, p.page, globalIdx)
      chunks.push(...codeChunks)
      globalIdx += codeChunks.length
    } else {
      const pageChunks = splitText(p.text, CHUNK_SIZE, CHUNK_OVERLAP)
      for (const content of pageChunks) {
        chunks.push({
          page: p.page,
          chunkIndex: globalIdx++,
          content,
          embedText: `${filename} (Page ${p.page})\n${content}`,
        })
      }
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

function fileContentHash(buffer: Buffer): string {
  return crypto.createHash("sha256").update(buffer).digest("hex")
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

  const contentHash = fileContentHash(buffer)
  const existing = db
    .prepare(
      `SELECT id, name, tokens, chunks, uploaded_at
       FROM document_files
       WHERE bank_id = ? AND name = ? AND content_hash = ? AND chunks > 0
       LIMIT 1`
    )
    .get(bankId, filename, contentHash) as
    | { id: string; name: string; tokens: number; chunks: number; uploaded_at: string }
    | undefined

  if (existing) {
    return {
      bank,
      file: {
        id: existing.id,
        name: existing.name,
        tokens: existing.tokens,
        chunks: existing.chunks,
        uploadedAt: existing.uploaded_at,
      },
    }
  }

  const pages = await extractDocumentPages(filename, buffer)
  if (pages.length === 0) {
    throw new Error(`Could not extract text from ${filename}`)
  }

  const { chunks, tokens } = buildChunksFromPages(filename, pages)
  if (chunks.length === 0) {
    throw new Error(`No text chunks generated from ${filename}`)
  }

  const embeddings = await embedTexts(chunks.map((c) => c.embedText))
  const now = new Date().toISOString()
  let fileInfo: DocumentBankFile = {
    id: uuidv4(),
    name: filename,
    tokens,
    chunks: chunks.length,
    uploadedAt: now,
  }
  let wrote = false

  runInTransaction(db, () => {
    const concurrent = db
      .prepare(
        `SELECT id, name, tokens, chunks, uploaded_at
         FROM document_files
         WHERE bank_id = ? AND name = ? AND content_hash = ? AND chunks > 0
         LIMIT 1`
      )
      .get(bankId, filename, contentHash) as
      | { id: string; name: string; tokens: number; chunks: number; uploaded_at: string }
      | undefined

    if (concurrent) {
      fileInfo = {
        id: concurrent.id,
        name: concurrent.name,
        tokens: concurrent.tokens,
        chunks: concurrent.chunks,
        uploadedAt: concurrent.uploaded_at,
      }
      return
    }

    // Remove existing file with same name in this bank (re-upload case)
    db.prepare("DELETE FROM document_files WHERE bank_id = ? AND name = ?").run(bankId, filename)

    db.prepare(`
      INSERT INTO document_files (id, bank_id, thread_id, name, tokens, chunks, content_hash, uploaded_at)
      VALUES (?, ?, NULL, ?, ?, ?, ?, ?)
    `).run(fileInfo.id, bankId, filename, tokens, chunks.length, contentHash, now)

    const insertChunk = db.prepare(`
      INSERT INTO document_chunks (id, file_id, bank_id, thread_id, filename, page, chunk_index, content, embedding)
      VALUES (?, ?, ?, NULL, ?, ?, ?, ?, ?)
    `)

    for (let i = 0; i < chunks.length; i++) {
      const c = chunks[i]
      insertChunk.run(
        chunkHash(fileInfo.id, filename, c.page, c.chunkIndex),
        fileInfo.id,
        bankId,
        filename,
        c.page,
        c.chunkIndex,
        c.content,
        serializeEmbedding(embeddings[i])
      )
    }

    db.prepare("UPDATE document_banks SET updated_at = ? WHERE id = ?").run(now, bankId)
    wrote = true
  })

  if (wrote) {
    invalidateVectorCache({ bankId })
  }

  const updatedBank = getDocumentBank(bankId)!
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
  invalidateVectorCache({ bankId })
  return getDocumentBank(bankId)
}

/** Index a temporary chat-attached file into the SQLite vector store. */
export async function indexChatAttachment(
  filename: string,
  buffer: Buffer,
  threadId?: string | null
): Promise<UploadedFileContext> {
  const db = getDb()
  const contentHash = fileContentHash(buffer)
  const existing = (
    threadId
      ? db
          .prepare(
            `SELECT id, name, tokens, chunks
             FROM document_files
             WHERE bank_id IS NULL AND thread_id = ? AND name = ? AND content_hash = ? AND chunks > 0
             LIMIT 1`
          )
          .get(threadId, filename, contentHash)
      : db
          .prepare(
            `SELECT id, name, tokens, chunks
             FROM document_files
             WHERE bank_id IS NULL AND thread_id IS NULL AND name = ? AND content_hash = ? AND chunks > 0
             LIMIT 1`
          )
          .get(filename, contentHash)
  ) as { id: string; name: string; tokens: number; chunks: number } | undefined

  if (existing) {
    return {
      id: existing.id,
      name: existing.name,
      tokens: existing.tokens,
      chunks: existing.chunks,
      status: "uploaded",
    }
  }

  const pages = await extractDocumentPages(filename, buffer)
  if (pages.length === 0) {
    throw new Error(`Could not extract text from ${filename}`)
  }

  const { chunks, tokens } = buildChunksFromPages(filename, pages)
  const embeddings = await embedTexts(chunks.map((c) => c.embedText))
  const now = new Date().toISOString()
  let result: UploadedFileContext = {
    id: uuidv4(),
    name: filename,
    tokens,
    chunks: chunks.length,
    status: "uploaded",
  }
  let wrote = false

  runInTransaction(db, () => {
    const concurrent = (
      threadId
        ? db
            .prepare(
              `SELECT id, name, tokens, chunks
               FROM document_files
               WHERE bank_id IS NULL AND thread_id = ? AND name = ? AND content_hash = ? AND chunks > 0
               LIMIT 1`
            )
            .get(threadId, filename, contentHash)
        : db
            .prepare(
              `SELECT id, name, tokens, chunks
               FROM document_files
               WHERE bank_id IS NULL AND thread_id IS NULL AND name = ? AND content_hash = ? AND chunks > 0
               LIMIT 1`
            )
            .get(filename, contentHash)
    ) as { id: string; name: string; tokens: number; chunks: number } | undefined

    if (concurrent) {
      result = {
        id: concurrent.id,
        name: concurrent.name,
        tokens: concurrent.tokens,
        chunks: concurrent.chunks,
        status: "uploaded",
      }
      return
    }

    // Remove duplicate attachment with same filename in the same scope
    if (threadId) {
      db.prepare(
        "DELETE FROM document_files WHERE bank_id IS NULL AND thread_id = ? AND name = ?"
      ).run(threadId, filename)
    } else {
      db.prepare(
        "DELETE FROM document_files WHERE bank_id IS NULL AND thread_id IS NULL AND name = ?"
      ).run(filename)
    }

    db.prepare(`
      INSERT INTO document_files (id, bank_id, thread_id, name, tokens, chunks, content_hash, uploaded_at)
      VALUES (?, NULL, ?, ?, ?, ?, ?, ?)
    `).run(result.id, threadId ?? null, filename, tokens, chunks.length, contentHash, now)

    const insertChunk = db.prepare(`
      INSERT INTO document_chunks (id, file_id, bank_id, thread_id, filename, page, chunk_index, content, embedding)
      VALUES (?, ?, NULL, ?, ?, ?, ?, ?, ?)
    `)

    for (let i = 0; i < chunks.length; i++) {
      const c = chunks[i]
      insertChunk.run(
        chunkHash(result.id, filename, c.page, c.chunkIndex),
        result.id,
        threadId ?? null,
        filename,
        c.page,
        c.chunkIndex,
        c.content,
        serializeEmbedding(embeddings[i])
      )
    }
    wrote = true
  })

  if (wrote) {
    invalidateVectorCache({ allAttachments: true })
  }

  return result
}

export function clearChatAttachments(threadId?: string | null): void {
  const db = getDb()
  if (threadId) {
    db.prepare("DELETE FROM document_files WHERE bank_id IS NULL AND thread_id = ?").run(threadId)
  } else {
    db.prepare("DELETE FROM document_files WHERE bank_id IS NULL").run()
  }
  invalidateVectorCache({ allAttachments: true })
}

export function deleteChatAttachment(fileIdOrName: string): void {
  const db = getDb()
  db.prepare("DELETE FROM document_files WHERE bank_id IS NULL AND (id = ? OR name = ?)").run(
    fileIdOrName,
    fileIdOrName
  )
  invalidateVectorCache({ fileId: fileIdOrName, allAttachments: true })
}

/** Build a safe FTS5 OR-query from free-form user input. */
export function buildFts5Query(rawQuery: string): string | null {
  const rawTokens = rawQuery.match(/[\p{L}\p{M}\p{N}_]+/gu) ?? []
  const filtered = rawTokens
    .map((t) => t.toLowerCase())
    .filter((t) => t.length >= 2)

  if (filtered.length === 0) return null

  const nonStop = filtered.filter((t) => !STOP_WORDS.has(t))
  const terms = Array.from(new Set(nonStop.length > 0 ? nonStop : filtered)).slice(0, 12)
  if (terms.length === 0) return null

  return terms.map((t) => `"${t.replace(/"/g, "")}"`).join(" OR ")
}

function loadBankVectors(db: ReturnType<typeof getDb>, bankId: string): CachedChunkVec[] {
  const cache = getVectorCache()
  const key = `bank:${bankId}`
  const cached = cache.get(key)
  if (cached) return cached

  const rows = db
    .prepare(
      `SELECT id, file_id, bank_id, filename, page, chunk_index, embedding
       FROM document_chunks
       WHERE bank_id = ?`
    )
    .all(bankId) as Array<{
    id: string
    file_id: string
    bank_id: string | null
    filename: string
    page: number
    chunk_index: number
    embedding: Uint8Array
  }>

  const parsed: CachedChunkVec[] = rows.map((r) => ({
    id: r.id,
    fileId: r.file_id,
    bankId: r.bank_id,
    filename: r.filename,
    page: r.page,
    chunkIndex: r.chunk_index,
    vec: deserializeEmbedding(r.embedding),
  }))

  cache.set(key, parsed)
  return parsed
}

function loadAttachmentVectorsByFileId(
  db: ReturnType<typeof getDb>,
  fileId: string
): CachedChunkVec[] {
  const cache = getVectorCache()
  const key = `file:${fileId}`
  const cached = cache.get(key)
  if (cached) return cached

  const rows = db
    .prepare(
      `SELECT id, file_id, bank_id, filename, page, chunk_index, embedding
       FROM document_chunks
       WHERE bank_id IS NULL AND file_id = ?`
    )
    .all(fileId) as Array<{
    id: string
    file_id: string
    bank_id: string | null
    filename: string
    page: number
    chunk_index: number
    embedding: Uint8Array
  }>

  const parsed: CachedChunkVec[] = rows.map((r) => ({
    id: r.id,
    fileId: r.file_id,
    bankId: r.bank_id,
    filename: r.filename,
    page: r.page,
    chunkIndex: r.chunk_index,
    vec: deserializeEmbedding(r.embedding),
  }))

  cache.set(key, parsed)
  return parsed
}

function loadAttachmentVectorsByFilenames(
  db: ReturnType<typeof getDb>,
  filenames: string[]
): CachedChunkVec[] {
  if (filenames.length === 0) return []
  const placeholders = filenames.map(() => "?").join(",")
  const rows = db
    .prepare(
      `SELECT id, file_id, bank_id, filename, page, chunk_index, embedding
       FROM document_chunks
       WHERE bank_id IS NULL AND filename IN (${placeholders})`
    )
    .all(...filenames) as Array<{
    id: string
    file_id: string
    bank_id: string | null
    filename: string
    page: number
    chunk_index: number
    embedding: Uint8Array
  }>

  return rows.map((r) => ({
    id: r.id,
    fileId: r.file_id,
    bankId: r.bank_id,
    filename: r.filename,
    page: r.page,
    chunkIndex: r.chunk_index,
    vec: deserializeEmbedding(r.embedding),
  }))
}

/**
 * Hybrid semantic (cached dense dot-product) + lexical (SQLite FTS5 BM25) retrieval
 * fused with Reciprocal Rank Fusion (RRF) and diversified with MMR.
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
  const bankIds = Array.from(new Set(opts.bankIds?.filter(Boolean) || []))
  const filenames = Array.from(new Set(opts.filenames?.filter(Boolean) || []))
  const fileIds = Array.from(new Set(opts.fileIds?.filter(Boolean) || []))

  if (bankIds.length === 0 && filenames.length === 0 && fileIds.length === 0) {
    return []
  }

  // 1. Load cached vectors for all chunks in scope
  const chunkMap = new Map<string, CachedChunkVec>()
  for (const bankId of bankIds) {
    for (const c of loadBankVectors(db, bankId)) {
      chunkMap.set(c.id, c)
    }
  }
  if (fileIds.length > 0) {
    for (const fileId of fileIds) {
      for (const c of loadAttachmentVectorsByFileId(db, fileId)) {
        chunkMap.set(c.id, c)
      }
    }
  } else if (filenames.length > 0) {
    for (const c of loadAttachmentVectorsByFilenames(db, filenames)) {
      chunkMap.set(c.id, c)
    }
  }

  if (chunkMap.size === 0) return []

  // 2. Dense retrieval using fast dot product on L2-normalized vectors
  const qVec = await embedQuery(opts.query)
  const denseSimById = new Map<string, number>()
  const denseRanked: Array<{ id: string; sim: number }> = []

  for (const c of chunkMap.values()) {
    const sim = dotProduct(qVec, c.vec)
    denseSimById.set(c.id, sim)
    denseRanked.push({ id: c.id, sim })
  }
  denseRanked.sort((a, b) => b.sim - a.sim)

  const denseRankById = new Map<string, number>()
  const denseLimit = Math.min(denseRanked.length, CANDIDATE_POOL)
  for (let i = 0; i < denseLimit; i++) {
    denseRankById.set(denseRanked[i].id, i + 1)
  }

  // 3. Lexical BM25 retrieval via SQLite FTS5
  const bm25RankById = new Map<string, number>()
  const ftsQuery = buildFts5Query(opts.query)
  if (ftsQuery) {
    const scopeConditions: string[] = []
    const scopeParams: string[] = []
    if (bankIds.length > 0) {
      scopeConditions.push(`c.bank_id IN (${bankIds.map(() => "?").join(",")})`)
      scopeParams.push(...bankIds)
    }
    if (fileIds.length > 0) {
      scopeConditions.push(`(c.bank_id IS NULL AND c.file_id IN (${fileIds.map(() => "?").join(",")}))`)
      scopeParams.push(...fileIds)
    } else if (filenames.length > 0) {
      scopeConditions.push(
        `(c.bank_id IS NULL AND c.filename IN (${filenames.map(() => "?").join(",")}))`
      )
      scopeParams.push(...filenames)
    }

    if (scopeConditions.length > 0) {
      try {
        const ftsRows = db
          .prepare(
            `SELECT c.id, bm25(document_chunks_fts, 1.0, 0.5) AS bm25_score
             FROM document_chunks_fts
             JOIN document_chunks c ON c.rowid = document_chunks_fts.rowid
             WHERE document_chunks_fts MATCH ?
               AND (${scopeConditions.join(" OR ")})
             ORDER BY bm25_score ASC
             LIMIT ?`
          )
          .all(ftsQuery, ...scopeParams, CANDIDATE_POOL) as Array<{
          id: string
          bm25_score: number
        }>

        for (let i = 0; i < ftsRows.length; i++) {
          if (chunkMap.has(ftsRows[i].id)) {
            bm25RankById.set(ftsRows[i].id, i + 1)
          }
        }
      } catch {
        // Gracefully fall back to dense-only if FTS5 query fails
      }
    }
  }

  // 4. Reciprocal Rank Fusion (RRF) + relevance floor
  const candidateIds = new Set<string>([...denseRankById.keys(), ...bm25RankById.keys()])
  const maxRrf = (DENSE_WEIGHT + BM25_WEIGHT) / (RRF_K + 1)

  interface FusedCandidate {
    chunk: CachedChunkVec
    score: number
    denseSim: number
    hasBm25: boolean
  }

  const allFused: FusedCandidate[] = []
  for (const id of candidateIds) {
    const chunk = chunkMap.get(id)
    if (!chunk) continue
    const denseSim = denseSimById.get(id) ?? 0
    const denseClamped = Math.max(0, Math.min(1, denseSim))
    const dRank = denseRankById.get(id)
    const bRank = bm25RankById.get(id)
    const rrf =
      (dRank !== undefined ? DENSE_WEIGHT / (RRF_K + dRank) : 0) +
      (bRank !== undefined ? BM25_WEIGHT / (RRF_K + bRank) : 0)
    const rrfNorm = Math.min(1, rrf / maxRrf)

    const score =
      bRank !== undefined
        ? dRank !== undefined
          ? Math.min(1, denseClamped * 0.65 + rrfNorm * 0.35)
          : Math.min(1, Math.max(denseClamped, rrfNorm * 0.85))
        : denseClamped

    allFused.push({ chunk, score, denseSim, hasBm25: bRank !== undefined })
  }

  allFused.sort((a, b) => b.score - a.score)

  let filtered = allFused.filter((c) => c.hasBm25 || c.denseSim >= MIN_DENSE_RELEVANCE)
  if (filtered.length === 0 && allFused.length > 0 && allFused[0].denseSim >= FALLBACK_MIN_DENSE) {
    filtered = [allFused[0]]
  }
  if (filtered.length === 0) return []

  // 5. MMR (Maximal Marginal Relevance) diversity selection
  const mmrPool = filtered.slice(0, Math.min(filtered.length, Math.max(topK * 4, 24)))
  const selected: FusedCandidate[] = []
  const remaining = [...mmrPool]

  while (selected.length < topK && remaining.length > 0) {
    if (selected.length === 0) {
      selected.push(remaining.shift()!)
      continue
    }

    let bestIdx = 0
    let bestMmr = -Infinity
    for (let i = 0; i < remaining.length; i++) {
      const cand = remaining[i]
      let maxSimToSelected = 0
      for (const sel of selected) {
        const sim = dotProduct(cand.chunk.vec, sel.chunk.vec)
        if (sim > maxSimToSelected) maxSimToSelected = sim
      }
      const mmrScore = MMR_LAMBDA * cand.score - (1 - MMR_LAMBDA) * maxSimToSelected
      if (mmrScore > bestMmr) {
        bestMmr = mmrScore
        bestIdx = i
      }
    }
    selected.push(remaining.splice(bestIdx, 1)[0])
  }

  // 6. Lazy-fetch chunk content only for the topK winners
  const winnerIds = selected.map((s) => s.chunk.id)
  const contentRows = db
    .prepare(
      `SELECT id, content FROM document_chunks WHERE id IN (${winnerIds.map(() => "?").join(",")})`
    )
    .all(...winnerIds) as Array<{ id: string; content: string }>
  const contentById = new Map<string, string>(contentRows.map((r) => [r.id, r.content]))

  // Resolve bank names for bank:// URL formatting
  const bankNameMap = new Map<string, string>()
  if (bankIds.length > 0) {
    const placeholders = bankIds.map(() => "?").join(",")
    const rows = db
      .prepare(`SELECT id, name FROM document_banks WHERE id IN (${placeholders})`)
      .all(...bankIds) as Array<{ id: string; name: string }>
    for (const r of rows) bankNameMap.set(r.id, r.name)
  }

  return selected
    .map((s): RetrievedChunk | null => {
      const content = contentById.get(s.chunk.id)
      if (!content) return null
      const bankName = s.chunk.bankId ? bankNameMap.get(s.chunk.bankId) || "Document Bank" : undefined
      const url = bankName
        ? `bank://${bankName}/${s.chunk.filename}#page=${s.chunk.page}`
        : `${s.chunk.filename}#page=${s.chunk.page}`
      const snippet = content.replace(/\s+/g, " ").trim().slice(0, 180)
      return {
        content,
        score: s.score,
        url,
        filename: s.chunk.filename,
        page: s.chunk.page,
        bankName,
        snippet,
      }
    })
    .filter((item): item is RetrievedChunk => item !== null)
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
