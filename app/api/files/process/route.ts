import { NextRequest, NextResponse } from "next/server"
import { ingestChatImage } from "@/server/attachments/ingest-image"
import { isImageValidationError } from "@/server/attachments/normalize-image"
import { ingestChatAttachment } from "@/server/attachments/ingest-attachment"
import { isDocumentExtractionError } from "@/server/documents/extraction/limits"
import { jsonError, parseChatAttachmentUpload } from "@/server/http/route-helpers"

export const runtime = "nodejs"

export async function POST(req: NextRequest) {
  try {
    const upload = await parseChatAttachmentUpload(req)
    if (!upload.ok) return upload.response

    const threadId = upload.formData.get("threadId")
    const draftId = upload.formData.get("draftId")
    const scope = {
      threadId: typeof threadId === "string" && threadId ? threadId : null,
      draftId: typeof draftId === "string" && draftId ? draftId : null,
    }
    const ingested =
      upload.kind === "image"
        ? await ingestChatImage({
            ...scope,
            filename: upload.filename,
            buffer: upload.buffer,
            declaredMimeType: upload.mimeType,
          })
        : await ingestChatAttachment(upload.filename, upload.buffer, scope.threadId, scope.draftId)
    return NextResponse.json(ingested)
  } catch (err) {
    if (isImageValidationError(err) || isDocumentExtractionError(err)) {
      return NextResponse.json({ error: err.message }, { status: err.status })
    }
    return jsonError(err, "Failed to process file", 500)
  }
}
