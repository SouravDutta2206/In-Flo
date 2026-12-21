import crypto from "node:crypto"
import { v4 as uuidv4 } from "uuid"
import { extractDocument } from "@/server/documents/extraction/document-pages"
import {
  deleteAttachmentDir,
  normalizeStorageExt,
  writeAttachmentFiles,
} from "@/server/attachments/attachment-sidecar"
import { chatDocumentMetaToAttachment, getDb, runInTransaction, saveChatDocumentMeta } from "@/server/db"
import type { UploadedFileContext } from "@/shared/contracts/documents"

export async function ingestChatAttachment(
  filename: string,
  buffer: Buffer,
  threadId?: string | null,
  draftId?: string | null
): Promise<UploadedFileContext> {
  const fileId = uuidv4()
  let writeStarted = false
  try {
    const extracted = await extractDocument(filename, buffer)
    if (!extracted.pages.length && !extracted.warnings.length) {
      extracted.warnings.push("No readable text could be extracted from this file.")
    }
    const totalChars = extracted.pages.reduce((sum, p) => sum + p.markdown.length, 0)
    const tokens = Math.ceil(totalChars / 4)
    const storageExt = normalizeStorageExt(filename)
    const contentHash = crypto.createHash("sha256").update(buffer).digest("hex")

    // Ensure database initialization and boot sweep complete BEFORE writing new files to disk.
    const db = getDb()

    writeStarted = true
    writeAttachmentFiles(fileId, storageExt, buffer, extracted.needsMarkdownSidecar ? extracted.pages : null)

    const record = runInTransaction(db, () =>
      saveChatDocumentMeta({
        id: fileId,
        threadId: threadId || null,
        draftId: threadId ? null : draftId || null,
        name: filename,
        storageExt,
        pageCount: extracted.pages.length,
        tokens,
        contentHash,
        outline: extracted.outline,
      })
    )
    return {
      ...chatDocumentMetaToAttachment(record),
      ...(extracted.warnings.length > 0 ? { warnings: extracted.warnings } : {}),
    }
  } catch (err) {
    if (writeStarted) deleteAttachmentDir(fileId)
    throw err
  }
}
