import { NextRequest, NextResponse } from "next/server"
import { jsonError, parseDocumentUpload } from "@/server/http/route-helpers"
import { indexFileIntoBank } from "@/server/rag/documents"

export const runtime = "nodejs"

export async function POST(
  req: NextRequest,
  context: { params: Promise<{ bankId: string }> }
) {
  try {
    const { bankId } = await context.params
    const upload = await parseDocumentUpload(req)
    if (!upload.ok) return upload.response

    const result = await indexFileIntoBank(bankId, upload.filename, upload.buffer)
    return NextResponse.json(result)
  } catch (err) {
    return jsonError(err, "Failed to index document", 500)
  }
}
