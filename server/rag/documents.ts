import crypto from "node:crypto"
import type { DatabaseSync } from "node:sqlite"
import { v4 as uuidv4 } from "uuid"
import { getDb, getDocumentBank, nowIso, runInTransaction, stmt, type SqlParam } from "@/server/db"
import { buildChunksFromPages, extractDocumentPages } from "@/server/rag/chunking"
import { deserializeEmbedding, dotProduct, embedQuery, embedTexts, serializeEmbedding } from "@/server/rag/embeddings"
import { composerCitationId, findComposerCitations, isPdfCitation } from "@/lib/composer-citation"
import type { CitationRegistry } from "@/server/agent/runtime-store"
import type { DocumentBank, DocumentBankFile, UploadedFileContext } from "@/types/agent"

export { buildChunksFromPages, extractDocumentPages, isSupportedDocumentFilename, splitText } from "@/server/rag/chunking"

// ── LRU Vector Cache ─────────────────────────────────────────────────────────

const MAX_CACHED_CHUNKS = 50_000
const CHUNK_COLS = "id, file_id, bank_id, filename, page, chunk_index, embedding"

interface CachedChunkVec {
  id: string; fileId: string; bankId: string | null; filename: string
  page: number; chunkIndex: number; vec: Float32Array
}
type ChunkVecRow = {
  id: string; file_id: string; bank_id: string | null; filename: string
  page: number; chunk_index: number; embedding: Uint8Array
}

const globalForRag = globalThis as unknown as { __infloVectorCache?: Map<string, CachedChunkVec[]> }
const getVectorCache = () => (globalForRag.__infloVectorCache ??= new Map())

const touchLru = (cache: Map<string, CachedChunkVec[]>, key: string, val: CachedChunkVec[]) => {
  cache.delete(key)
  if (val.length > 0 && val.length <= MAX_CACHED_CHUNKS) cache.set(key, val)
}

function evictLruIfNeeded(cache: Map<string, CachedChunkVec[]>): void {
  let total = 0
  for (const arr of cache.values()) total += arr.length
  if (total <= MAX_CACHED_CHUNKS) return
  for (const [k, arr] of cache) {
    if (total <= MAX_CACHED_CHUNKS) break
    cache.delete(k)
    total -= arr.length
  }
}

const mapChunkRow = (r: ChunkVecRow): CachedChunkVec => ({
  id: r.id, fileId: r.file_id, bankId: r.bank_id, filename: r.filename,
  page: r.page, chunkIndex: r.chunk_index, vec: deserializeEmbedding(r.embedding),
})

function loadVectorsCached(key: string, queryFn: () => ChunkVecRow[]): CachedChunkVec[] {
  const cache = getVectorCache()
  const cached = cache.get(key)
  if (cached) { touchLru(cache, key, cached); return cached }
  const parsed = queryFn().map(mapChunkRow)
  touchLru(cache, key, parsed)
  evictLruIfNeeded(cache)
  return parsed
}

export function invalidateVectorCache(opts?: {
  bankId?: string; fileId?: string; filename?: string; allAttachments?: boolean; all?: boolean
}): void {
  const cache = getVectorCache()
  if (!opts || opts.all) { cache.clear(); return }
  if (opts.bankId) cache.delete(`bank:${opts.bankId}`)
  if (opts.fileId) cache.delete(`file:${opts.fileId}`)
  if (opts.filename) cache.delete(`fname:${opts.filename}`)
  if (opts.allAttachments) {
    for (const key of cache.keys()) {
      if (key.startsWith("file:") || key.startsWith("fname:")) cache.delete(key)
    }
  }
}

const loadBankVectors = (db: DatabaseSync, bankId: string) =>
  loadVectorsCached(`bank:${bankId}`, () =>
    stmt(db, `SELECT ${CHUNK_COLS} FROM document_chunks WHERE bank_id = ?`).all(bankId) as unknown as ChunkVecRow[]
  )

const loadAttachmentVectorsByFileId = (db: DatabaseSync, fileId: string) =>
  loadVectorsCached(`file:${fileId}`, () =>
    stmt(db, `SELECT ${CHUNK_COLS} FROM document_chunks WHERE bank_id IS NULL AND file_id = ?`).all(fileId) as unknown as ChunkVecRow[]
  )

