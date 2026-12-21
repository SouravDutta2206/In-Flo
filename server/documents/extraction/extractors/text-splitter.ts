import { getDocumentExtension } from "@/shared/documents/supported-formats"
import type { ExtractedPage } from "@/server/documents/extraction/types"

const TARGET_SECTION_CHARS = 4_000
const MIN_HEADING_SECTION_CHARS = 600

function splitLinesByCharCap(text: string, maxChars = TARGET_SECTION_CHARS): string[] {
  const normalized = text.replace(/\r\n/g, "\n").trim()
  if (!normalized) return []
  if (normalized.length <= maxChars) return [normalized]

  const lines = normalized.split("\n")
  const chunks: string[] = []
  let current: string[] = []
  let currentLen = 0

  for (const line of lines) {
    const addLen = line.length + (current.length > 0 ? 1 : 0)
    if (current.length > 0 && currentLen + addLen > maxChars) {
      const joined = current.join("\n").trim()
      if (joined) chunks.push(joined)
      current = []
      currentLen = 0
    }
    if (line.length > maxChars) {
      if (current.length > 0) {
        const joined = current.join("\n").trim()
        if (joined) chunks.push(joined)
        current = []
        currentLen = 0
      }
      for (let i = 0; i < line.length; i += maxChars) {
        const slice = line.slice(i, i + maxChars).trim()
        if (slice) chunks.push(slice)
      }
      continue
    }
    current.push(line)
    currentLen += addLen
  }

  if (current.length > 0) {
    const joined = current.join("\n").trim()
    if (joined) chunks.push(joined)
  }
  return chunks
}

function splitMarkdownByHeadings(text: string): string[] {
  const normalized = text.replace(/\r\n/g, "\n").trim()
  if (!normalized) return []

  const lines = normalized.split("\n")
  const rawSections: string[] = []
  let current: string[] = []
  let inFence = false
  let fenceChar = ""

  for (const line of lines) {
    const fenceMatch = line.match(/^\s*(`{3,}|~{3,})/)
    if (fenceMatch) {
      const marker = fenceMatch[1]![0]!
      if (!inFence) {
        inFence = true
        fenceChar = marker
      } else if (marker === fenceChar) {
        inFence = false
        fenceChar = ""
      }
    }

    if (!inFence && /^#{1,2}\s+\S/.test(line) && current.some((l) => l.trim().length > 0)) {
      rawSections.push(current.join("\n").trim())
      current = [line]
    } else {
      current.push(line)
    }
  }

  if (current.some((l) => l.trim().length > 0)) {
    rawSections.push(current.join("\n").trim())
  }

  // Merge tiny heading sections into the next/previous section unless combining exceeds cap.
  const merged: string[] = []
  for (const section of rawSections) {
    if (
      merged.length > 0 &&
      merged[merged.length - 1]!.length < MIN_HEADING_SECTION_CHARS &&
      merged[merged.length - 1]!.length + section.length + 2 <= TARGET_SECTION_CHARS
    ) {
      merged[merged.length - 1] = `${merged[merged.length - 1]}\n\n${section}`
    } else {
      merged.push(section)
    }
  }

  const finalChunks: string[] = []
  for (const section of merged) {
    finalChunks.push(...splitLinesByCharCap(section, TARGET_SECTION_CHARS))
  }
  return finalChunks
}

export function splitPlainTextIntoSections(
  text: string,
  filename: string,
  kind: ExtractedPage["kind"] = "section"
): ExtractedPage[] {
  const ext = getDocumentExtension(filename)
  const isMarkdown = ext === ".md" || ext === ".markdown"
  const chunks = isMarkdown ? splitMarkdownByHeadings(text) : splitLinesByCharCap(text, TARGET_SECTION_CHARS)
  return chunks.map((markdown, idx) => ({
    page: idx + 1,
    kind,
    markdown,
  }))
}
