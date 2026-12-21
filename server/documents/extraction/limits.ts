import type JSZip from "jszip"

export const MAX_ARCHIVE_ENTRIES = 8192
export const MAX_ARCHIVE_INFLATED_BYTES = 32 * 1024 * 1024
export const MAX_EXTRACTED_TEXT_CHARS = 8 * 1024 * 1024
export const MAX_XML_DEPTH = 128
export const MAX_SHEET_CHARS = 256 * 1024

export class DocumentExtractionError extends Error {
  readonly status: 413 | 422

  constructor(message: string, status: 413 | 422 = 422) {
    super(message)
    this.name = "DocumentExtractionError"
    this.status = status
  }
}

export function isDocumentExtractionError(err: unknown): err is DocumentExtractionError {
  return err instanceof DocumentExtractionError
}

export async function checkZipArchiveLimits(buffer: Buffer): Promise<{
  zip: JSZip
  entryNames: string[]
}> {
  const { default: JSZipMod } = await import("jszip")
  let zip: JSZip
  try {
    zip = await JSZipMod.loadAsync(buffer)
  } catch {
    throw new DocumentExtractionError("Invalid or corrupted archive document.", 422)
  }

  const entryNames = Object.keys(zip.files)
  if (entryNames.length > MAX_ARCHIVE_ENTRIES) {
    throw new DocumentExtractionError("Document has too many archive entries.", 422)
  }

  let remainingBytes = MAX_ARCHIVE_INFLATED_BYTES
  for (const name of entryNames) {
    const entry = zip.files[name]
    if (!entry || entry.dir) continue
    await new Promise<void>((resolve, reject) => {
      const stream = entry.nodeStream("nodebuffer")
      stream.on("data", (chunk: Buffer) => {
        remainingBytes -= chunk.length
        if (remainingBytes < 0) {
          stream.pause()
          reject(new DocumentExtractionError("Expanded document exceeds the 32 MiB size limit.", 413))
        }
      })
      stream.once("end", resolve)
      stream.once("error", () =>
        reject(new DocumentExtractionError("Failed to read archive document entries.", 422))
      )
    })
  }

  return { zip, entryNames }
}

export function assertUtf8Text(buffer: Buffer): string {
  if (buffer.includes(0)) {
    throw new DocumentExtractionError("File contains binary NUL bytes and cannot be read as UTF-8 text.", 422)
  }
  const decoded = buffer.toString("utf8").replace(/^\uFEFF/, "")
  if (decoded.length > MAX_EXTRACTED_TEXT_CHARS) {
    throw new DocumentExtractionError("Document exceeds the 8 MiB text limit.", 413)
  }
  return decoded
}

export function enforceTextLimit<T extends { markdown: string }>(pages: T[]): T[] {
  let totalChars = 0
  for (const p of pages) {
    totalChars += p.markdown.length
    if (totalChars > MAX_EXTRACTED_TEXT_CHARS) {
      throw new DocumentExtractionError("Extracted document text exceeds the 8 MiB limit.", 413)
    }
  }
  return pages
}
