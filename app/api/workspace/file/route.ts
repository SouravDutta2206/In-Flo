import fs from "node:fs"
import path from "node:path"
import { NextRequest, NextResponse } from "next/server"
import {
  ensureValidWorkspace,
  resolveWorkspacePath,
  resolveWorkspaceTarget,
  toRelativePath,
} from "@/server/tools/workspace-guard"

export const runtime = "nodejs"

const IMAGE_MIME: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  ico: "image/x-icon",
  bmp: "image/bmp",
  avif: "image/avif",
}

const VIDEO_MIME: Record<string, string> = {
  mp4: "video/mp4",
  webm: "video/webm",
  mov: "video/quicktime",
  m4v: "video/x-m4v",
  ogv: "video/ogg",
}

const AUDIO_MIME: Record<string, string> = {
  mp3: "audio/mpeg",
  wav: "audio/wav",
  ogg: "audio/ogg",
  m4a: "audio/mp4",
  flac: "audio/flac",
  aac: "audio/aac",
}

const RAW_MIME: Record<string, string> = {
  ...IMAGE_MIME,
  ...VIDEO_MIME,
  ...AUDIO_MIME,
  svg: "image/svg+xml",
  pdf: "application/pdf",
  html: "text/html; charset=utf-8",
  htm: "text/html; charset=utf-8",
}

const LANG_MAP: Record<string, string> = {
  ts: "typescript",
  mts: "typescript",
  cts: "typescript",
  tsx: "tsx",
  js: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  jsx: "jsx",
  json: "json",
  jsonc: "json",
  md: "markdown",
  mdx: "markdown",
  markdown: "markdown",
  css: "css",
  scss: "scss",
  sass: "scss",
  less: "less",
  html: "markup",
  htm: "markup",
  xml: "markup",
  svg: "markup",
  py: "python",
  rs: "rust",
  go: "go",
  java: "java",
  kt: "kotlin",
  kts: "kotlin",
  c: "c",
  h: "c",
  cpp: "cpp",
  cc: "cpp",
  cxx: "cpp",
  hpp: "cpp",
  cs: "csharp",
  sh: "bash",
  bash: "bash",
  zsh: "bash",
  ps1: "powershell",
  psm1: "powershell",
  yml: "yaml",
  yaml: "yaml",
  toml: "toml",
  sql: "sql",
  csv: "csv",
  tsv: "tsv",
  txt: "text",
  env: "bash",
  graphql: "graphql",
  gql: "graphql",
  rb: "ruby",
  php: "php",
  swift: "swift",
  dart: "dart",
  lua: "lua",
  r: "r",
  scala: "scala",
  diff: "diff",
  patch: "diff",
  ini: "ini",
  cfg: "ini",
  conf: "ini",
  dockerfile: "docker",
  makefile: "makefile",
  prisma: "graphql",
  vue: "markup",
  svelte: "markup",
  astro: "markup",
}

const FILENAME_LANG_MAP: Record<string, string> = {
  dockerfile: "docker",
  makefile: "makefile",
  ".gitignore": "bash",
  ".dockerignore": "bash",
  ".env": "bash",
  ".env.local": "bash",
  ".env.example": "bash",
  ".npmrc": "ini",
  ".editorconfig": "ini",
}

const PREVIEW_TEXT_BYTES = 1 * 1024 * 1024 // 1 MB initial preview
const MAX_FULL_TEXT_BYTES = 8 * 1024 * 1024 // 8 MB when explicitly requesting full file

function detectLanguage(name: string, ext: string): string {
  const lowerName = name.toLowerCase()
  if (FILENAME_LANG_MAP[lowerName]) return FILENAME_LANG_MAP[lowerName]
  if (lowerName.startsWith("dockerfile.")) return "docker"
  if (lowerName.startsWith(".env.")) return "bash"
  return LANG_MAP[ext] || "text"
}

