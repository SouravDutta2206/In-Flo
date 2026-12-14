import { detectBinaryPreviewMeta, detectTextPreviewKind } from "@/shared/files/file-preview-formats"
import { getDb, stmt } from "@/server/db"
import { detectFileLanguage } from "@/shared/documents/file-language"

export function documentFilePreview(id: string, params: URLSearchParams) {
  const db = getDb()
  if (params.get("raw") === "1") {
    const row = stmt(
      db,
      "SELECT name,coalesce(original_pdf,original_document) AS original FROM document_files WHERE id = ?"
    ).get(id) as { name: string; original: Uint8Array | null } | undefined
    if (!row) return Response.json({ error: "Document not found" }, { status: 404 })
    if (!row.original) {
      return Response.json({ error: "The original document is unavailable" }, { status: 404 })
    }
    const headers: Record<string, string> = {
      "Content-Type": detectBinaryPreviewMeta(row.name)?.mimeType ?? "application/octet-stream",
      "Content-Length": String(row.original.byteLength),
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": "private, no-store",
    }
    if (params.get("download") === "1") headers["Content-Disposition"] = "attachment"
    const view = new Uint8Array(
      row.original.buffer as ArrayBuffer,
      row.original.byteOffset,
      row.original.byteLength
    )
    return new Response(view, { headers })
  }

  const file = stmt(
    db,
    `SELECT name, coalesce(length(original_pdf),length(original_document)) AS size, chunks,
       CASE WHEN original_pdf IS NULL AND original_document IS NULL THEN source_text END AS source_text
     FROM document_files WHERE id = ?`
  ).get(id) as { name: string; size: number | null; chunks: number; source_text: string | null } | undefined
  if (!file) return Response.json({ error: "Document not found" }, { status: 404 })

  const base = { name: file.name, relativePath: file.name, documentId: id }
  if (file.size !== null) {
    const rawUrl = `/api/files/${encodeURIComponent(id)}?raw=1`
    return Response.json({
      ...base,
      kind: detectBinaryPreviewMeta(file.name)?.kind ?? "binary",
      size: file.size,
      mimeType: detectBinaryPreviewMeta(file.name)?.mimeType,
      rawUrl,
      downloadUrl: `${rawUrl}&download=1`,
    })
  }

  const content =
    file.source_text ??
    (
      stmt(db, "SELECT content FROM document_chunks WHERE file_id=? ORDER BY chunk_index").all(id) as {
        content: string
      }[]
    )
      .map((row) => row.content)
      .join("\n\n")
  const detected = detectTextPreviewKind(file.name)
  // Legacy chunks are extracted passages, not a complete source file. Never activate uploaded HTML.
  const kind =
    detected === "html" || detected === "svg" || (!file.source_text && detected !== "markdown")
      ? "code"
      : detected
  return Response.json({
    ...base,
    kind,
    ext: file.name.split(".").pop()?.toLowerCase(),
    language: kind === "markdown" ? "markdown" : detectFileLanguage(file.name),
    content,
    chunks: file.chunks,
    ...(/\.pdf$/i.test(file.name)
      ? {
          notice: "Showing indexed text. Re-upload this PDF to open the original.",
        }
      : {}),
  })
}
