import fs from "node:fs"
import {
  detectBinaryPreviewMeta,
  detectTextPreviewKind,
  extractNormalizedExt,
  getRawMimeType,
} from "@/shared/files/file-preview-formats"
import { getDb, stmt } from "@/server/db"
import { getAttachmentDiskPaths } from "@/server/attachments/attachment-sidecar"
import { detectFileLanguage } from "@/shared/documents/file-language"

const SANDBOXED_RAW_EXTS = new Set(["html", "htm", "svg"])

function buildRawHeaders(filename: string, byteLength: number, download: boolean): Record<string, string> {
  const ext = extractNormalizedExt(filename)
  const headers: Record<string, string> = {
    "Content-Type": detectBinaryPreviewMeta(filename)?.mimeType ?? getRawMimeType(filename),
    "Content-Length": String(byteLength),
    "X-Content-Type-Options": "nosniff",
    "Cache-Control": "private, no-store",
  }
  if (SANDBOXED_RAW_EXTS.has(ext)) {
    headers["Content-Security-Policy"] = "sandbox"
  }
  if (download) {
    headers["Content-Disposition"] = "attachment"
  }
  return headers
}

export function documentFilePreview(id: string, params: URLSearchParams) {
  const db = getDb()
  const meta = stmt(
    db,
    `SELECT bank_id, name, storage_ext, chunks,
       coalesce(length(original_pdf), length(original_document)) AS blob_size,
       CASE WHEN bank_id IS NOT NULL AND original_pdf IS NULL AND original_document IS NULL THEN source_text END AS source_text
     FROM document_files WHERE id = ?`
  ).get(id) as
    | {
        bank_id: string | null
        name: string
        storage_ext: string | null
        chunks: number
        blob_size: number | null
        source_text: string | null
      }
    | undefined

  const isRaw = params.get("raw") === "1"
  if (!meta) {
    return Response.json({ error: "Document not found" }, { status: 404 })
  }
  const isDownload = params.get("download") === "1"
  const base = { name: meta.name, relativePath: meta.name, documentId: id }

  // Chat attachment (bank_id IS NULL): strictly disk-backed (no legacy SQLite BLOB/chunk fallback).
  if (meta.bank_id === null) {
    if (meta.storage_ext === null) {
      return Response.json({ error: "The original document is unavailable" }, { status: 404 })
    }
    let originalPath: string
    try {
      originalPath = getAttachmentDiskPaths(id, meta.storage_ext, false).originalPath
    } catch {
      return Response.json({ error: "Invalid attachment path" }, { status: 404 })
    }
    if (!fs.existsSync(originalPath)) {
      return Response.json({ error: "The original document is unavailable" }, { status: 404 })
    }
    const stat = fs.statSync(originalPath)
    if (isRaw) {
      const buf = fs.readFileSync(originalPath)
      const view = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength)
      return new Response(view, { headers: buildRawHeaders(meta.name, buf.byteLength, isDownload) })
    }

    const binaryMeta = detectBinaryPreviewMeta(meta.name)
    if (binaryMeta) {
      const rawUrl = `/api/files/${encodeURIComponent(id)}?raw=1`
      return Response.json({
        ...base,
        kind: binaryMeta.kind,
        size: stat.size,
        mimeType: binaryMeta.mimeType,
        rawUrl,
        downloadUrl: `${rawUrl}&download=1`,
      })
    }

    const content = fs.readFileSync(originalPath, "utf8").replace(/^\uFEFF/, "")
    const detected = detectTextPreviewKind(meta.name)
    // Never activate uploaded HTML or SVG previews.
    const kind = detected === "html" || detected === "svg" ? "code" : detected
    return Response.json({
      ...base,
      kind,
      ext: extractNormalizedExt(meta.name),
      language: kind === "markdown" ? "markdown" : detectFileLanguage(meta.name),
      content,
      chunks: meta.chunks,
    })
  }

  // Document Bank file (bank_id IS NOT NULL): preserve existing BLOB / source_text / chunks preview.
  if (isRaw) {
    const row = stmt(
      db,
      "SELECT name, coalesce(original_pdf, original_document) AS original FROM document_files WHERE id = ?"
    ).get(id) as { name: string; original: Uint8Array | null } | undefined
    if (!row?.original) {
      return Response.json({ error: "The original document is unavailable" }, { status: 404 })
    }
    const view = new Uint8Array(
      row.original.buffer as ArrayBuffer,
      row.original.byteOffset,
      row.original.byteLength
    )
    return new Response(view, { headers: buildRawHeaders(row.name, row.original.byteLength, isDownload) })
  }

  if (meta.blob_size !== null) {
    const rawUrl = `/api/files/${encodeURIComponent(id)}?raw=1`
    return Response.json({
      ...base,
      kind: detectBinaryPreviewMeta(meta.name)?.kind ?? "binary",
      size: meta.blob_size,
      mimeType: detectBinaryPreviewMeta(meta.name)?.mimeType,
      rawUrl,
      downloadUrl: `${rawUrl}&download=1`,
    })
  }

  const content =
    meta.source_text ??
    (
      stmt(db, "SELECT content FROM document_chunks WHERE file_id=? ORDER BY chunk_index").all(id) as {
        content: string
      }[]
    )
      .map((row) => row.content)
      .join("\n\n")
  const detected = detectTextPreviewKind(meta.name)
  const kind =
    detected === "html" || detected === "svg" || (!meta.source_text && detected !== "markdown")
      ? "code"
      : detected
  return Response.json({
    ...base,
    kind,
    ext: extractNormalizedExt(meta.name),
    language: kind === "markdown" ? "markdown" : detectFileLanguage(meta.name),
    content,
    chunks: meta.chunks,
    ...(/\.pdf$/i.test(meta.name)
      ? {
          notice: "Showing indexed text. Re-upload this PDF to open the original.",
        }
      : {}),
  })
}
