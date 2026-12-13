import fs from "node:fs"
import fsp from "node:fs/promises"
import path from "node:path"
import { Readable } from "node:stream"
import { NextRequest, NextResponse } from "next/server"
import { detectFileLanguage } from "@/shared/documents/file-language"
import { jsonError } from "@/server/http/route-helpers"
import {
  ensureValidWorkspace,
  resolveDefaultWorkspaceRoot,
  resolveHostDirectoryPath,
  resolveWorkspacePath,
  resolveWorkspaceTargetAsync,
  toRelativePath,
} from "@/server/workspace/access/workspace-guard"

export const runtime = "nodejs"

const IMAGE_MIME: Readonly<Record<string, string>> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  ico: "image/x-icon",
  bmp: "image/bmp",
  avif: "image/avif",
}
const VIDEO_MIME: Readonly<Record<string, string>> = {
  mp4: "video/mp4",
  webm: "video/webm",
  mov: "video/quicktime",
  m4v: "video/x-m4v",
  ogv: "video/ogg",
}
const AUDIO_MIME: Readonly<Record<string, string>> = {
  mp3: "audio/mpeg",
  wav: "audio/wav",
  ogg: "audio/ogg",
  m4a: "audio/mp4",
  flac: "audio/flac",
  aac: "audio/aac",
}
const RAW_MIME: Readonly<Record<string, string>> = {
  ...IMAGE_MIME,
  ...VIDEO_MIME,
  ...AUDIO_MIME,
  svg: "image/svg+xml",
  pdf: "application/pdf",
  html: "text/html; charset=utf-8",
  htm: "text/html; charset=utf-8",
}

const PREVIEW_TEXT_BYTES = 1 * 1024 * 1024
const MAX_FULL_TEXT_BYTES = 8 * 1024 * 1024
const RANGE_FALLBACK_CHUNK_BYTES = 2 * 1024 * 1024

function detectMediaMeta(
  ext: string
): { kind: "image" | "video" | "audio" | "pdf"; mimeType: string } | null {
  if (IMAGE_MIME[ext]) return { kind: "image", mimeType: IMAGE_MIME[ext]! }
  if (VIDEO_MIME[ext]) return { kind: "video", mimeType: VIDEO_MIME[ext]! }
  if (AUDIO_MIME[ext]) return { kind: "audio", mimeType: AUDIO_MIME[ext]! }
  return ext === "pdf" ? { kind: "pdf", mimeType: "application/pdf" } : null
}

async function readBufferChunk(filePath: string, maxBytes: number): Promise<Buffer> {
  const fh = await fsp.open(filePath, "r")
  try {
    const buf = Buffer.allocUnsafe(maxBytes)
    const { bytesRead } = await fh.read(buf, 0, maxBytes, 0)
    return buf.subarray(0, bytesRead)
  } finally {
    await fh.close()
  }
}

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
    const stat = await fsp.stat(targetAbs)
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
        "Content-Type": RAW_MIME[ext] || "application/octet-stream",
        "Cache-Control": "no-store",
        "Accept-Ranges": "bytes",
        "X-Content-Type-Options": "nosniff",
      }
      if (ext === "html" || ext === "htm" || ext === "svg") {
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
    const media = detectMediaMeta(ext)
    if (media) return NextResponse.json({ kind: media.kind, ...base, mimeType: media.mimeType })

    const readLimit = full ? MAX_FULL_TEXT_BYTES : PREVIEW_TEXT_BYTES
    const truncated = stat.size > readLimit
    const bytesToRead = Math.min(stat.size, readLimit)
    const buf =
      bytesToRead === stat.size
        ? await fsp.readFile(targetAbs)
        : await readBufferChunk(targetAbs, bytesToRead)

    if (buf.subarray(0, Math.min(buf.length, 8192)).includes(0)) {
      return NextResponse.json({
        kind: "binary",
        ...base,
        reason: "Binary file cannot be displayed as text.",
      })
    }

    const kind =
      ext === "md" || ext === "mdx" || ext === "markdown"
        ? "markdown"
        : ext === "csv" || ext === "tsv"
          ? "csv"
          : ext === "html" || ext === "htm"
            ? "html"
            : ext === "svg"
              ? "svg"
              : "code"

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
    if (!rawRoot || !relPath || content === null) {
      return NextResponse.json({ error: "root, path, and content are required" }, { status: 400 })
    }

    const root = ensureValidWorkspace(rawRoot)
    const targetAbs = resolveWorkspacePath(root, relPath)
    try {
      if (!(await fsp.stat(targetAbs)).isFile())
        return NextResponse.json({ error: "Target file not found" }, { status: 404 })
    } catch {
      return NextResponse.json({ error: "Target file not found" }, { status: 404 })
    }

    await fsp.writeFile(targetAbs, content, "utf-8")
    const stat = await fsp.stat(targetAbs)
    return NextResponse.json({
      status: "saved",
      relativePath: toRelativePath(root, targetAbs),
      size: stat.size,
      mtimeMs: stat.mtimeMs,
    })
  } catch (err) {
    return jsonError(err, "Failed to save file", 400)
  }
}
