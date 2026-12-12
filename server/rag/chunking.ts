import path from "node:path"

export const CHUNK_SIZE = 800
export const CHUNK_OVERLAP = 80

export interface BuiltChunk {
  page: number
  chunkIndex: number
  content: string
  embedText: string
}

const CODE_EXTENSIONS = new Set([
  ".ts", ".tsx", ".js", ".jsx", ".py", ".go", ".rs", ".java",
  ".c", ".cpp", ".h", ".css", ".html", ".xml", ".sql", ".sh", ".ps1",
])
const TEXT_EXTENSIONS = new Set([
  ...CODE_EXTENSIONS, ".txt", ".md", ".markdown", ".json", ".csv", ".yaml", ".yml", ".toml",
])
const MARKDOWN_EXTENSIONS = new Set([".md", ".markdown"])

const SPLIT_SEPARATORS = ["\n\n", "\n", ". ", " "] as const
const MD_HEADING_RE = /^(#{1,6})\s+(.+?)\s*#*$/
const CODE_SPLIT_RE =
  /\n(?=(?:export\s+)?(?:default\s+)?(?:async\s+)?(?:function|class|interface|type|enum|def|fn|struct|impl|func|public|private|protected)\b)/

export function isSupportedDocumentFilename(filename: string): boolean {
  const ext = path.extname(filename).toLowerCase()
  return ext === ".pdf" || TEXT_EXTENSIONS.has(ext)
}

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

export function splitText(text: string, chunkSize = CHUNK_SIZE, chunkOverlap = CHUNK_OVERLAP): string[] {
  const cleaned = text.trim()
  if (!cleaned) return []
  if (cleaned.length <= chunkSize) return [cleaned]

  const minBreak = chunkSize * 0.4
  const chunks: string[] = []
  let start = 0
  while (start < cleaned.length) {
    let end = Math.min(start + chunkSize, cleaned.length)
    if (end < cleaned.length) {
      const slice = cleaned.slice(start, end)
      for (const sep of SPLIT_SEPARATORS) {
        const idx = slice.lastIndexOf(sep)
        if (idx > minBreak) {
          end = start + idx + (sep === ". " ? 1 : sep.length)
          break
        }
      }
    }
    const piece = cleaned.slice(start, end).trim()
    if (piece) chunks.push(piece)
    if (end >= cleaned.length) break
    start = Math.max(end - chunkOverlap, start + 1)
  }
  return chunks
}

// When a section overflows, keep compact fences and tables intact. Repeat
// the header for a table spanning several chunks, without cutting through rows.
function splitMarkdown(body: string, size: number) {
  if (body.length <= size) return [body]
  const blocks = body.split(/(^```[^\n]*\n[\s\S]*?^```[ \t]*$|^~~~[^\n]*\n[\s\S]*?^~~~[ \t]*$|(?:^\|.*\|[ \t]*(?:\n|$)){2,})/gm)
  return blocks.flatMap(block => {
    if (!block.startsWith("|") || block.length <= size) return splitText(block, size)
    const [title, rule, ...rows] = block.trim().split("\n")
    const header = title + "\n" + rule
    if (header.length > size / 2 || !rows.length) return splitText(block, size)
    const parts = []
    let current = header
    for (const row of rows) {
      if (current !== header && current.length + row.length + 1 > size) {
        parts.push(current)
        current = header
      }
      current += "\n" + row
    }
    return [...parts, current].flatMap(part => splitText(part, size))
  })
}

function chunkMarkdownText(filename: string, text: string, page: number, startIndex: number): BuiltChunk[] {
  const headingStack: Array<{ level: number; text: string }> = []
  const sections: Array<{ breadcrumb: string; body: string }> = []
  let currentLines: string[] = []
  let inFence = false

  const flush = () => {
    const body = currentLines.join("\n").trim()
    currentLines = []
    if (body) sections.push({ breadcrumb: headingStack.map((h) => h.text).join(" > "), body })
  }

  for (const line of text.replace(/\r\n/g, "\n").split("\n")) {
    const trimmed = line.trim()
    if (trimmed.startsWith("```") || trimmed.startsWith("~~~")) {
      inFence = !inFence
      currentLines.push(line)
      continue
    }
    if (!inFence) {
      const m = trimmed.match(MD_HEADING_RE)
      if (m) {
        flush()
        const level = m[1].length
        while (headingStack.length > 0 && headingStack[headingStack.length - 1].level >= level) {
          headingStack.pop()
        }
        headingStack.push({ level, text: m[2].trim() })
        continue
      }
    }
    currentLines.push(line)
  }
  flush()

  const chunks: BuiltChunk[] = []
  let idx = startIndex
  for (const { breadcrumb, body } of sections) {
    const prefix = breadcrumb ? `Section: ${breadcrumb.slice(-320)}\n` : ""
    for (const piece of splitMarkdown(body, CHUNK_SIZE - prefix.length)) {
      chunks.push({
        page,
        chunkIndex: idx++,
        content: prefix ? `${prefix}${piece}` : piece,
        embedText: `${filename}${breadcrumb ? ` > ${breadcrumb}` : ""}\n${piece}`,
      })
    }
  }
  return chunks
}

function chunkCodeText(filename: string, text: string, page: number, startIndex: number): BuiltChunk[] {
  const normalized = text.replace(/\r\n/g, "\n").trim()
  if (!normalized) return []
  const packed: string[] = []
  let current = ""

  for (const block of normalized.split(CODE_SPLIT_RE).map((b) => b.trim()).filter(Boolean)) {
    if (block.length > CHUNK_SIZE) {
      if (current) { packed.push(current); current = "" }
      const signature = block.split("\n", 1)[0].slice(0, 120)
      const parts = splitText(block, CHUNK_SIZE - signature.length, CHUNK_OVERLAP)
      packed.push(...parts.map((piece, i) => i ? signature + "\n" + piece : piece))
    } else if (!current) {
      current = block
    } else if (current.length + 2 + block.length <= CHUNK_SIZE) {
      current = `${current}\n\n${block}`
    } else {
      packed.push(current)
      current = block
    }
  }
  if (current) packed.push(current)

  return packed.map((content, offset) => ({
    page,
    chunkIndex: startIndex + offset,
    content,
    embedText: `File: ${filename}\n${content}`,
  }))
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
  return pages.map((lines, i) => ({ page: i + 1, text: cleanExtractedText(lines.join("\n")) }))
    .filter(page => page.text)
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
        pages.push(text.trim().split("\n").map(line => line.trim()))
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

export function buildChunksFromPages(
  filename: string,
  pages: Array<{ page: number; text: string }>
): { chunks: BuiltChunk[]; tokens: number } {
  const ext = path.extname(filename).toLowerCase()
  const isMd = MARKDOWN_EXTENSIONS.has(ext)
  const isCode = CODE_EXTENSIONS.has(ext)
  const chunks: BuiltChunk[] = []
  let totalChars = 0
  let globalIdx = 0

  for (const p of pages) {
    totalChars += p.text.length
    if (isMd || isCode) {
      const built = isMd
        ? chunkMarkdownText(filename, p.text, p.page, globalIdx)
        : chunkCodeText(filename, p.text, p.page, globalIdx)
      chunks.push(...built)
      globalIdx += built.length
    } else {
      for (const content of splitText(p.text, CHUNK_SIZE, CHUNK_OVERLAP)) {
        chunks.push({ page: p.page, chunkIndex: globalIdx++, content, embedText: `${filename} (Page ${p.page})\n${content}` })
      }
    }
  }
  return { chunks, tokens: Math.max(1, Math.ceil(totalChars / 4)) }
}
