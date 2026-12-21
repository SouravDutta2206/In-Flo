import { getDocumentExtension, isExtractedDocumentFilename } from "@/shared/documents/supported-formats"
import {
  assertUtf8Text,
  checkZipArchiveLimits,
  DocumentExtractionError,
  enforceTextLimit,
} from "@/server/documents/extraction/limits"
import { extractDocxDocument } from "@/server/documents/extraction/extractors/docx-extractor"
import {
  extractEmlDocument,
  extractHtmlDocument,
} from "@/server/documents/extraction/extractors/html-eml-extractor"
import {
  extractIpynbDocument,
  extractOdfDocument,
  packagePages,
} from "@/server/documents/extraction/extractors/package-extractor"
import { cleanPdfPages, extractPdfDocument } from "@/server/documents/extraction/extractors/pdf-extractor"
import { extractPptxDocument } from "@/server/documents/extraction/extractors/pptx-extractor"
import { splitPlainTextIntoSections } from "@/server/documents/extraction/extractors/text-splitter"
import { extractXlsxDocument } from "@/server/documents/extraction/extractors/xlsx-extractor"
import type {
  DocumentOutlineEntry,
  ExtractedDocument,
  ExtractedPage,
} from "@/server/documents/extraction/types"

export type { DocumentOutlineEntry, ExtractedDocument, ExtractedPage }
export { cleanPdfPages, packagePages }

function isPdfMagic(buffer: Buffer): boolean {
  if (buffer.length < 5) return false
  // Allow optional UTF-8 BOM or leading whitespace before %PDF-
  const head = buffer.subarray(0, Math.min(buffer.length, 32)).toString("ascii")
  return head.includes("%PDF-")
}

function isZipMagic(buffer: Buffer): boolean {
  return (
    buffer.length >= 4 &&
    buffer[0] === 0x50 &&
    buffer[1] === 0x4b &&
    (buffer[2] === 0x03 || buffer[2] === 0x05 || buffer[2] === 0x07) &&
    (buffer[3] === 0x04 || buffer[3] === 0x06 || buffer[3] === 0x08)
  )
}

async function sniffZipFormat(
  buffer: Buffer,
  fallbackExt: string
): Promise<".docx" | ".xlsx" | ".pptx" | ".odt" | ".ods" | ".odp" | null> {
  const { zip, entryNames } = await checkZipArchiveLimits(buffer)
  if (entryNames.includes("word/document.xml")) return ".docx"
  if (
    entryNames.includes("xl/workbook.xml") ||
    entryNames.some((n) => /^xl\/worksheets\/sheet\d+\.xml$/.test(n))
  ) {
    return ".xlsx"
  }
  if (
    entryNames.includes("ppt/presentation.xml") ||
    entryNames.some((n) => /^ppt\/slides\/slide\d+\.xml$/.test(n))
  ) {
    return ".pptx"
  }
  const mimeFile = zip.file("mimetype")
  if (mimeFile) {
    const mime = (await mimeFile.async("string")).trim()
    if (mime.includes("opendocument.text")) return ".odt"
    if (mime.includes("opendocument.spreadsheet")) return ".ods"
    if (mime.includes("opendocument.presentation")) return ".odp"
  }
  if (entryNames.includes("content.xml")) {
    if (fallbackExt === ".ods" || fallbackExt === ".odp" || fallbackExt === ".odt") return fallbackExt
    return ".odt"
  }
  if (
    fallbackExt === ".docx" ||
    fallbackExt === ".xlsx" ||
    fallbackExt === ".pptx" ||
    fallbackExt === ".odt" ||
    fallbackExt === ".ods" ||
    fallbackExt === ".odp"
  ) {
    return fallbackExt
  }
  return null
}

