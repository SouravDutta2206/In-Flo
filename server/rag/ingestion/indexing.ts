import path from "node:path"
import { DOCUMENT_PACKAGES } from "@/shared/documents/supported-formats"
import crypto from "node:crypto"
import type { DatabaseSync } from "node:sqlite"
import { v4 as uuidv4 } from "uuid"
import { getDb, getDocumentBank, nowIso, runInTransaction, stmt, type SqlParam } from "@/server/db"
import { extractDocumentPages } from "@/server/documents/extraction/document-pages"
import { buildChunksFromPages } from "@/server/rag/ingestion/chunking"
import { MODEL_ID, embedTexts, serializeEmbedding } from "@/server/rag/embeddings/embeddings"
import type { DocumentBank, DocumentBankFile, UploadedFileContext } from "@/shared/contracts/documents"
import { invalidateVectorCache } from "@/server/rag/embeddings/vectors"

// Bump for changes to extraction or chunk boundaries. Embedding upgrades are independent.
export const INDEX_VERSION = 1

type IndexScope =
  { kind: "bank"; bankId: string } | { kind: "attachment"; threadId: string | null; draftId: string | null }
type ExistingDocFileRow = {
  id: string
  name: string
  tokens: number
  chunks: number
  uploaded_at: string
  index_version: number
}

const scopeWhere = (scope: IndexScope): { where: string; params: SqlParam[] } =>
  scope.kind === "bank"
    ? { where: "bank_id = ?", params: [scope.bankId] }
    : scope.threadId
      ? { where: "bank_id IS NULL AND thread_id = ?", params: [scope.threadId] }
      : { where: "bank_id IS NULL AND thread_id IS NULL AND draft_id IS ?", params: [scope.draftId] }

const mapExistingFile = (r: ExistingDocFileRow): DocumentBankFile => ({
  id: r.id,
  name: r.name,
  tokens: r.tokens,
  chunks: r.chunks,
  uploadedAt: r.uploaded_at,
})

function findExistingByHash(
  db: DatabaseSync,
  scope: IndexScope,
  filename: string,
  contentHash: string
): ExistingDocFileRow | undefined {
  const { where, params } = scopeWhere(scope)
  return stmt(
    db,
    `SELECT id, name, tokens, chunks, uploaded_at, index_version FROM document_files WHERE ${where} AND name = ? AND content_hash = ? AND (chunks > 0 OR original_pdf IS NOT NULL) LIMIT 1`
  ).get(...params, filename, contentHash) as ExistingDocFileRow | undefined
}

async function prepareIndex(filename: string, buffer: Buffer) {
  const pages = await extractDocumentPages(filename, buffer)
  const { chunks, tokens } = buildChunksFromPages(filename, pages)
  if (!chunks.length && !/\.pdf$/i.test(filename)) throw new Error(`No text extracted from ${filename}`)
  const vectors = await embedTexts(chunks.map((c) => c.embedText))
  return { chunks, tokens, vectors }
}

function writeIndex(
  fileId: string,
  filename: string,
  buffer: Buffer,
  index: Awaited<ReturnType<typeof prepareIndex>>
) {
  const db = getDb()
  const { chunks, tokens, vectors } = index
  const pdf = /\.pdf$/i.test(filename)
  const packaged = DOCUMENT_PACKAGES.has(path.extname(filename).toLowerCase())
  stmt(
    db,
    `UPDATE document_files SET tokens=?, chunks=?, index_version=?, embedding_model=?,
    original_pdf=?, original_document=?, source_text=? WHERE id=?`
  ).run(
    tokens,
    chunks.length,
    INDEX_VERSION,
    vectors.length ? MODEL_ID : null,
    pdf ? buffer : null,
    packaged ? buffer : null,
    pdf || packaged ? null : buffer.toString("utf8"),
    fileId
  )
  stmt(db, "DELETE FROM document_chunks WHERE file_id=?").run(fileId)
  const meta = stmt(db, "SELECT bank_id, thread_id, name FROM document_files WHERE id=?").get(fileId) as
    { bank_id: string | null; thread_id: string | null; name: string } | undefined
  if (meta) {
    const insert = stmt(
      db,
      `INSERT INTO document_chunks (id,file_id,bank_id,thread_id,filename,page,chunk_index,content,embedding)
      VALUES (?,?,?,?,?,?,?,?,?)`
    )
    const emptyBlob = new Uint8Array()
    for (const c of chunks) {
      const vector = vectors[c.chunkIndex]
      insert.run(
        uuidv4(),
        fileId,
        meta.bank_id,
        meta.thread_id,
        meta.name,
        c.page,
        c.chunkIndex,
        c.content,
        vector ? serializeEmbedding(vector) : emptyBlob
      )
    }
  }
  invalidateVectorCache({ fileId })
}