function loadAttachmentVectorsByFilenames(db: DatabaseSync, filenames: string[]): CachedChunkVec[] {
  if (filenames.length === 0) return []
  const cache = getVectorCache()
  const results: CachedChunkVec[] = []
  const missing: string[] = []
  for (const name of filenames) {
    const cached = cache.get(`fname:${name}`)
    if (cached) { touchLru(cache, `fname:${name}`, cached); results.push(...cached) }
    else missing.push(name)
  }
  if (missing.length > 0) {
    const rows = db
      .prepare(`SELECT ${CHUNK_COLS} FROM document_chunks WHERE bank_id IS NULL AND filename IN (${missing.map(() => "?").join(",")})`)
      .all(...missing) as unknown as ChunkVecRow[]
    const grouped = new Map<string, CachedChunkVec[]>(missing.map((n) => [n, []]))
    for (const r of rows) {
      const vec = mapChunkRow(r)
      results.push(vec)
      grouped.get(r.filename)?.push(vec)
    }
    for (const [name, list] of grouped) touchLru(cache, `fname:${name}`, list)
    evictLruIfNeeded(cache)
  }
  return results
}

// ── Document Indexing ────────────────────────────────────────────────────────

type IndexScope = { kind: "bank"; bankId: string } | { kind: "attachment"; threadId: string | null }
type ExistingDocFileRow = { id: string; name: string; tokens: number; chunks: number; uploaded_at: string }

const scopeWhere = (scope: IndexScope): { where: string; params: SqlParam[] } =>
  scope.kind === "bank"
    ? { where: "bank_id = ?", params: [scope.bankId] }
    : scope.threadId
      ? { where: "bank_id IS NULL AND thread_id = ?", params: [scope.threadId] }
      : { where: "bank_id IS NULL AND thread_id IS NULL", params: [] }

const mapExistingFile = (r: ExistingDocFileRow): DocumentBankFile => ({
  id: r.id, name: r.name, tokens: r.tokens, chunks: r.chunks, uploadedAt: r.uploaded_at,
})

function findExistingByHash(db: DatabaseSync, scope: IndexScope, filename: string, contentHash: string): ExistingDocFileRow | undefined {
  const { where, params } = scopeWhere(scope)
  return stmt(db, `SELECT id, name, tokens, chunks, uploaded_at FROM document_files WHERE ${where} AND name = ? AND content_hash = ? AND (chunks > 0 OR original_pdf IS NOT NULL) LIMIT 1`)
    .get(...params, filename, contentHash) as ExistingDocFileRow | undefined
}

async function indexDocumentCore(scope: IndexScope, filename: string, buffer: Buffer): Promise<DocumentBankFile> {
  const db = getDb()
  const contentHash = crypto.createHash("sha256").update(buffer).digest("hex")
  const originalPdf = /\.pdf$/i.test(filename) ? buffer : null
  const reuseFile = (file: ExistingDocFileRow) => {
    // Re-uploading the same legacy PDF restores the original without replacing its index.
    if (originalPdf) {
      stmt(db, "UPDATE document_files SET original_pdf = ? WHERE id = ? AND original_pdf IS NULL")
        .run(originalPdf, file.id)
    }
    return mapExistingFile(file)
  }
  const existing = findExistingByHash(db, scope, filename, contentHash)
  if (existing) return reuseFile(existing)

  const pages = await extractDocumentPages(filename, buffer)
  if (!pages.length && !originalPdf) throw new Error(`Could not extract text from ${filename}`)
  const { chunks, tokens } = buildChunksFromPages(filename, pages)
  if (!chunks.length && !originalPdf) throw new Error(`No text chunks generated from ${filename}`)

  const embeddings = await embedTexts(chunks.map((c) => c.embedText))
  const now = nowIso()
  let fileInfo: DocumentBankFile = { id: uuidv4(), name: filename, tokens, chunks: chunks.length, uploadedAt: now }
  let wrote = false
  let replacedIds: string[] = []
  const bankIdParam = scope.kind === "bank" ? scope.bankId : null
  const threadIdParam = scope.kind === "attachment" ? scope.threadId : null

  runInTransaction(db, () => {
    const concurrent = findExistingByHash(db, scope, filename, contentHash)
    if (concurrent) { fileInfo = reuseFile(concurrent); return }

    const { where, params } = scopeWhere(scope)
    replacedIds = (stmt(db, `DELETE FROM document_files WHERE ${where} AND name = ? RETURNING id`).all(...params, filename) as Array<{ id: string }>).map((r) => r.id)
    stmt(db, "INSERT INTO document_files (id, bank_id, thread_id, name, tokens, chunks, content_hash, original_pdf, uploaded_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)").run(
      fileInfo.id, bankIdParam, threadIdParam, filename, tokens, chunks.length, contentHash, originalPdf, now
    )
    const insertChunk = stmt(
      db,
      "INSERT INTO document_chunks (id, file_id, bank_id, thread_id, filename, page, chunk_index, content, embedding) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)"
    )
    for (let i = 0; i < chunks.length; i++) {
      const c = chunks[i]
      const chunkId = crypto.createHash("sha256").update(`${fileInfo.id}:${filename}:${c.page}:${c.chunkIndex}`).digest("hex").slice(0, 32)
      insertChunk.run(chunkId, fileInfo.id, bankIdParam, threadIdParam, filename, c.page, c.chunkIndex, c.content, serializeEmbedding(embeddings[i]))
    }
    if (scope.kind === "bank") stmt(db, "UPDATE document_banks SET updated_at = ? WHERE id = ?").run(now, scope.bankId)
    wrote = true
  })

  if (wrote) {
    if (scope.kind === "bank") invalidateVectorCache({ bankId: scope.bankId })
    else {
      invalidateVectorCache({ fileId: fileInfo.id, filename })
      for (const oldId of replacedIds) invalidateVectorCache({ fileId: oldId })
    }
  }
  return fileInfo
}

