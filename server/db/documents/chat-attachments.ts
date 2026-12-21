import type { DatabaseSync } from "node:sqlite"
import type { MessagePart } from "@/shared/contracts/chat/messages"
import type {
  AttachmentKind,
  AttachmentState,
  DocumentOutlineEntry,
  UploadedFileContext,
} from "@/shared/contracts/documents"
import { nowIso, runInTransaction, safeJsonParse, stmt } from "@/server/db/core/primitives"
import { getDb } from "@/server/db/core/connection"

export interface ChatDocumentMetaRecord {
  id: string
  threadId: string | null
  draftId: string | null
  name: string
  kind: AttachmentKind
  mimeType: string | null
  sizeBytes: number
  width: number | null
  height: number | null
  storageExt: string | null
  attachmentState: AttachmentState
  pageCount: number
  tokens: number
  chunks: number
  contentHash: string | null
  outline: DocumentOutlineEntry[]
  uploadedAt: string
}

interface ChatDocRow {
  id: string
  thread_id: string | null
  draft_id: string | null
  name: string
  kind: string
  mime_type: string | null
  size_bytes: number
  width: number | null
  height: number | null
  storage_ext: string | null
  attachment_state: string | null
  page_count: number | null
  tokens: number | null
  chunks: number | null
  content_hash: string | null
  outline_json: string | null
  uploaded_at: string
}

const SELECT_CHAT_DOC_COLS =
  "id, thread_id, draft_id, name, kind, mime_type, size_bytes, width, height, storage_ext, attachment_state, page_count, tokens, chunks, content_hash, outline_json, uploaded_at"

function normalizeAttachmentState(raw: string | null | undefined): AttachmentState {
  if (raw === "active" || raw === "released") return raw
  return "staged"
}

function mapChatDocRow(row: ChatDocRow): ChatDocumentMetaRecord {
  const parsedOutline = safeJsonParse<unknown>(row.outline_json, [])
  const outline: DocumentOutlineEntry[] = Array.isArray(parsedOutline)
    ? parsedOutline.filter(
        (entry): entry is DocumentOutlineEntry =>
          Boolean(entry) &&
          typeof entry === "object" &&
          typeof (entry as DocumentOutlineEntry).page === "number" &&
          typeof (entry as DocumentOutlineEntry).title === "string" &&
          typeof (entry as DocumentOutlineEntry).chars === "number"
      )
    : []
  return {
    id: row.id,
    threadId: row.thread_id ?? null,
    draftId: row.draft_id ?? null,
    name: row.name,
    kind: row.kind === "image" ? "image" : "document",
    mimeType: row.mime_type,
    sizeBytes: row.size_bytes,
    width: row.width,
    height: row.height,
    storageExt: row.storage_ext ?? null,
    attachmentState: normalizeAttachmentState(row.attachment_state),
    pageCount: Number(row.page_count || 0),
    tokens: Number(row.tokens || 0),
    chunks: Number(row.chunks || 0),
    contentHash: row.content_hash ?? null,
    outline,
    uploadedAt: row.uploaded_at,
  }
}

export function chatDocumentMetaToAttachment(rec: ChatDocumentMetaRecord): UploadedFileContext {
  return {
    id: rec.id,
    name: rec.name,
    tokens: rec.tokens,
    chunks: rec.chunks,
    status: "uploaded",
    kind: rec.kind,
    attachmentState: rec.attachmentState,
    ...(rec.storageExt !== null ? { storageExt: rec.storageExt } : {}),
    ...(rec.kind === "image"
      ? {
          sizeBytes: rec.sizeBytes,
          ...(rec.mimeType !== null ? { mimeType: rec.mimeType } : {}),
          ...(rec.width !== null ? { width: rec.width } : {}),
          ...(rec.height !== null ? { height: rec.height } : {}),
        }
      : { pageCount: rec.pageCount, outline: rec.outline }),
  }
}

export function buildAttachmentMessageParts(
  files: ReadonlyArray<
    Pick<
      UploadedFileContext,
      "id" | "name" | "kind" | "pageCount" | "mimeType" | "sizeBytes" | "width" | "height"
    >
  >
): MessagePart[] {
  const seen = new Set<string>()
  const parts: MessagePart[] = []
  for (const file of files) {
    if (!file?.id || seen.has(file.id)) continue
    seen.add(file.id)
    parts.push({
      type: "attachment",
      fileId: file.id,
      kind: file.kind === "image" ? "image" : "document",
      name: file.name,
      ...(file.pageCount !== undefined ? { pageCount: file.pageCount } : {}),
      ...(file.mimeType !== undefined ? { mimeType: file.mimeType } : {}),
      ...(file.sizeBytes !== undefined ? { sizeBytes: file.sizeBytes } : {}),
      ...(file.width !== undefined ? { width: file.width } : {}),
      ...(file.height !== undefined ? { height: file.height } : {}),
    })
  }
  return parts
}

