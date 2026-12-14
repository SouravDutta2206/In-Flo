import fs from "node:fs"
import fsp from "node:fs/promises"
import path from "node:path"
import { Readable } from "node:stream"
import { NextRequest, NextResponse } from "next/server"
import { detectFileLanguage } from "@/shared/documents/file-language"
import {
  detectBinaryPreviewMeta,
  detectTextPreviewKind,
  getRawMimeType,
} from "@/shared/files/file-preview-formats"
import { jsonError } from "@/server/http/route-helpers"
import {
  hasNullByte,
  readFilePrefix,
  resolveDefaultWorkspaceRoot,
  resolveHostDirectoryPath,
  resolveWorkspaceTargetAsync,
  writeWorkspaceFileWithConflictCheck,
} from "@/server/workspace/access/workspace-guard"

export const runtime = "nodejs"

const PREVIEW_TEXT_BYTES = 1 * 1024 * 1024
const MAX_FULL_TEXT_BYTES = 8 * 1024 * 1024
const RANGE_FALLBACK_CHUNK_BYTES = 2 * 1024 * 1024

function parseByteRange(rangeHeader: string, totalSize: number): { start: number; end: number } | null {
  const match = rangeHeader.match(/bytes=(\d*)-(\d*)/)
  if (!match) return null
  const [, startRaw, endRaw] = match
  let start: number
  let end: number
  if (!startRaw && endRaw) {
    const suffix = Number.parseInt(endRaw, 10)
    if (!Number.isFinite(suffix) || suffix <= 0) return null
    start = Math.max(0, totalSize - suffix)
    end = totalSize - 1
  } else if (startRaw) {
    start = Number.parseInt(startRaw, 10)
    end = endRaw
      ? Math.min(Number.parseInt(endRaw, 10), totalSize - 1)
      : Math.min(start + RANGE_FALLBACK_CHUNK_BYTES - 1, totalSize - 1)
  } else {
    return null
  }
  return Number.isFinite(start) && Number.isFinite(end) && start >= 0 && start <= end && end < totalSize
    ? { start, end }
    : null
}

function createFileWebStream(
  filePath: string,
  range?: { start: number; end: number }
): ReadableStream<Uint8Array> {
  const stream = fs.createReadStream(filePath, range)
  return Readable.toWeb(stream, {
    strategy: { highWaterMark: stream.readableHighWaterMark, size: (chunk: Uint8Array) => chunk.byteLength },
  }) as ReadableStream<Uint8Array>
}

