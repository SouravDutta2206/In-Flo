import path from "node:path"
import { DOCUMENT_PACKAGES } from "@/shared/documents/supported-formats"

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

// Limit actual inflated bytes across all indexed parts, including shared strings.
export async function packagePages(ext: string, buffer: Buffer) {
  const [{ default: JSZip }, { SaxesParser }] = await Promise.all([import("jszip"), import("saxes")])
  const zip = await JSZip.loadAsync(buffer)
  const paths = Object.keys(zip.files)
  if (paths.length > 8192) throw new Error("Document has too many parts.")
  let budget = 32 * 1024 * 1024
  let textBudget = 8 * 1024 * 1024
  async function part(partPath: string) {
    const file = zip.file(partPath)
    if (!file) throw new Error("Missing document part.")
    const chunks: Buffer[] = []
    await new Promise<void>((resolve, reject) => {
      const stream = file.nodeStream("nodebuffer")
      stream.on("data", (chunk: Buffer) => {
        budget -= chunk.length
        if (budget < 0) {
          stream.pause()
          reject(new Error("Expanded document exceeds the indexing limit."))
          return
        }
        chunks.push(chunk)
      })
      stream.once("end", resolve)
      stream.once("error", reject)
    })
    return Buffer.concat(chunks).toString("utf8")
  }
  const shared: string[] = []
  function extract(xml: string, strings = false) {
    const parser = new SaxesParser()
    const pieces: string[] = []
    let reading = 0,
      skip = 0,
      ref = false,
      cell = "",
      depth = 0
    const add = (value: string) => {
      textBudget -= value.length
      if (textBudget < 0) throw new Error("Document exceeds the searchable text limit.")
      if (strings) cell += value
      else pieces.push(value)
    }
    const selected = /^(?:w:t|a:t|text:p|text:h|t|v)$/
    parser.on("opentag", (tag) => {
      if (++depth > 128) throw new Error("Document markup is too deeply nested.")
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
      )
        add("\n")
      if (tag.name === "c") {
        ref = false
        add("\t")
      }
    })
    parser.write(xml).close()
    return pieces.join("").trim()
  }
  if (ext === ".xlsx" && zip.file("xl/sharedStrings.xml")) extract(await part("xl/sharedStrings.xml"), true)
  const pattern =
    ext === ".docx"
      ? /^word\/document\.xml$/
      : ext === ".xlsx"
        ? /^xl\/worksheets\/sheet\d+\.xml$/
        : ext === ".pptx"
          ? /^ppt\/slides\/slide\d+\.xml$/
          : /^content\.xml$/
  const parts = paths
    .filter((entryPath) => pattern.test(entryPath))
    .sort((a, b) => a.localeCompare(b, "en", { numeric: true }))
  const result = []
  for (const [i, entryPath] of parts.entries()) {
    const text = extract(await part(entryPath))
    if (text) result.push({ page: i + 1, text })
  }
  return result
}

export async function extractDocumentPages(
  filename: string,
  buffer: Buffer
): Promise<Array<{ page: number; text: string }>> {
  const ext = path.extname(filename).toLowerCase()
  if (DOCUMENT_PACKAGES.has(ext)) return packagePages(ext, buffer)
  if (ext === ".ipynb") {
    const notebook = JSON.parse(buffer.toString("utf8").replace(/^\uFEFF/, ""))
    if (!Array.isArray(notebook.cells)) throw new Error("Invalid notebook.")
    return notebook.cells
      .map((cell: { source?: unknown }, index: number) => ({
        page: index + 1,
        text: Array.isArray(cell?.source)
          ? cell.source.filter((value) => typeof value === "string").join("")
          : typeof cell?.source === "string"
            ? cell.source
            : "",
      }))
      .filter((page: { text: string }) => page.text.trim())
  }
  if (ext === ".pdf") {
    const { getDocumentProxy } = await import("unpdf")
    const pdf = await getDocumentProxy(new Uint8Array(buffer))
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
    return cleanPdfPages(pages)
  }

  const decoded = buffer.toString("utf-8").trim()
  return decoded ? [{ page: 1, text: decoded }] : []
}