async function indexDocumentCore(
  scope: IndexScope,
  filename: string,
  buffer: Buffer
): Promise<DocumentBankFile> {
  const db = getDb()
  const hash = crypto.createHash("sha256").update(buffer).digest("hex")
  const find = () => findExistingByHash(db, scope, filename, hash)
  const existing = find()
  if (existing?.index_version === INDEX_VERSION) {
    if (/\.pdf$/i.test(filename)) {
      stmt(db, "UPDATE document_files SET original_pdf=? WHERE id=? AND original_pdf IS NULL").run(
        buffer,
        existing.id
      )
    }
    return mapExistingFile(existing)
  }

  const index = await prepareIndex(filename, buffer)
  return runInTransaction(db, () => {
    const concurrent = find()
    if (concurrent?.index_version === INDEX_VERSION) return mapExistingFile(concurrent)
    const now = nowIso()
    const id = concurrent?.id ?? uuidv4()
    if (!concurrent) {
      const { where, params } = scopeWhere(scope)
      stmt(db, `DELETE FROM document_files WHERE ${where} AND name=?`).run(...params, filename)
      stmt(
        db,
        "INSERT INTO document_files (id,bank_id,thread_id,draft_id,name,content_hash,uploaded_at) VALUES (?,?,?,?,?,?,?)"
      ).run(
        id,
        scope.kind === "bank" ? scope.bankId : null,
        scope.kind === "attachment" ? scope.threadId : null,
        scope.kind === "attachment" ? scope.draftId : null,
        filename,
        hash,
        now
      )
    }
    writeIndex(id, filename, buffer, index)
    if (scope.kind === "bank")
      stmt(db, "UPDATE document_banks SET updated_at=? WHERE id=?").run(now, scope.bankId)
    return {
      id,
      name: filename,
      tokens: index.tokens,
      chunks: index.chunks.length,
      uploadedAt: concurrent?.uploaded_at ?? now,
    }
  })
}

// Rebuild one file at a time on first use. The old lexical index stays readable until commit.
const pending = new Set<string>()
let maintenance = Promise.resolve()
export function scheduleIndexRefresh(id: string) {
  if (!pending.has(id)) {
    pending.add(id)
    maintenance = maintenance
      .then(() => refreshIndex(id))
      .catch((error) => console.warn("[In-Flo RAG] Index refresh failed", id, error))
      .finally(() => pending.delete(id))
  }
  return maintenance
}

async function refreshIndex(id: string) {
  const db = getDb()
  const file = stmt(
    db,
    `SELECT name,index_version,embedding_model,
      CASE WHEN index_version<>? THEN coalesce(original_pdf,original_document) END AS original,
      CASE WHEN index_version<>? THEN source_text END AS source_text
    FROM document_files WHERE id=?`
  ).get(INDEX_VERSION, INDEX_VERSION, id) as
    | {
        name: string
        original: Uint8Array | null
        source_text: string | null
        index_version: number
        embedding_model: string | null
      }
    | undefined
  if (!file) return
  if (file.original || file.source_text != null) {
    const buffer = file.original ? Buffer.from(file.original) : Buffer.from(file.source_text!)
    const index = await prepareIndex(file.name, buffer)
    if (!index.chunks.length && stmt(db, "SELECT 1 FROM document_chunks WHERE file_id=? LIMIT 1").get(id))
      return
    runInTransaction(db, () => {
      if (stmt(db, "SELECT 1 FROM document_files WHERE id=? AND index_version=?").get(id, file.index_version))
        writeIndex(id, file.name, buffer, index)
    })
    return
  }

  // Older non-PDF uploads have no original. Keep their existing boundaries until re-upload.
  if (file.embedding_model === MODEL_ID) return
  const rows = stmt(db, "SELECT id,content FROM document_chunks WHERE file_id=? ORDER BY chunk_index").all(
    id
  ) as { id: string; content: string }[]
  const vectors = await embedTexts(rows.map((row) => file.name + "\n" + row.content))
  if (!vectors.length) return
  runInTransaction(db, () => {
    if (!stmt(db, "SELECT 1 FROM document_chunks WHERE id=?").get(rows[0].id)) return
    const update = stmt(db, "UPDATE document_chunks SET embedding=? WHERE id=?")
    rows.forEach((row, i) => update.run(serializeEmbedding(vectors[i]), row.id))
    stmt(db, "UPDATE document_files SET embedding_model=? WHERE id=?").run(MODEL_ID, id)
    invalidateVectorCache({ fileId: id })
  })
}

export async function indexFileIntoBank(
  bankId: string,
  filename: string,
  buffer: Buffer
): Promise<{ bank: DocumentBank; file: DocumentBankFile }> {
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

export async function indexChatAttachment(
  filename: string,
  buffer: Buffer,
  threadId?: string | null,
  draftId?: string | null
): Promise<UploadedFileContext> {
  const file = await indexDocumentCore(
    { kind: "attachment", threadId: threadId ?? null, draftId: threadId ? null : (draftId ?? null) },
    filename,
    buffer
  )
  return { id: file.id, name: file.name, tokens: file.tokens, chunks: file.chunks, status: "uploaded" }
}

export function clearChatAttachments(threadId?: string | null, fileIds?: string[]): void {
  if (!threadId && !fileIds?.length) return
  // Draft uploads have no thread ID. Only remove those explicitly shown in this composer.
  const db = getDb()
  const deleted = (
    fileIds
      ? stmt(
          db,
          `DELETE FROM document_files WHERE bank_id IS NULL
        AND (thread_id IS NULL OR thread_id = ?)
        AND id IN (SELECT value FROM json_each(?)) RETURNING id`
        ).all(threadId ?? null, JSON.stringify(fileIds))
      : stmt(db, "DELETE FROM document_files WHERE bank_id IS NULL AND thread_id = ? RETURNING id").all(
          threadId!
        )
  ) as Array<{ id: string }>
  for (const row of deleted) invalidateVectorCache({ fileId: row.id })
}

export function deleteChatAttachment(fileId: string): void {
  stmt(getDb(), "DELETE FROM document_files WHERE bank_id IS NULL AND id = ?").run(fileId)
  invalidateVectorCache({ fileId })
}