function readBufferChunk(filePath: string, maxBytes: number): Buffer {
  const fd = fs.openSync(filePath, "r")
  try {
    const buf = Buffer.allocUnsafe(maxBytes)
    const bytesRead = fs.readSync(fd, buf, 0, maxBytes, 0)
    return buf.subarray(0, bytesRead)
  } finally {
    fs.closeSync(fd)
  }
}

export async function GET(req: NextRequest) {
  const { searchParams } = req.nextUrl
  const rawRoot = searchParams.get("root") || process.env.INFLO_DEFAULT_WORKSPACE || process.cwd()
  const relPath = searchParams.get("path") || ""
  const raw = searchParams.get("raw") === "1"
  const download = searchParams.get("download") === "1"
  const full = searchParams.get("full") === "1"
  const resolveOnly = searchParams.get("resolve") === "1"
  const hints = searchParams.getAll("hint").filter(Boolean)

  if (!relPath) {
    return NextResponse.json({ error: "File path is required" }, { status: 400 })
  }

  try {
    const root = ensureValidWorkspace(rawRoot)
    const resolved = resolveWorkspaceTarget(root, relPath, hints)

    if (resolveOnly) {
      if (!resolved) {
        return NextResponse.json({ found: false, relativePath: null })
      }
      return NextResponse.json({
        found: true,
        relativePath: resolved.relativePath,
        isDirectory: resolved.isDirectory,
        resolvedBySearch: resolved.resolvedBySearch,
      })
    }

    if (!resolved) {
      return NextResponse.json({ error: "File not found" }, { status: 404 })
    }

    const targetAbs = resolved.absPath
    const stat = fs.statSync(targetAbs)
    if (stat.isDirectory()) {
      return NextResponse.json(
        {
          error: "Path is a directory, not a file",
          isDirectory: true,
          relativePath: resolved.relativePath,
        },
        { status: 400 }
      )
    }
    if (!stat.isFile()) {
      return NextResponse.json({ error: "File not found" }, { status: 404 })
    }

    const name = path.basename(targetAbs)
    const ext = path.extname(name).toLowerCase().replace(/^\./, "")
    const normalizedRel = toRelativePath(root, targetAbs)
    const rawUrl = `/api/workspace/file?root=${encodeURIComponent(root)}&path=${encodeURIComponent(normalizedRel)}&raw=1`
    const downloadUrl = `${rawUrl}&download=1`

    if (raw) {
      const contentType = RAW_MIME[ext] || "application/octet-stream"
      const rangeHeader = req.headers.get("range")
      const headers: Record<string, string> = {
        "Content-Type": contentType,
        "Cache-Control": "no-store",
        "Accept-Ranges": "bytes",
      }
      if (download) {
        const safeName = name.replace(/["\\\r\n]/g, "_")
        headers["Content-Disposition"] = `attachment; filename="${safeName}"`
      }

      // Support HTTP Range requests for video/audio scrubbing
      if (rangeHeader && !download && stat.size > 0) {
        const match = rangeHeader.match(/bytes=(\d*)-(\d*)/)
        if (match) {
          const start = match[1] ? Number.parseInt(match[1], 10) : 0
          const end = match[2]
            ? Math.min(Number.parseInt(match[2], 10), stat.size - 1)
            : Math.min(start + 2 * 1024 * 1024 - 1, stat.size - 1)
          if (start >= 0 && start <= end && end < stat.size) {
            const chunkSize = end - start + 1
            const fd = fs.openSync(targetAbs, "r")
            try {
              const chunk = Buffer.allocUnsafe(chunkSize)
              fs.readSync(fd, chunk, 0, chunkSize, start)
              return new NextResponse(chunk, {
                status: 206,
                headers: {
                  ...headers,
                  "Content-Range": `bytes ${start}-${end}/${stat.size}`,
                  "Content-Length": String(chunkSize),
                },
              })
            } finally {
              fs.closeSync(fd)
            }
          }
        }
      }

      const buf = fs.readFileSync(targetAbs)
      headers["Content-Length"] = String(buf.length)
      return new NextResponse(buf, { headers })
    }

    if (IMAGE_MIME[ext]) {
      return NextResponse.json({
        kind: "image",
        name,
        relativePath: normalizedRel,
        size: stat.size,
        mtimeMs: stat.mtimeMs,
        ext,
        mimeType: IMAGE_MIME[ext],
        rawUrl,
        downloadUrl,
      })
    }

    if (VIDEO_MIME[ext]) {
      return NextResponse.json({
        kind: "video",
        name,
        relativePath: normalizedRel,
        size: stat.size,
        mtimeMs: stat.mtimeMs,
        ext,
        mimeType: VIDEO_MIME[ext],
        rawUrl,
        downloadUrl,
      })
    }

    if (AUDIO_MIME[ext]) {
      return NextResponse.json({
        kind: "audio",
        name,
        relativePath: normalizedRel,
        size: stat.size,
        mtimeMs: stat.mtimeMs,
        ext,
        mimeType: AUDIO_MIME[ext],
        rawUrl,
        downloadUrl,
      })
    }

    if (ext === "pdf") {
      return NextResponse.json({
        kind: "pdf",
        name,
        relativePath: normalizedRel,
        size: stat.size,
        mtimeMs: stat.mtimeMs,
        ext,
        mimeType: "application/pdf",
        rawUrl,
        downloadUrl,
      })
    }

    const readLimit = full ? MAX_FULL_TEXT_BYTES : PREVIEW_TEXT_BYTES
    const truncated = stat.size > readLimit
    const bytesToRead = Math.min(stat.size, readLimit)
    const buf =
      bytesToRead === stat.size
        ? fs.readFileSync(targetAbs)
        : readBufferChunk(targetAbs, bytesToRead)

    // Detect binary null bytes in first 8KB
    const sample = buf.subarray(0, Math.min(buf.length, 8192))
    if (sample.includes(0)) {
      return NextResponse.json({
        kind: "binary",
        name,
        relativePath: normalizedRel,
        size: stat.size,
        mtimeMs: stat.mtimeMs,
        ext,
        rawUrl,
        downloadUrl,
        reason: "Binary file cannot be displayed as text.",
      })
    }

    const content = buf.toString("utf-8")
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
      name,
      relativePath: normalizedRel,
      size: stat.size,
      byteLength: stat.size,
      mtimeMs: stat.mtimeMs,
      ext,
      language: detectLanguage(name, ext),
      content,
      truncated,
      canLoadFull: truncated && stat.size <= MAX_FULL_TEXT_BYTES,
      rawUrl,
      downloadUrl,
    })
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Failed to read file" },
      { status: 400 }
    )
  }
}

export async function PUT(req: NextRequest) {
  try {
    const body = await req.json().catch(() => ({}))
    const rawRoot = typeof body.root === "string" ? body.root : ""
    const relPath = typeof body.path === "string" ? body.path : ""
    const content = typeof body.content === "string" ? body.content : null

    if (!rawRoot || !relPath || content === null) {
      return NextResponse.json(
        { error: "root, path, and content are required" },
        { status: 400 }
      )
    }

    const root = ensureValidWorkspace(rawRoot)
    const targetAbs = resolveWorkspacePath(root, relPath)
    if (!fs.existsSync(targetAbs) || !fs.statSync(targetAbs).isFile()) {
      return NextResponse.json({ error: "Target file not found" }, { status: 404 })
    }

    fs.writeFileSync(targetAbs, content, "utf-8")
    const stat = fs.statSync(targetAbs)

    return NextResponse.json({
      status: "saved",
      relativePath: toRelativePath(root, targetAbs),
      size: stat.size,
      mtimeMs: stat.mtimeMs,
    })
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Failed to save file" },
      { status: 400 }
    )
  }
}
