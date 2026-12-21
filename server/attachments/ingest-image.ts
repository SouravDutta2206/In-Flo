import { v4 as uuidv4 } from "uuid"
import type { UploadedFileContext } from "@/shared/contracts/documents"
import { getDb, runInTransaction, saveChatImageMeta, chatDocumentMetaToAttachment } from "@/server/db"
import { deleteAttachmentDir, writeImageAttachmentFile } from "./attachment-sidecar"
import { normalizeUploadedImage } from "./normalize-image"

export async function ingestChatImage(input: {
  filename: string
  buffer: Buffer
  declaredMimeType?: string
  threadId?: string | null
  draftId?: string | null
}): Promise<UploadedFileContext> {
  const normalized = await normalizeUploadedImage(input.buffer, input.filename, input.declaredMimeType)
  const fileId = uuidv4()
  // Finish startup orphan cleanup before creating the attachment directory.
  const db = getDb()
  try {
    writeImageAttachmentFile(fileId, normalized.extension, normalized.buffer)
    const record = runInTransaction(db, () =>
      saveChatImageMeta({
        id: fileId,
        threadId: input.threadId,
        draftId: input.draftId,
        name: input.filename,
        storageExt: normalized.extension,
        mimeType: normalized.mimeType,
        sizeBytes: normalized.sizeBytes,
        width: normalized.width,
        height: normalized.height,
        contentHash: normalized.contentHash,
      })
    )
    return chatDocumentMetaToAttachment(record)
  } catch (err) {
    deleteAttachmentDir(fileId)
    throw err
  }
}