export function saveChatDocumentMeta(input: {
  id: string
  threadId?: string | null
  draftId?: string | null
  name: string
  storageExt: string
  pageCount: number
  tokens: number
  contentHash?: string | null
  outline: DocumentOutlineEntry[]
}): ChatDocumentMetaRecord {
  const db = getDb()
  const now = nowIso()
  const threadId = input.threadId || null
  const draftId = threadId ? null : input.draftId || null
  stmt(
    db,
    `INSERT INTO document_files (
      id, bank_id, thread_id, draft_id, name, tokens, chunks, content_hash,
      original_pdf, original_document, source_text,
      attachment_state, storage_ext, page_count, outline_json, uploaded_at
    ) VALUES (?, NULL, ?, ?, ?, ?, 0, ?, NULL, NULL, NULL, 'staged', ?, ?, ?, ?)`
  ).run(
    input.id,
    threadId,
    draftId,
    input.name,
    Math.max(0, Math.round(input.tokens)),
    input.contentHash ?? null,
    input.storageExt,
    Math.max(0, Math.round(input.pageCount)),
    JSON.stringify(input.outline),
    now
  )
  return {
    id: input.id,
    threadId,
    draftId,
    name: input.name,
    kind: "document",
    mimeType: null,
    sizeBytes: 0,
    width: null,
    height: null,
    storageExt: input.storageExt,
    attachmentState: "staged",
    pageCount: Math.max(0, Math.round(input.pageCount)),
    tokens: Math.max(0, Math.round(input.tokens)),
    chunks: 0,
    contentHash: input.contentHash ?? null,
    outline: input.outline,
    uploadedAt: now,
  }
}

export function saveChatImageMeta(input: {
  id: string
  threadId?: string | null
  draftId?: string | null
  name: string
  storageExt: string
  mimeType: string
  sizeBytes: number
  width: number
  height: number
  contentHash?: string | null
}): ChatDocumentMetaRecord {
  const threadId = input.threadId || null
  const row = stmt(
    getDb(),
    `INSERT INTO document_files (
     id, bank_id, thread_id, draft_id, name, kind, storage_ext, mime_type, size_bytes, width, height,
      content_hash, attachment_state, chunks, tokens, page_count, original_pdf, original_document, source_text, uploaded_at
    ) VALUES (?, NULL, ?, ?, ?, 'image', ?, ?, ?, ?, ?, ?, 'staged', 0, 0, 0, NULL, NULL, NULL, ?)
    RETURNING ${SELECT_CHAT_DOC_COLS}`
  ).get(
    input.id,
    threadId,
    threadId ? null : input.draftId || null,
    input.name,
    input.storageExt,
    input.mimeType,
    input.sizeBytes,
    input.width,
    input.height,
    input.contentHash ?? null,
    nowIso()
  ) as ChatDocRow | undefined
  if (!row) throw new Error("Failed to save image metadata")
  return mapChatDocRow(row)
}

export function getChatAttachmentMeta(fileId: string): ChatDocumentMetaRecord | null {
  const row = stmt(
    getDb(),
    `SELECT ${SELECT_CHAT_DOC_COLS} FROM document_files WHERE bank_id IS NULL AND id = ?`
  ).get(fileId) as ChatDocRow | undefined
  return row ? mapChatDocRow(row) : null
}

export function resolveThreadAttachments(input: {
  threadId?: string | null
  draftId?: string | null
  fileIds: string[]
  allowAnyUnownedDraft?: boolean
}): ChatDocumentMetaRecord[] {
  const uniqueIds = Array.from(new Set(input.fileIds.filter((id) => typeof id === "string" && id.trim())))
  if (uniqueIds.length === 0) return []

  const db = getDb()
  const rows = stmt(
    db,
    `SELECT ${SELECT_CHAT_DOC_COLS}
     FROM document_files
     WHERE bank_id IS NULL AND id IN (SELECT value FROM json_each(?))`
  ).all(JSON.stringify(uniqueIds)) as unknown as ChatDocRow[]

  const byId = new Map<string, ChatDocumentMetaRecord>()
  const reqThreadId = input.threadId || null
  const reqDraftId = input.draftId || null

  for (const row of rows) {
    const rec = mapChatDocRow(row)
    const matchesThread = Boolean(reqThreadId && rec.threadId === reqThreadId)
    const matchesDraft =
      rec.threadId === null &&
      (reqDraftId ? rec.draftId === reqDraftId : input.allowAnyUnownedDraft ? true : rec.draftId === null)
    if (matchesThread || matchesDraft) {
      byId.set(rec.id, rec)
    }
  }

  const ordered: ChatDocumentMetaRecord[] = []
  for (const id of uniqueIds) {
    const rec = byId.get(id)
    if (rec) ordered.push(rec)
  }
  return ordered
}

