import { NextRequest, NextResponse } from "next/server"
import { ingestChatAttachment } from "@/server/attachments/ingest-attachment"
import { isDocumentExtractionError } from "@/server/documents/extraction/limits"
import { jsonError, parseDocumentUpload } from "@/server/http/route-helpers"

export const runtime = "nodejs"

export async function POST(req: NextRequest) {
  try {
    const upload = await parseDocumentUpload(req)
    if (!upload.ok) return upload.response

    const threadId = upload.formData.get("threadId")
    const draftId = upload.formData.get("draftId")
    const ingested = await ingestChatAttachment(
      upload.filename,
      upload.buffer,
      typeof threadId === "string" && threadId ? threadId : null,
      typeof draftId === "string" && draftId ? draftId : null
    )
    return NextResponse.json(ingested)
  } catch (err) {
    if (isDocumentExtractionError(err)) {
      return NextResponse.json({ error: err.message }, { status: err.status })
    }
    return jsonError(err, "Failed to process file", 500)
  }
}
