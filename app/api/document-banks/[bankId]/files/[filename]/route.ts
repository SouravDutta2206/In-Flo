import { NextRequest, NextResponse } from "next/server"
import { getBankFileId } from "@/server/db"
import { documentFilePreview } from "@/server/http/document-file-preview"
import { deleteFileFromBank } from "@/server/rag/documents"

export const runtime = "nodejs"

export async function GET(
  req: NextRequest,
  context: { params: Promise<{ bankId: string; filename: string }> }
) {
  const { bankId, filename } = await context.params
  const fileId = getBankFileId(bankId, filename)
  return fileId
    ? documentFilePreview(fileId, req.nextUrl.searchParams)
    : NextResponse.json({ error: "Document not found" }, { status: 404 })
}

export async function DELETE(
  _req: NextRequest,
  context: { params: Promise<{ bankId: string; filename: string }> }
) {
  const { bankId, filename } = await context.params
  const bank = deleteFileFromBank(bankId, filename)
  if (!bank) {
    return NextResponse.json({ error: "Bank not found" }, { status: 404 })
  }
  return NextResponse.json({ status: "deleted", bank })
}