export function listActiveThreadAttachments(threadId: string): ChatDocumentMetaRecord[] {
  const rows = stmt(
    getDb(),
    `SELECT ${SELECT_CHAT_DOC_COLS}
     FROM document_files
     WHERE bank_id IS NULL AND thread_id = ? AND kind = 'document' AND attachment_state = 'active'
     ORDER BY uploaded_at ASC, rowid ASC`
  ).all(threadId) as unknown as ChatDocRow[]
  return rows.map(mapChatDocRow)
}

export function listThreadAttachmentIds(threadId: string): string[] {
  const rows = stmt(getDb(), "SELECT id FROM document_files WHERE bank_id IS NULL AND thread_id = ?").all(
    threadId
  ) as Array<{ id: string }>
  return rows.map((r) => r.id)
}

export function bindDraftAttachmentsToThread(input: {
  threadId: string
  draftId: string
  fileIds: string[]
}): void {
  if (!input.fileIds.length || !input.draftId) return
  stmt(
    getDb(),
    `UPDATE document_files SET thread_id = ?, draft_id = NULL
     WHERE bank_id IS NULL AND thread_id IS NULL AND draft_id = ?
       AND attachment_state = 'staged' AND id IN (SELECT value FROM json_each(?))`
  ).run(input.threadId, input.draftId, JSON.stringify(input.fileIds))
}

export function promoteChatAttachments(input: {
  threadId: string
  draftId?: string | null
  fileIds: string[]
}): ChatDocumentMetaRecord[] {
  const uniqueIds = Array.from(new Set(input.fileIds.filter((id) => typeof id === "string" && id.trim())))
  if (uniqueIds.length === 0) return []

  const db = getDb()
  const draftId = input.draftId || null
  const promotedRows = runInTransaction(db, () => {
    const rows = draftId
      ? (stmt(
          db,
          `UPDATE document_files
           SET thread_id = ?, draft_id = NULL,
               attachment_state = CASE WHEN attachment_state = 'staged' THEN
                 CASE WHEN kind = 'image' THEN 'released' ELSE 'active' END
               ELSE attachment_state END
           WHERE bank_id IS NULL
             AND id IN (SELECT value FROM json_each(?))
             AND (thread_id = ? OR (thread_id IS NULL AND draft_id = ?))
           RETURNING ${SELECT_CHAT_DOC_COLS}`
        ).all(input.threadId, JSON.stringify(uniqueIds), input.threadId, draftId) as unknown as ChatDocRow[])
      : (stmt(
          db,
          `UPDATE document_files
           SET thread_id = ?, draft_id = NULL,
               attachment_state = CASE WHEN attachment_state = 'staged' THEN
                 CASE WHEN kind = 'image' THEN 'released' ELSE 'active' END
               ELSE attachment_state END
           WHERE bank_id IS NULL
             AND id IN (SELECT value FROM json_each(?))
             AND (thread_id = ? OR (thread_id IS NULL AND draft_id IS NULL))
           RETURNING ${SELECT_CHAT_DOC_COLS}`
        ).all(input.threadId, JSON.stringify(uniqueIds), input.threadId) as unknown as ChatDocRow[])

    if (rows.length > 0) {
      stmt(
        db,
        "UPDATE document_chunks SET thread_id = ? WHERE file_id IN (SELECT value FROM json_each(?))"
      ).run(input.threadId, JSON.stringify(rows.map((r) => r.id)))
    }
    return rows
  })

  const byId = new Map(promotedRows.map((r) => [r.id, mapChatDocRow(r)]))
  return uniqueIds.map((id) => byId.get(id)).filter((r): r is ChatDocumentMetaRecord => Boolean(r))
}

export function setThreadAttachmentState(
  threadId: string,
  fileId: string,
  state: "active" | "released"
): ChatDocumentMetaRecord | null {
  const row = stmt(
    getDb(),
    `UPDATE document_files
     SET attachment_state = ?
     WHERE bank_id IS NULL AND thread_id = ? AND id = ? AND storage_ext IS NOT NULL
       AND kind = 'document' AND attachment_state != 'staged'
     RETURNING ${SELECT_CHAT_DOC_COLS}`
  ).get(state, threadId, fileId) as ChatDocRow | undefined
  return row ? mapChatDocRow(row) : null
}

