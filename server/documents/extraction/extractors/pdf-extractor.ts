import { DocumentExtractionError } from "@/server/documents/extraction/limits"
import type { ExtractedPage } from "@/server/documents/extraction/types"

function cleanExtractedText(text: string): string {
  if (!text) return ""
  return text
    .replace(/\r\n/g, "\n")
    .replace(/[ \t]+/g, " ")
    .replace(/(\p{L})-\n(?=\p{Ll})/gu, "$1")
    .replace(/(\p{Ll})\n(?=\p{Ll})/gu, "$1 ")
    .replace(/\n{3,}/g, "\n\n")
    .replace(/ *\n */g, "\n")
    .split("\n")
    .map((line) => line.trim())
    .join("\n")
    .trim()
}

// Only remove short, repeated margins. Never renumber blank physical pages.
export function cleanPdfPages(pages: string[][]) {
  for (const edge of [0, -1]) {
    const counts = new Map<string, number>()
    for (const lines of pages) {
      const margin = lines.at(edge)
      if (margin && margin.length < 100) counts.set(margin, (counts.get(margin) ?? 0) + 1)
    }
    for (const lines of pages) {
      if (lines.length > 1 && (counts.get(lines.at(edge)!) ?? 0) >= Math.max(3, pages.length * 0.7)) {
        lines.splice(edge, 1)
      }
    }
  }
  return pages
    .map((lines, i) => ({ page: i + 1, text: cleanExtractedText(lines.join("\n")) }))
    .filter((page) => page.text)
}

let modelPullPromise: Promise<boolean> | null = null

async function ensureLiteParseModels(): Promise<boolean> {
  const { models } = await import("@llamaindex/liteparse")
  const installed = models.list()
  if (installed.some((m) => m.name === "ocria-nano" && m.complete)) {
    return true
  }
  if (process.env.INFLO_EMBED_OFFLINE === "1") {
    return false
  }
  if (!modelPullPromise) {
    modelPullPromise = models
      .pull("ocria-nano", { quiet: true })
      .then(() => true)
      .catch(() => false)
      .finally(() => {
        modelPullPromise = null
      })
  }
  return modelPullPromise
}

function isPasswordError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err)
  return /password|encrypted/i.test(msg)
}

async function extractPdfWithUnpdf(buffer: Buffer): Promise<ExtractedPage[]> {
  const { getDocumentProxy } = await import("unpdf")
  let pdf: Awaited<ReturnType<typeof getDocumentProxy>>
  try {
    pdf = await getDocumentProxy(new Uint8Array(buffer))
  } catch (err) {
    if (isPasswordError(err)) {
      throw new DocumentExtractionError("PDF is password-protected or encrypted.", 422)
    }
    throw new DocumentExtractionError("Invalid or corrupted PDF file.", 422)
  }
  const pages: string[][] = []
  try {
    for (let n = 1; n <= pdf.numPages; n++) {
      const page = await pdf.getPage(n)
      const { items } = await page.getTextContent()
      let text = ""
      for (const item of items) {
        if ("str" in item) text += item.str + (item.hasEOL ? "\n" : "")
      }
      pages.push(
        text
          .trim()
          .split("\n")
          .map((line) => line.trim())
      )
      page.cleanup()
    }
  } finally {
    await pdf.destroy()
  }
  return cleanPdfPages(pages).map((p) => ({
    page: p.page,
    kind: "page" as const,
    markdown: p.text,
  }))
}

export async function extractPdfDocument(buffer: Buffer): Promise<{
  pages: ExtractedPage[]
  extractor: string
  warnings: string[]
}> {
  const warnings: string[] = []
  const offline = process.env.INFLO_EMBED_OFFLINE === "1"

  try {
    const { LiteParse } = await import("@llamaindex/liteparse")
    const hasOcria = await ensureLiteParseModels()
    if (!hasOcria && offline) {
      warnings.push("OCR model unavailable while offline; extracted native PDF text only.")
    }

    const parser = new LiteParse({
      outputFormat: "markdown",
      ocrEnabled: hasOcria,
      ...(hasOcria ? { ocrBackend: "ocria-nano" as const } : {}),
      imageMode: "placeholder",
      quiet: true,
      ocrFailureFatal: false,
    })

    const result = await parser.parse(buffer)
    let pages: ExtractedPage[] = []

    if (Array.isArray(result.pages) && result.pages.length > 0) {
      pages = result.pages
        .map((p, idx) => ({
          page: typeof p.pageNum === "number" && p.pageNum > 0 ? p.pageNum : idx + 1,
          kind: "page" as const,
          markdown: (p.markdown || p.text || "").replace(/\r\n/g, "\n").trim(),
        }))
        .filter((p) => p.markdown.length > 0)
    } else if (typeof result.text === "string" && result.text.trim()) {
      pages = result.text
        .split(/\r?\n-----\r?\n/)
        .map((chunk, idx) => ({
          page: idx + 1,
          kind: "page" as const,
          markdown: chunk.replace(/\r\n/g, "\n").trim(),
        }))
        .filter((p) => p.markdown.length > 0)
    }

    if (pages.length > 0) {
      return { pages, extractor: "liteparse", warnings }
    }
  } catch (err) {
    if (isPasswordError(err)) {
      throw new DocumentExtractionError("PDF is password-protected or encrypted.", 422)
    }
    warnings.push(
      `LiteParse failed (${err instanceof Error ? err.message : "unknown error"}); fell back to unpdf.`
    )
  }

  const fallbackPages = await extractPdfWithUnpdf(buffer)
  if (fallbackPages.length === 0) {
    warnings.push("No extractable text found in PDF.")
  }
  return {
    pages: fallbackPages,
    extractor: "unpdf",
    warnings,
  }
}
