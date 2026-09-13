import { NextRequest, NextResponse } from "next/server"
import { getDb } from "@/server/db"
import { deleteFileFromBank } from "@/server/rag/documents"

export const runtime = "nodejs"

export async function GET(
  _req: NextRequest,
  context: { params: Promise<{ bankId: string; filename: string }> }
) {
  const { bankId, filename } = await context.params
  const decoded = decodeURIComponent(filename)
  const db = getDb()
  const rows = db
    .prepare(
      `SELECT page, chunk_index, content
       FROM document_chunks
       WHERE bank_id = ? AND filename = ?
       ORDER BY page ASC, chunk_index ASC`
    )
    .all(bankId, decoded) as unknown as Array<{
    page: number
    chunk_index: number
    content: string
  }>

  if (rows.length === 0) {
    return NextResponse.json({ error: "Document not found" }, { status: 404 })
  }

  const content = rows.map((r) => r.content).join("\n\n")
  return NextResponse.json({
    kind: decoded.toLowerCase().endsWith(".md") ? "markdown" : "code",
    name: decoded,
    relativePath: decoded,
    language: decoded.toLowerCase().endsWith(".md") ? "markdown" : "text",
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