export async function indexFileIntoBank(bankId: string, filename: string, buffer: Buffer): Promise<{ bank: DocumentBank; file: DocumentBankFile }> {
  if (!getDocumentBank(bankId)) throw new Error("Document bank not found")
  const file = await indexDocumentCore({ kind: "bank", bankId }, filename, buffer)
  return { bank: getDocumentBank(bankId)!, file }
}

export function deleteFileFromBank(bankId: string, filename: string): DocumentBank | null {
  const db = getDb()
  runInTransaction(db, () => {
    stmt(db, "DELETE FROM document_files WHERE bank_id = ? AND name = ?").run(bankId, filename)
    stmt(db, "UPDATE document_banks SET updated_at = ? WHERE id = ?").run(nowIso(), bankId)
  })
  invalidateVectorCache({ bankId })
  return getDocumentBank(bankId)
}

export async function indexChatAttachment(filename: string, buffer: Buffer, threadId?: string | null): Promise<UploadedFileContext> {
  const file = await indexDocumentCore({ kind: "attachment", threadId: threadId ?? null }, filename, buffer)
  return { id: file.id, name: file.name, tokens: file.tokens, chunks: file.chunks, status: "uploaded" }
}

export function clearChatAttachments(threadId?: string | null): void {
  const db = getDb()
  if (threadId) {
    const deleted = stmt(db, "DELETE FROM document_files WHERE bank_id IS NULL AND thread_id = ? RETURNING id, name").all(threadId) as Array<{ id: string; name: string }>
    for (const row of deleted) invalidateVectorCache({ fileId: row.id, filename: row.name })
  } else {
    stmt(db, "DELETE FROM document_files WHERE bank_id IS NULL").run()
    invalidateVectorCache({ allAttachments: true })
  }
}

export function deleteChatAttachment(fileIdOrName: string): void {
  const deleted = stmt(getDb(), "DELETE FROM document_files WHERE bank_id IS NULL AND (id = ? OR name = ?) RETURNING id, name")
    .all(fileIdOrName, fileIdOrName) as Array<{ id: string; name: string }>
  invalidateVectorCache({ fileId: fileIdOrName, filename: fileIdOrName })
  for (const row of deleted) invalidateVectorCache({ fileId: row.id, filename: row.name })
}

// ── Hybrid Retrieval (Dense + FTS5 BM25 + RRF + Incremental MMR) ─────────────

const DEFAULT_TOP_K = 6, CANDIDATE_POOL = 40, RRF_K = 60, DENSE_WEIGHT = 0.65, BM25_WEIGHT = 0.35
const MMR_LAMBDA = 0.78, MIN_DENSE_RELEVANCE = 0.18, FALLBACK_MIN_DENSE = 0.12
const FTS_TOKEN_RE = /[\p{L}\p{M}\p{N}_]+/gu
const STOP_WORDS = new Set([
  "a", "an", "and", "are", "as", "at", "be", "by", "can", "did", "do", "does", "for", "from",
  "how", "in", "is", "it", "of", "on", "or", "that", "the", "this", "to", "was", "what", "when",
  "where", "which", "who", "why", "with",
])

export interface RetrievedChunk {
  content: string; score: number; url: string; filename: string; fileId: string
  page: number; bankName?: string; snippet: string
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
    const bank = "documentId" in quote
      ? stmt(getDb(), "SELECT b.name FROM document_files f JOIN document_banks b ON b.id = f.bank_id WHERE f.id = ?")
          .get(quote.documentId) as { name: string } | undefined
      : undefined
    const key = "documentId" in quote
      ? pageKey(quote.documentId, page)
      : JSON.stringify([quote.workspaceRoot, relativePath, page])
    const id = citations.add({
      url: pageUrl(relativePath, page, bank?.name), title: relativePath, snippet: snippet(text),
    }, { key, selected: true })
    references.push(`${composerCitationId(quote, index)} → [${id}]`)
  }
  return references.length ? `Cite the selected PDF passages inline using these source numbers: ${references.join(", ")}.\n` : ""
}

