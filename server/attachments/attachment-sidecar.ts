import fs from "node:fs"
import path from "node:path"
import { v4 as uuidv4 } from "uuid"
import { getDataDir } from "@/server/db"
import { getDocumentExtension, isExtractedDocumentFilename } from "@/shared/documents/supported-formats"
import { splitPlainTextIntoSections } from "@/server/documents/extraction/extractors/text-splitter"
import type { ExtractedPage } from "@/server/documents/extraction/types"

const SAFE_FILE_ID_RE = /^[a-zA-Z0-9_-]{1,128}$/
const SAFE_EXT_RE = /^\.[a-z0-9]{1,16}$/
const PAGE_MARKER_PREFIX = "<!-- inflo:page:"
const ESCAPED_PAGE_MARKER_PREFIX = "<!-- inflo\\:page:"
const PAGE_HEADER_RE = /^<!-- inflo:page:(\d+) kind:(page|slide|sheet|section) -->\r?\n?/gm

export function getAttachmentsDir(): string {
  return process.env.INFLO_ATTACHMENTS_DIR
    ? path.resolve(process.env.INFLO_ATTACHMENTS_DIR)
    : path.join(getDataDir(), "attachments")
}

export function normalizeStorageExt(filenameOrExt: string): string {
  const raw = filenameOrExt.startsWith(".")
    ? filenameOrExt.toLowerCase()
    : getDocumentExtension(filenameOrExt)
  return SAFE_EXT_RE.test(raw) ? raw : ""
}

function assertSafeFileId(fileId: string): void {
  if (!SAFE_FILE_ID_RE.test(fileId)) {
    throw new Error(`Invalid attachment fileId: "${fileId}"`)
  }
}

export function getAttachmentDir(fileId: string): string {
  assertSafeFileId(fileId)
  const root = path.resolve(getAttachmentsDir())
  const resolved = path.resolve(root, fileId)
  const cmpRoot = process.platform === "win32" ? root.toLowerCase() : root
  const cmpResolved = process.platform === "win32" ? resolved.toLowerCase() : resolved
  if (!cmpResolved.startsWith(cmpRoot + path.sep)) {
    throw new Error(`Attachment path escapes storage root: "${fileId}"`)
  }
  return resolved
}

export function getAttachmentDiskPaths(
  fileId: string,
  storageExt: string,
  hasMarkdownSidecar: boolean
): { originalPath: string; markdownPath: string | null } {
  const dir = getAttachmentDir(fileId)
  const safeExt = normalizeStorageExt(storageExt)
  return {
    originalPath: path.join(dir, `original${safeExt}`),
    markdownPath: hasMarkdownSidecar ? path.join(dir, "extracted.md") : null,
  }
}

function escapePageMarkers(markdown: string): string {
  return markdown.replaceAll(PAGE_MARKER_PREFIX, ESCAPED_PAGE_MARKER_PREFIX)
}

function unescapePageMarkers(markdown: string): string {
  return markdown.replaceAll(ESCAPED_PAGE_MARKER_PREFIX, PAGE_MARKER_PREFIX)
}

export function serializeExtractedPages(pages: ExtractedPage[]): string {
  return pages
    .map((p) => `${PAGE_MARKER_PREFIX}${p.page} kind:${p.kind} -->\n${escapePageMarkers(p.markdown)}`)
    .join("\n\n")
}

export function parseExtractedPages(raw: string): ExtractedPage[] {
  if (!raw.trim()) return []
  const matches = Array.from(raw.matchAll(PAGE_HEADER_RE))
  if (matches.length === 0) return []
  const pages: ExtractedPage[] = []
  for (let i = 0; i < matches.length; i++) {
    const m = matches[i]!
    const pageNum = Number(m[1])
    const kind = m[2] as ExtractedPage["kind"]
    const bodyStart = (m.index ?? 0) + m[0].length
    const bodyEnd = i + 1 < matches.length ? (matches[i + 1]!.index ?? raw.length) : raw.length
    const markdown = unescapePageMarkers(raw.slice(bodyStart, bodyEnd)).trim()
    pages.push({ page: pageNum, kind, markdown })
  }
  return pages
}

function writeFileAtomic(targetPath: string, data: Buffer | string): void {
  const tmpPath = `${targetPath}.${uuidv4().slice(0, 8)}.part`
  try {
    fs.writeFileSync(tmpPath, data)
    fs.renameSync(tmpPath, targetPath)
  } catch (err) {
    try {
      fs.rmSync(tmpPath, { force: true })
    } catch {}
    throw err
  }
}

