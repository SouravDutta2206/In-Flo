import { checkZipArchiveLimits, DocumentExtractionError } from "@/server/documents/extraction/limits"
import { htmlToMarkdown } from "@/server/documents/extraction/extractors/markdown-helpers"
import { packagePages } from "@/server/documents/extraction/extractors/package-extractor"
import { splitPlainTextIntoSections } from "@/server/documents/extraction/extractors/text-splitter"
import type { ExtractedPage } from "@/server/documents/extraction/types"

export async function extractDocxDocument(buffer: Buffer): Promise<{
  pages: ExtractedPage[]
  extractor: string
  warnings: string[]
}> {
  const { entryNames } = await checkZipArchiveLimits(buffer)
  const mammoth = await import("mammoth")
  const warnings: string[] = []
  try {
    const result = await mammoth.convertToHtml({ buffer })
    const html = result.value || ""
    for (const msg of result.messages ?? []) {
      if (msg.type === "error") warnings.push(msg.message)
    }
    const markdown = htmlToMarkdown(html)
    const pages = splitPlainTextIntoSections(markdown, "document.md", "page")
    return {
      pages,
      extractor: "mammoth",
      warnings,
    }
  } catch (err) {
    if (err instanceof DocumentExtractionError) throw err
    if (entryNames.includes("word/document.xml")) {
      warnings.push("Fell back to XML package extraction for DOCX document.")
      const fallback = await packagePages(".docx", buffer)
      return {
        pages: fallback.map((p) => ({
          page: p.page,
          kind: "page" as const,
          markdown: p.text,
        })),
        extractor: "package-xml",
        warnings,
      }
    }
    throw new DocumentExtractionError("Invalid or corrupted DOCX document.", 422)
  }
}