export function releaseAllThreadAttachments(threadId: string): number {
  const res = stmt(
    getDb(),
    `UPDATE document_files
     SET attachment_state = 'released'
     WHERE bank_id IS NULL AND thread_id = ? AND attachment_state = 'active'`
  ).run(threadId)
  return Number(res.changes)
}

function collectQueuedProtectedFileIds(db: DatabaseSync): Set<string> {
  const protectedIds = new Set<string>()
  const rows = stmt(
    db,
    "SELECT files_json FROM queued_messages WHERE status IN ('queued', 'dispatching')"
  ).all() as Array<{ files_json: string | null }>
  for (const row of rows) {
    const parsed = safeJsonParse<unknown>(row.files_json, [])
    if (!Array.isArray(parsed)) continue
    for (const item of parsed) {
      if (item && typeof item === "object" && typeof (item as { id?: unknown }).id === "string") {
        protectedIds.add((item as { id: string }).id)
      }
    }
  }
  return protectedIds
}

export function deleteStagedChatAttachments(input: {
  fileId?: string | null
  threadId?: string | null
  draftId?: string | null
  fileIds?: string[]
  protectedFileIds?: ReadonlySet<string>
}): string[] {
  if (input.fileIds !== undefined && input.fileIds.length === 0) return []
  const db = getDb()
  return runInTransaction(db, () => {
    const protectedIds = collectQueuedProtectedFileIds(db)
    if (input.protectedFileIds) {
      for (const id of input.protectedFileIds) protectedIds.add(id)
    }

    let candidates: Array<{ id: string }> = []
    if (input.fileId) {
      candidates = stmt(
        db,
        "SELECT id FROM document_files WHERE bank_id IS NULL AND attachment_state = 'staged' AND id = ?"
      ).all(input.fileId) as Array<{ id: string }>
    } else if (input.fileIds && input.fileIds.length > 0) {
      const idsJson = JSON.stringify(input.fileIds)
      if (input.threadId) {
        candidates = stmt(
          db,
          `SELECT id FROM document_files
           WHERE bank_id IS NULL AND attachment_state = 'staged'
             AND (thread_id = ? OR thread_id IS NULL)
             AND id IN (SELECT value FROM json_each(?))`
        ).all(input.threadId, idsJson) as Array<{ id: string }>
      } else if (input.draftId) {
        candidates = stmt(
          db,
          `SELECT id FROM document_files
           WHERE bank_id IS NULL AND attachment_state = 'staged'
             AND thread_id IS NULL AND draft_id = ?
             AND id IN (SELECT value FROM json_each(?))`
        ).all(input.draftId, idsJson) as Array<{ id: string }>
      } else {
        candidates = stmt(
          db,
          `SELECT id FROM document_files
           WHERE bank_id IS NULL AND attachment_state = 'staged'
             AND thread_id IS NULL
             AND id IN (SELECT value FROM json_each(?))`
        ).all(idsJson) as Array<{ id: string }>
      }
    } else if (input.threadId) {
      candidates = stmt(
        db,
        "SELECT id FROM document_files WHERE bank_id IS NULL AND attachment_state = 'staged' AND thread_id = ?"
      ).all(input.threadId) as Array<{ id: string }>
    } else if (input.draftId) {
      candidates = stmt(
        db,
        "SELECT id FROM document_files WHERE bank_id IS NULL AND attachment_state = 'staged' AND thread_id IS NULL AND draft_id = ?"
      ).all(input.draftId) as Array<{ id: string }>
    }

    const toDelete = candidates.map((c) => c.id).filter((id) => !protectedIds.has(id))
    if (toDelete.length === 0) return []

    stmt(
      db,
      "DELETE FROM document_files WHERE bank_id IS NULL AND attachment_state = 'staged' AND id IN (SELECT value FROM json_each(?))"
    ).run(JSON.stringify(toDelete))
    return toDelete
  })
}

export function pruneAbandonedStagedAttachmentsOnDb(db: DatabaseSync): string[] {
  return runInTransaction(db, () => {
    const protectedIds = collectQueuedProtectedFileIds(db)
    const staged = stmt(
      db,
      "SELECT id FROM document_files WHERE bank_id IS NULL AND attachment_state = 'staged'"
    ).all() as Array<{ id: string }>
    const toDelete = staged.map((r) => r.id).filter((id) => !protectedIds.has(id))
    if (toDelete.length === 0) return []
    stmt(
      db,
      "DELETE FROM document_files WHERE bank_id IS NULL AND attachment_state = 'staged' AND id IN (SELECT value FROM json_each(?))"
    ).run(JSON.stringify(toDelete))
    return toDelete
  })
}

export function pruneAbandonedStagedAttachments(): string[] {
  return pruneAbandonedStagedAttachmentsOnDb(getDb())
}