export function buildDocumentOutline(pages: ExtractedPage[]): DocumentOutlineEntry[] {
  return pages.map((p) => {
    const lines = p.markdown
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean)
    const headingLine = lines.find((l) => /^#{1,6}\s+\S/.test(l))
    const rawTitle = headingLine ? headingLine.replace(/^#{1,6}\s+/, "") : (lines[0] ?? `Page ${p.page}`)
    const cleaned = rawTitle.replace(/\s+/g, " ").trim()
    const title = cleaned.length > 100 ? `${cleaned.slice(0, 97)}...` : cleaned
    return {
      page: p.page,
      title: title || `Page ${p.page}`,
      chars: p.markdown.length,
    }
  })
}

export async function extractDocument(filename: string, buffer: Buffer): Promise<ExtractedDocument> {
  if (!buffer || buffer.length === 0) {
    throw new DocumentExtractionError("File is empty.", 422)
  }

  const ext = getDocumentExtension(filename)

  // Magic-byte sniffing takes precedence over file extension for PDF and ZIP-based office packages.
  if (isPdfMagic(buffer) || ext === ".pdf") {
    if (!isPdfMagic(buffer)) {
      throw new DocumentExtractionError("Invalid PDF file (missing %PDF- header).", 422)
    }
    const { pages, extractor, warnings } = await extractPdfDocument(buffer)
    enforceTextLimit(pages)
    return {
      pages,
      outline: buildDocumentOutline(pages),
      extractor,
      needsMarkdownSidecar: true,
      warnings,
    }
  }

  const isZipExt =
    ext === ".docx" ||
    ext === ".xlsx" ||
    ext === ".pptx" ||
    ext === ".odt" ||
    ext === ".ods" ||
    ext === ".odp"

  if (isZipMagic(buffer) || isZipExt) {
    if (!isZipMagic(buffer)) {
      throw new DocumentExtractionError(`Invalid or corrupted ${ext.slice(1).toUpperCase()} archive.`, 422)
    }
    const detectedZipExt = await sniffZipFormat(buffer, ext)
    if (!detectedZipExt) {
      throw new DocumentExtractionError("Unsupported or unrecognized archive format.", 422)
    }
    let extracted: { pages: ExtractedPage[]; extractor: string; warnings: string[] }
    switch (detectedZipExt) {
      case ".docx":
        extracted = await extractDocxDocument(buffer)
        break
      case ".xlsx":
        extracted = await extractXlsxDocument(buffer)
        break
      case ".pptx":
        extracted = await extractPptxDocument(buffer)
        break
      case ".odt":
      case ".ods":
      case ".odp":
        extracted = await extractOdfDocument(detectedZipExt, buffer)
        break
    }
    enforceTextLimit(extracted.pages)
    return {
      pages: extracted.pages,
      outline: buildDocumentOutline(extracted.pages),
      extractor: extracted.extractor,
      needsMarkdownSidecar: true,
      warnings: extracted.warnings,
    }
  }

  if (ext === ".html" || ext === ".htm") {
    const extracted = extractHtmlDocument(buffer)
    enforceTextLimit(extracted.pages)
    return {
      pages: extracted.pages,
      outline: buildDocumentOutline(extracted.pages),
      extractor: extracted.extractor,
      needsMarkdownSidecar: true,
      warnings: extracted.warnings,
    }
  }

  if (ext === ".eml") {
    const extracted = await extractEmlDocument(buffer)
    enforceTextLimit(extracted.pages)
    return {
      pages: extracted.pages,
      outline: buildDocumentOutline(extracted.pages),
      extractor: extracted.extractor,
      needsMarkdownSidecar: true,
      warnings: extracted.warnings,
    }
  }

  if (ext === ".ipynb") {
    const extracted = extractIpynbDocument(buffer)
    enforceTextLimit(extracted.pages)
    return {
      pages: extracted.pages,
      outline: buildDocumentOutline(extracted.pages),
      extractor: extracted.extractor,
      needsMarkdownSidecar: true,
      warnings: extracted.warnings,
    }
  }

  // Pure-text formats: validate UTF-8 and split deterministically into virtual sections (no sidecar).
  const text = assertUtf8Text(buffer)
  const pages = splitPlainTextIntoSections(text, filename, "section")
  return {
    pages,
    outline: buildDocumentOutline(pages),
    extractor: "text",
    needsMarkdownSidecar: isExtractedDocumentFilename(filename),
    warnings: [],
  }
}

export async function extractDocumentPages(
  filename: string,
  buffer: Buffer
): Promise<Array<{ page: number; text: string }>> {
  const extracted = await extractDocument(filename, buffer)
  if (!extracted.needsMarkdownSidecar) {
    const decoded = buffer
      .toString("utf-8")
      .replace(/^\uFEFF/, "")
      .trim()
    return decoded ? [{ page: 1, text: decoded }] : []
  }
  return extracted.pages.map((p) => ({ page: p.page, text: p.markdown }))
}
