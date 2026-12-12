import { NextRequest, NextResponse } from "next/server"
import { jsonError, parseDocumentUpload } from "@/server/http/route-helpers"
import { indexChatAttachment } from "@/server/rag/documents"

export const runtime = "nodejs"

export async function POST(req: NextRequest) {
  try {
    const upload = await parseDocumentUpload(req)
    if (!upload.ok) return upload.response

    const threadId = upload.formData.get("threadId")
    const draftId = upload.formData.get("draftId")
    const indexed = await indexChatAttachment(
      upload.filename,
      upload.buffer,
      typeof threadId === "string" && threadId ? threadId : null,
      typeof draftId === "string" && draftId ? draftId : null
    )
    return NextResponse.json(indexed)
  } catch (err) {
    return jsonError(err, "Failed to process file", 500)
  }
}
