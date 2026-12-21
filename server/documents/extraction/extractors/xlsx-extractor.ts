import {
  checkZipArchiveLimits,
  DocumentExtractionError,
  MAX_SHEET_CHARS,
} from "@/server/documents/extraction/limits"
import type { ExtractedPage } from "@/server/documents/extraction/types"
import { packagePages } from "@/server/documents/extraction/extractors/package-extractor"

const XLSX_ANCHOR_COMMENT_RE = /<!--\s*xlsx-export:\d+\s*-->\s*/g

function cleanSheetMarkdown(raw: string): string {
  return raw
    .replace(XLSX_ANCHOR_COMMENT_RE, "")
    .replace(/\r\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim()
}

export async function extractXlsxDocument(buffer: Buffer): Promise<{
  pages: ExtractedPage[]
  extractor: string
  warnings: string[]
}> {
  await checkZipArchiveLimits(buffer)
  const warnings: string[] = []

  try {
    const { exportXlsxStructured, initWasm, renderXlsxMarkdown } = await import("@betteroffice/xlsx")
    await initWasm()
    const structured = await exportXlsxStructured(new Uint8Array(buffer), {
      maxCells: 100_000,
      maxBytes: 8 * 1024 * 1024,
    })

    const pages: ExtractedPage[] = []
    for (let idx = 0; idx < structured.sheets.length; idx++) {
      const sheet = structured.sheets[idx]!
      const rendered = await renderXlsxMarkdown(
        {
          ...structured,
          sheets: [sheet],
          definedNames: [],
        },
        {
          maxRows: 500,
          maxColumns: 50,
          maxCells: 10_000,
          maxBytes: MAX_SHEET_CHARS,
        }
      )

      let markdown = cleanSheetMarkdown(rendered.markdown)
      if (rendered.truncated || sheet.truncated || markdown.length > MAX_SHEET_CHARS) {
        if (markdown.length > MAX_SHEET_CHARS) {
          markdown = `${markdown.slice(0, MAX_SHEET_CHARS).trimEnd()}\n\n_[Sheet truncated at 256 KB]_`
        } else {
          markdown = `${markdown}\n\n_[Sheet truncated due to size limits]_`
        }
        const sheetName = sheet.anchor.kind === "sheet" ? sheet.anchor.sheet.name : `Sheet ${idx + 1}`
        warnings.push(`Sheet "${sheetName}" was truncated at the per-sheet extraction limit.`)
      }

      if (markdown) {
        pages.push({
          page: idx + 1,
          kind: "sheet",
          markdown,
        })
      }
    }

    return {
      pages,
      extractor: "betteroffice-xlsx",
      warnings,
    }
  } catch (err) {
    if (err instanceof DocumentExtractionError) throw err
    warnings.push("Fell back to XML package extraction for XLSX workbook.")
    const fallback = await packagePages(".xlsx", buffer)
    return {
      pages: fallback.map((p) => ({
        page: p.page,
        kind: "sheet" as const,
        markdown: p.text,
      })),
      extractor: "package-xml",
      warnings,
    }
  }
}