export function writeAttachmentFiles(
  fileId: string,
  storageExt: string,
  originalBuffer: Buffer,
  pages: ExtractedPage[] | null
): { originalPath: string; markdownPath: string | null } {
  const dir = getAttachmentDir(fileId)
  fs.mkdirSync(dir, { recursive: true })
  const hasSidecar = pages !== null
  const paths = getAttachmentDiskPaths(fileId, storageExt, hasSidecar)
  writeFileAtomic(paths.originalPath, originalBuffer)
  if (paths.markdownPath && pages !== null) {
    writeFileAtomic(paths.markdownPath, Buffer.from(serializeExtractedPages(pages), "utf8"))
  }
  return paths
}

export function hasAttachmentMarkdownSidecar(fileId: string): boolean {
  try {
    const dir = getAttachmentDir(fileId)
    return fs.existsSync(path.join(dir, "extracted.md"))
  } catch {
    return false
  }
}

export function readAttachmentPages(
  fileId: string,
  filename: string,
  storageExt: string | null | undefined
): ExtractedPage[] | null {
  if (storageExt === null || storageExt === undefined) return null
  let dir: string
  try {
    dir = getAttachmentDir(fileId)
  } catch {
    return null
  }
  const sidecarPath = path.join(dir, "extracted.md")
  if (fs.existsSync(sidecarPath)) {
    const raw = fs.readFileSync(sidecarPath, "utf8")
    return parseExtractedPages(raw)
  }

  const safeExt = normalizeStorageExt(storageExt)
  const originalPath = path.join(dir, `original${safeExt}`)
  if (!fs.existsSync(originalPath)) return null

  if (!isExtractedDocumentFilename(filename)) {
    const text = fs.readFileSync(originalPath, "utf8").replace(/^\uFEFF/, "")
    return splitPlainTextIntoSections(text, filename, "section")
  }
  return []
}

export function deleteAttachmentDir(fileId: string): void {
  try {
    const dir = getAttachmentDir(fileId)
    fs.rmSync(dir, { recursive: true, force: true })
  } catch {}
}

export function deleteAttachmentDirs(fileIds: Iterable<string>): void {
  for (const id of fileIds) {
    if (id) deleteAttachmentDir(id)
  }
}

export function sweepOrphanedAttachmentFiles(knownFileIds: ReadonlySet<string>): number {
  const root = path.resolve(getAttachmentsDir())
  if (!fs.existsSync(root)) return 0
  let removed = 0
  let entries: fs.Dirent[]
  try {
    entries = fs.readdirSync(root, { withFileTypes: true })
  } catch {
    return 0
  }
  for (const entry of entries) {
    const entryPath = path.join(root, entry.name)
    if (entry.isFile() && entry.name.endsWith(".part")) {
      try {
        fs.rmSync(entryPath, { force: true })
        removed++
      } catch {}
      continue
    }
    if (!entry.isDirectory()) continue
    if (!knownFileIds.has(entry.name)) {
      try {
        fs.rmSync(entryPath, { recursive: true, force: true })
        removed++
      } catch {}
      continue
    }
    try {
      const inner = fs.readdirSync(entryPath, { withFileTypes: true })
      for (const file of inner) {
        if (file.isFile() && file.name.endsWith(".part")) {
          fs.rmSync(path.join(entryPath, file.name), { force: true })
          removed++
        }
      }
    } catch {}
  }
  return removed
}

export function getImageAttachmentDiskPath(fileId: string, storageExt: string): string {
  const safeExt = normalizeStorageExt(storageExt)
  if (!safeExt) throw new Error("Invalid image storage extension")
  return path.join(getAttachmentDir(fileId), `original${safeExt}`)
}

export function writeImageAttachmentFile(fileId: string, storageExt: string, buffer: Buffer): string {
  const target = getImageAttachmentDiskPath(fileId, storageExt)
  fs.mkdirSync(path.dirname(target), { recursive: true })
  writeFileAtomic(target, buffer)
  return target
}

export function readImageAttachmentBytes(
  fileId: string,
  storageExt: string | null | undefined
): Buffer | null {
  if (!storageExt) return null
  try {
    return fs.readFileSync(getImageAttachmentDiskPath(fileId, storageExt))
  } catch {
    return null
  }
}
