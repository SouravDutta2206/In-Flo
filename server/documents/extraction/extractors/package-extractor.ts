import {
  assertUtf8Text,
  checkZipArchiveLimits,
  DocumentExtractionError,
  MAX_EXTRACTED_TEXT_CHARS,
  MAX_XML_DEPTH,
} from "@/server/documents/extraction/limits"
import type { ExtractedPage } from "@/server/documents/extraction/types"

// Limit actual inflated bytes across all indexed parts, including shared strings.
export async function packagePages(
  ext: string,
  buffer: Buffer
): Promise<Array<{ page: number; text: string }>> {
  const [{ zip, entryNames }, { SaxesParser }] = await Promise.all([
    checkZipArchiveLimits(buffer),
    import("saxes"),
  ])

  let textBudget = MAX_EXTRACTED_TEXT_CHARS
  async function part(partPath: string): Promise<string> {
    const file = zip.file(partPath)
    if (!file) throw new DocumentExtractionError("Missing document part.", 422)
    return file.async("string")
  }

  const shared: string[] = []
  function extract(xml: string, strings = false): string {
    const parser = new SaxesParser()
    const pieces: string[] = []
    let reading = 0,
      skip = 0,
      ref = false,
      cell = "",
      depth = 0
    const add = (value: string) => {
      textBudget -= value.length
      if (textBudget < 0) {
        throw new DocumentExtractionError("Document exceeds the searchable text limit.", 413)
      }
      if (strings) cell += value
      else pieces.push(value)
    }
    const selected = /^(?:w:t|a:t|text:p|text:h|t|v)$/
    parser.on("opentag", (tag) => {
      if (++depth > MAX_XML_DEPTH) {
        throw new DocumentExtractionError("Document markup is too deeply nested.", 422)
      }
      if (tag.name === "c") ref = tag.attributes.t === "s"
      if (selected.test(tag.name)) reading++
      if (["script", "style", "office:annotation", "presentation:notes"].includes(tag.name)) skip++
    })
    parser.on("text", (value) => {
      if (reading && !skip) add(ref ? (shared[Number(value)] ?? "") : value)
    })
    parser.on("closetag", (tag) => {
      depth--
      if (selected.test(tag.name)) reading--
      if (["script", "style", "office:annotation", "presentation:notes"].includes(tag.name)) skip--
      if (strings && tag.name === "si") {
        shared.push(cell)
        cell = ""
      }
      if (
        !strings &&
        !skip &&
        ["w:p", "a:p", "text:p", "text:h", "row", "p", "br", "li", "h1", "h2", "h3"].includes(tag.name)
      ) {
        add("\n")
      }
      if (tag.name === "c") {
        ref = false
        add("\t")
      }
    })
    parser.write(xml).close()
    return pieces.join("").trim()
  }

  if (ext === ".xlsx" && zip.file("xl/sharedStrings.xml")) {
    extract(await part("xl/sharedStrings.xml"), true)
  }

  const pattern =
    ext === ".docx"
      ? /^word\/document\.xml$/
      : ext === ".xlsx"
        ? /^xl\/worksheets\/sheet\d+\.xml$/
        : ext === ".pptx"
          ? /^ppt\/slides\/slide\d+\.xml$/
          : /^content\.xml$/

  const parts = entryNames
    .filter((entryPath) => pattern.test(entryPath))
    .sort((a, b) => a.localeCompare(b, "en", { numeric: true }))

  const result: Array<{ page: number; text: string }> = []
  for (const [i, entryPath] of parts.entries()) {
    const text = extract(await part(entryPath))
    if (text) result.push({ page: i + 1, text })
  }
  return result
}

export async function extractOdfDocument(
  ext: ".odt" | ".ods" | ".odp",
  buffer: Buffer
): Promise<{
  pages: ExtractedPage[]
  extractor: string
  warnings: string[]
}> {
  const kind: ExtractedPage["kind"] = ext === ".ods" ? "sheet" : ext === ".odp" ? "slide" : "page"
  const raw = await packagePages(ext, buffer)
  return {
    pages: raw.map((p) => ({ page: p.page, kind, markdown: p.text })),
    extractor: "odf-xml",
    warnings: [],
  }
}

export function extractIpynbDocument(buffer: Buffer): {
  pages: ExtractedPage[]
  extractor: string
  warnings: string[]
} {
  const text = assertUtf8Text(buffer)
  let notebook: { cells?: unknown; metadata?: { kernelspec?: { language?: string } } }
  try {
    notebook = JSON.parse(text) as { cells?: unknown; metadata?: { kernelspec?: { language?: string } } }
  } catch {
    throw new DocumentExtractionError("Invalid JSON in Jupyter notebook.", 422)
  }
  if (!notebook || typeof notebook !== "object" || !Array.isArray(notebook.cells)) {
    throw new DocumentExtractionError("Invalid notebook: missing cells array.", 422)
  }
  const lang = notebook.metadata?.kernelspec?.language || "python"
  const pages: ExtractedPage[] = []
  for (let i = 0; i < notebook.cells.length; i++) {
    const cell = notebook.cells[i] as { cell_type?: string; source?: unknown } | null
    const raw = Array.isArray(cell?.source)
      ? cell.source.filter((v): v is string => typeof v === "string").join("")
      : typeof cell?.source === "string"
        ? cell.source
        : ""
    const trimmed = raw.replace(/\r\n/g, "\n").trim()
    if (!trimmed) continue
    const markdown = cell?.cell_type === "code" ? `\`\`\`${lang}\n${trimmed}\n\`\`\`` : trimmed
    pages.push({ page: i + 1, kind: "section", markdown })
  }
  return {
    pages,
    extractor: "ipynb",
    warnings: [],
  }
}
