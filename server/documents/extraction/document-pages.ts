import path from "node:path"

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

export async function extractDocumentPages(
  filename: string,
  buffer: Buffer
): Promise<Array<{ page: number; text: string }>> {
  if (path.extname(filename).toLowerCase() === ".pdf") {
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