export function buildFts5Query(rawQuery: string): string | null {
  const filtered = (rawQuery.match(FTS_TOKEN_RE) ?? []).map((t) => t.toLowerCase()).filter((t) => t.length >= 2)
  if (filtered.length === 0) return null
  const nonStop = filtered.filter((t) => !STOP_WORDS.has(t))
  const terms = Array.from(new Set(nonStop.length > 0 ? nonStop : filtered)).slice(0, 12)
  return terms.length > 0 ? terms.map((t) => `"${t.replace(/"/g, "")}"`).join(" OR ") : null
}

function insertTopK(buf: Array<{ id: string; sim: number }>, id: string, sim: number, maxLen: number): void {
  if (buf.length === maxLen && sim <= buf[maxLen - 1].sim) return
  let pos = buf.length
  while (pos > 0 && buf[pos - 1].sim < sim) pos--
  if (pos < maxLen) {
    buf.splice(pos, 0, { id, sim })
    if (buf.length > maxLen) buf.pop()
  }
}

export async function queryDocuments(opts: {
  query: string; bankIds?: string[]; filenames?: string[]; fileIds?: string[]; topK?: number
}): Promise<RetrievedChunk[]> {
  const db = getDb()
  const topK = opts.topK ?? DEFAULT_TOP_K
  const bankIds = Array.from(new Set(opts.bankIds?.filter(Boolean) || []))
  const filenames = Array.from(new Set(opts.filenames?.filter(Boolean) || []))
  const fileIds = Array.from(new Set(opts.fileIds?.filter(Boolean) || []))
  if (!bankIds.length && !filenames.length && !fileIds.length) return []

  const qVecPromise = embedQuery(opts.query)

  const chunkMap = new Map<string, CachedChunkVec>()
  for (const bankId of bankIds) for (const c of loadBankVectors(db, bankId)) chunkMap.set(c.id, c)
  if (fileIds.length > 0) {
    for (const fileId of fileIds) for (const c of loadAttachmentVectorsByFileId(db, fileId)) chunkMap.set(c.id, c)
  } else if (filenames.length > 0) {
    for (const c of loadAttachmentVectorsByFilenames(db, filenames)) chunkMap.set(c.id, c)
  }
  if (chunkMap.size === 0) { qVecPromise.catch(() => {}); return [] }

  const bm25RankById = new Map<string, number>()
  const ftsQuery = buildFts5Query(opts.query)
  if (ftsQuery) {
    const conds: string[] = [], params: string[] = []
    if (bankIds.length) { conds.push(`c.bank_id IN (${bankIds.map(() => "?").join(",")})`); params.push(...bankIds) }
    if (fileIds.length) { conds.push(`(c.bank_id IS NULL AND c.file_id IN (${fileIds.map(() => "?").join(",")}))`); params.push(...fileIds) }
    else if (filenames.length) { conds.push(`(c.bank_id IS NULL AND c.filename IN (${filenames.map(() => "?").join(",")}))`); params.push(...filenames) }
    if (conds.length) {
      try {
        const ftsRows = db.prepare(
          `SELECT c.id, bm25(document_chunks_fts, 1.0, 0.5) AS bm25_score
           FROM document_chunks_fts JOIN document_chunks c ON c.rowid = document_chunks_fts.rowid
           WHERE document_chunks_fts MATCH ? AND (${conds.join(" OR ")}) ORDER BY bm25_score ASC LIMIT ?`
        ).all(ftsQuery, ...params, CANDIDATE_POOL) as Array<{ id: string }>
        ftsRows.forEach((r, i) => { if (chunkMap.has(r.id)) bm25RankById.set(r.id, i + 1) })
      } catch {}
    }
  }

  const qVec = await qVecPromise
  const denseTop: Array<{ id: string; sim: number }> = []
  for (const c of chunkMap.values()) insertTopK(denseTop, c.id, dotProduct(qVec, c.vec), CANDIDATE_POOL)

  const denseRankById = new Map<string, number>()
  const denseSimById = new Map<string, number>()
  denseTop.forEach((d, i) => { denseRankById.set(d.id, i + 1); denseSimById.set(d.id, d.sim) })

  const maxRrf = (DENSE_WEIGHT + BM25_WEIGHT) / (RRF_K + 1)
  const allFused: Array<{ chunk: CachedChunkVec; score: number; denseSim: number; hasBm25: boolean }> = []
  for (const id of new Set([...denseRankById.keys(), ...bm25RankById.keys()])) {
    const chunk = chunkMap.get(id)
    if (!chunk) continue
    const denseSim = denseSimById.get(id) ?? dotProduct(qVec, chunk.vec)
    const denseClamped = Math.max(0, Math.min(1, denseSim))
    const dRank = denseRankById.get(id), bRank = bm25RankById.get(id)
    const rrfNorm = Math.min(1, ((dRank ? DENSE_WEIGHT / (RRF_K + dRank) : 0) + (bRank ? BM25_WEIGHT / (RRF_K + bRank) : 0)) / maxRrf)
    const score = bRank !== undefined
      ? (dRank !== undefined ? Math.min(1, denseClamped * 0.65 + rrfNorm * 0.35) : Math.min(1, Math.max(denseClamped, rrfNorm * 0.85)))
      : denseClamped
    allFused.push({ chunk, score, denseSim, hasBm25: bRank !== undefined })
  }

  allFused.sort((a, b) => b.score - a.score)
  let filtered = allFused.filter((c) => c.hasBm25 || c.denseSim >= MIN_DENSE_RELEVANCE)
  if (!filtered.length && allFused.length && allFused[0].denseSim >= FALLBACK_MIN_DENSE) filtered = [allFused[0]]
  if (!filtered.length || topK <= 0) return []

  const poolLen = Math.min(filtered.length, Math.max(topK * 4, 24))
  const mmrPool = filtered.slice(0, poolLen)
  const selected = [mmrPool[0]]
  const picked = new Uint8Array(poolLen)
  const maxSim = new Float32Array(poolLen)
  picked[0] = 1

  while (selected.length < topK && selected.length < poolLen) {
    const lastVec = selected[selected.length - 1].chunk.vec
    let bestIdx = -1, bestMmr = -Infinity
    for (let i = 0; i < poolLen; i++) {
      if (picked[i]) continue
      const sim = dotProduct(mmrPool[i].chunk.vec, lastVec)
      if (sim > maxSim[i]) maxSim[i] = sim
      const mmr = MMR_LAMBDA * mmrPool[i].score - (1 - MMR_LAMBDA) * maxSim[i]
      if (mmr > bestMmr) { bestMmr = mmr; bestIdx = i }
    }
    if (bestIdx === -1) break
    picked[bestIdx] = 1
    selected.push(mmrPool[bestIdx])
  }

  const winnerIds = selected.map((s) => s.chunk.id)
  const contentById = new Map(
    (db.prepare(`SELECT id, content FROM document_chunks WHERE id IN (${winnerIds.map(() => "?").join(",")})`).all(...winnerIds) as Array<{ id: string; content: string }>)
      .map((r) => [r.id, r.content])
  )
  const bankNameMap = new Map<string, string>()
  if (bankIds.length && selected.some((s) => s.chunk.bankId)) {
    for (const r of db.prepare(`SELECT id, name FROM document_banks WHERE id IN (${bankIds.map(() => "?").join(",")})`).all(...bankIds) as Array<{ id: string; name: string }>) {
      bankNameMap.set(r.id, r.name)
    }
  }

  return selected
    .map((s): RetrievedChunk | null => {
      const content = contentById.get(s.chunk.id)
      if (!content) return null
      const bankName = s.chunk.bankId ? bankNameMap.get(s.chunk.bankId) || "Document Bank" : undefined
      return {
        content, score: s.score, filename: s.chunk.filename, page: s.chunk.page, bankName,
        fileId: s.chunk.fileId, url: pageUrl(s.chunk.filename, s.chunk.page, bankName),
        snippet: snippet(content),
      }
    })
    .filter((item): item is RetrievedChunk => item !== null)
}

export function formatRagContext(chunks: RetrievedChunk[], citations: CitationRegistry) {
  return chunks.map(chunk => {
    const id = citations.add({
      url: chunk.url, title: chunk.filename, score: Number(chunk.score.toFixed(3)), snippet: chunk.snippet,
    }, { key: pageKey(chunk.fileId, chunk.page) })
    const label = chunk.bankName ? `${chunk.bankName} / ${chunk.filename}` : chunk.filename
    return `[${id}] Source: ${label} (Page ${chunk.page}) (relevance: ${chunk.score.toFixed(2)})\n${chunk.content}`
  }).join("\n\n---\n\n")
}