export async function GET(req: NextRequest) {
  const sp = req.nextUrl.searchParams
  const rawRoot = resolveDefaultWorkspaceRoot(sp.get("root"))
  const relPath = sp.get("path") || ""
  if (!relPath) return NextResponse.json({ error: "File path is required" }, { status: 400 })

  const raw = sp.get("raw") === "1"
  const download = sp.get("download") === "1"
  const full = sp.get("full") === "1"
  const resolveOnly = sp.get("resolve") === "1"
  const hints = sp.getAll("hint").filter(Boolean)

  try {
    const resolved = await resolveWorkspaceTargetAsync(rawRoot, relPath, hints)
    if (resolveOnly) {
      return NextResponse.json(
        resolved
          ? {
              found: true,
              relativePath: resolved.relativePath,
              isDirectory: resolved.isDirectory,
              resolvedBySearch: resolved.resolvedBySearch,
            }
          : { found: false, relativePath: null }
      )
    }
    if (!resolved) return NextResponse.json({ error: "File not found" }, { status: 404 })

    const targetAbs = resolved.absPath
    const stat = resolved.stat ?? (await fsp.stat(targetAbs))
    if (stat.isDirectory()) {
      return NextResponse.json(
        { error: "Path is a directory, not a file", isDirectory: true, relativePath: resolved.relativePath },
        { status: 400 }
      )
    }
    if (!stat.isFile()) return NextResponse.json({ error: "File not found" }, { status: 404 })

    const root = resolveHostDirectoryPath(rawRoot)
    const name = path.basename(targetAbs)
    const ext = path.extname(name).toLowerCase().replace(/^\./, "")
    const relativePath = resolved.relativePath
    const rawUrl = `/api/workspace/file?root=${encodeURIComponent(root)}&path=${encodeURIComponent(relativePath)}&raw=1`
    const downloadUrl = `${rawUrl}&download=1`

    if (raw) {
      const headers: Record<string, string> = {
        "Content-Type": getRawMimeType(name, ext),
        "Cache-Control": "no-store",
        "Accept-Ranges": "bytes",
        "X-Content-Type-Options": "nosniff",
      }
      if (
        ext === "html" ||
        ext === "htm" ||
        ext === "svg" ||
        ext === "drawio" ||
        name.toLowerCase().endsWith(".drawio.xml")
      ) {
        headers["Content-Security-Policy"] = "sandbox"
      }
      if (download)
        headers["Content-Disposition"] = `attachment; filename="${name.replace(/["\\\r\n]/g, "_")}"`

      const rangeHeader = req.headers.get("range")
      if (rangeHeader && !download && stat.size > 0) {
        const range = parseByteRange(rangeHeader, stat.size)
        if (range) {
          return new NextResponse(createFileWebStream(targetAbs, range), {
            status: 206,
            headers: {
              ...headers,
              "Content-Range": `bytes ${range.start}-${range.end}/${stat.size}`,
              "Content-Length": String(range.end - range.start + 1),
            },
          })
        }
      }
      return new NextResponse(createFileWebStream(targetAbs), {
        headers: { ...headers, "Content-Length": String(stat.size) },
      })
    }

    const base = { name, relativePath, size: stat.size, mtimeMs: stat.mtimeMs, ext, rawUrl, downloadUrl }
    const binaryMeta = detectBinaryPreviewMeta(name, ext)
    if (binaryMeta) {
      return NextResponse.json({ kind: binaryMeta.kind, ...base, mimeType: binaryMeta.mimeType })
    }

    const readLimit = full || ext === "ipynb" ? MAX_FULL_TEXT_BYTES : PREVIEW_TEXT_BYTES
    const truncated = stat.size > readLimit
    const bytesToRead = Math.min(stat.size, readLimit)
    const buf =
      bytesToRead === stat.size ? await fsp.readFile(targetAbs) : await readFilePrefix(targetAbs, bytesToRead)

    if (hasNullByte(buf, 8192)) {
      return NextResponse.json({
        kind: "binary",
        ...base,
        reason: "Binary file cannot be displayed as text.",
      })
    }

    const kind = detectTextPreviewKind(name, ext)

    return NextResponse.json({
      kind,
      ...base,
      byteLength: stat.size,
      language: detectFileLanguage(name, ext),
      content: buf.toString("utf-8"),
      truncated,
      canLoadFull: truncated && stat.size <= MAX_FULL_TEXT_BYTES,
    })
  } catch (err) {
    return jsonError(err, "Failed to read file", 400)
  }
}

export async function PUT(req: NextRequest) {
  try {
    const body = await req.json().catch(() => ({}))
    const rawRoot = typeof body.root === "string" ? body.root : ""
    const relPath = typeof body.path === "string" ? body.path : ""
    const content = typeof body.content === "string" ? body.content : null
    const expectedMtimeMs =
      typeof body.expectedMtimeMs === "number" && Number.isFinite(body.expectedMtimeMs)
        ? body.expectedMtimeMs
        : null
    const force = body.force === true
    if (!rawRoot || !relPath || content === null) {
      return NextResponse.json({ error: "root, path, and content are required" }, { status: 400 })
    }

    const result = await writeWorkspaceFileWithConflictCheck({
      rawRoot,
      relPath,
      content,
      expectedMtimeMs,
      force,
    })
    if (result.status === "not_found") {
      return NextResponse.json({ error: "Target file not found" }, { status: 404 })
    }
    if (result.status === "conflict") {
      return NextResponse.json(
        {
          error: "File was modified externally since it was loaded.",
          conflict: true,
          currentMtimeMs: result.currentMtimeMs,
          size: result.size,
        },
        { status: 409 }
      )
    }
    return NextResponse.json(result)
  } catch (err) {
    return jsonError(err, "Failed to save file", 400)
  }
}
