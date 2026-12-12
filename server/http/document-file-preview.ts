import { NextResponse } from "next/server"
import { getDb, stmt } from "@/server/db"
import { detectFileLanguage } from "@/shared/documents/file-language"

export function documentFilePreview(id: string, params: URLSearchParams) {
  const db = getDb()
  const file = stmt(db, "SELECT name, length(original_pdf) AS size FROM document_files WHERE id = ?").get(
    id
  ) as { name: string; size: number | null } | undefined
  if (!file) return NextResponse.json({ error: "Document not found" }, { status: 404 })

  if (params.get("raw") === "1") {
    const row = stmt(db, "SELECT original_pdf FROM document_files WHERE id = ?").get(id) as
      { original_pdf: Uint8Array | null } | undefined
    if (!row?.original_pdf) {
      return NextResponse.json({ error: "The original PDF is unavailable" }, { status: 404 })
    }
    const headers: Record<string, string> = {
      "Content-Type": "application/pdf",
      "Content-Length": String(row.original_pdf.byteLength),
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": "private, no-store",
    }
    if (params.get("download") === "1") headers["Content-Disposition"] = "attachment"
    return new NextResponse(new Uint8Array(row.original_pdf), { headers })
  }

  const base = { name: file.name, relativePath: file.name, documentId: id }
  if (file.size !== null) {
    const rawUrl = `/api/files/${encodeURIComponent(id)}?raw=1`
    return NextResponse.json({
      ...base,
      kind: "pdf",
      size: file.size,
      mimeType: "application/pdf",
      rawUrl,
      downloadUrl: `${rawUrl}&download=1`,
    })
  }

  const original = stmt(db, "SELECT source_text,chunks FROM document_files WHERE id=?").get(id) as {
    source_text: string | null
    chunks: number
  }
  const content =
    original.source_text ??
    (
      stmt(db, "SELECT content FROM document_chunks WHERE file_id=? ORDER BY chunk_index").all(id) as {
        content: string
      }[]
    )
      .map((row) => row.content)
      .join("\n\n")
  const isMarkdown = /\.(?:md|markdown)$/i.test(file.name)
  return NextResponse.json({
    ...base,
    kind: isMarkdown ? "markdown" : "code",
    language: isMarkdown ? "markdown" : detectFileLanguage(file.name),
    content,
    chunks: original.chunks,
    ...(/\.pdf$/i.test(file.name)
      ? {
          notice: "Showing indexed text. Re-upload this PDF to open the original.",
        }
      : {}),
  })
}
