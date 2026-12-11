import { NextRequest, NextResponse } from "next/server"
import { getDocumentFileChunks } from "@/server/db"
import { deleteFileFromBank } from "@/server/rag/documents"

export const runtime = "nodejs"

export async function GET(
  _req: NextRequest,
  context: { params: Promise<{ bankId: string; filename: string }> }
) {
  const { bankId, filename } = await context.params
  const decoded = decodeURIComponent(filename)
  const rows = getDocumentFileChunks(bankId, decoded)

  if (rows.length === 0) {
    return NextResponse.json({ error: "Document not found" }, { status: 404 })
  }

  const content = rows.map((r) => r.content).join("\n\n")
  const isMarkdown = decoded.toLowerCase().endsWith(".md")
  return NextResponse.json({
    kind: isMarkdown ? "markdown" : "code",
    name: decoded,
    relativePath: decoded,
    language: isMarkdown ? "markdown" : "text",
    chunks: rows.length,
    content,
  })
}

export async function DELETE(
  _req: NextRequest,
  context: { params: Promise<{ bankId: string; filename: string }> }
) {
  const { bankId, filename } = await context.params
  const decoded = decodeURIComponent(filename)
  const bank = deleteFileFromBank(bankId, decoded)
  if (!bank) {
    return NextResponse.json({ error: "Bank not found" }, { status: 404 })
  }
  return NextResponse.json({ status: "deleted", bank })
}
