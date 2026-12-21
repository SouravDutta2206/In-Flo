import type {
  PptxExportParagraph,
  PptxExportRun,
  PptxExportShape,
  PptxExportSlide,
  PptxExportStory,
  PptxExportTable,
} from "@betteroffice/pptx"
import { checkZipArchiveLimits, DocumentExtractionError } from "@/server/documents/extraction/limits"
import type { ExtractedPage } from "@/server/documents/extraction/types"
import { packagePages } from "@/server/documents/extraction/extractors/package-extractor"

function renderRuns(runs: PptxExportRun[]): string {
  const parts: string[] = []
  for (const run of runs) {
    if (run.kind === "lineBreak") {
      parts.push("\n")
      continue
    }
    if (run.kind !== "text" && run.kind !== "field") continue
    let text = run.text
    if (!text) continue
    if (run.marks && text.trim()) {
      const hasBold = run.marks.some((m) => m.kind === "bold")
      const hasItalic = run.marks.some((m) => m.kind === "italic")
      if (hasBold && hasItalic) text = `***${text}***`
      else if (hasBold) text = `**${text}**`
      else if (hasItalic) text = `*${text}*`
    }
    if (run.link?.href && text.trim()) {
      text = `[${text}](${run.link.href})`
    }
    parts.push(text)
  }
  return parts.join("").trim()
}

function renderParagraph(para: PptxExportParagraph, isTitle: boolean): string {
  const text = renderRuns(para.runs)
  if (!text) return ""
  if (isTitle) return `# ${text.replace(/\n+/g, " ")}`
  const indent = "  ".repeat(Math.max(0, Math.min(para.level, 4)))
  if (para.list?.kind === "bullet") {
    return `${indent}- ${text}`
  }
  if (para.list?.kind === "number") {
    const num = para.list.marker ?? `${para.list.value}.`
    return `${indent}${num} ${text}`
  }
  return `${indent}${text}`
}

function renderStory(story: PptxExportStory, isTitle: boolean): string {
  const lines = story.paragraphs.map((p) => renderParagraph(p, isTitle)).filter(Boolean)
  return lines.join("\n")
}

function escapeTableCell(value: string): string {
  return value.replace(/\|/g, "\\|").replace(/\n+/g, " ").trim()
}

function renderTable(table: PptxExportTable): string {
  if (!table.rows.length || table.columns <= 0) return ""
  const rows: string[][] = []
  for (const row of table.rows) {
    const cells = new Array<string>(table.columns).fill("")
    for (const cell of row.cells) {
      if (cell.merged || cell.column < 0 || cell.column >= table.columns) continue
      const text = cell.story ? renderStory(cell.story, false) : ""
      cells[cell.column] = escapeTableCell(text)
    }
    rows.push(cells)
  }
  if (rows.length === 0) return ""
  const header = `| ${rows[0]!.join(" | ")} |`
  const divider = `| ${rows[0]!.map(() => "---").join(" | ")} |`
  const body = rows.slice(1).map((r) => `| ${r.join(" | ")} |`)
  return [header, divider, ...body].join("\n")
}

function renderShape(shape: PptxExportShape, out: string[]): void {
  if (shape.hidden) return
  const placeholderType = shape.placeholder?.type?.toLowerCase() ?? ""
  const isTitle = placeholderType === "title" || placeholderType === "ctrtitle"

  for (const story of shape.stories) {
    const rendered = renderStory(story, isTitle)
    if (rendered) out.push(rendered)
  }
  if (shape.table) {
    const rendered = renderTable(shape.table)
    if (rendered) out.push(rendered)
  }
  for (const child of shape.children) {
    renderShape(child, out)
  }
}

function renderSlide(slide: PptxExportSlide): string {
  const blocks: string[] = []
  for (const shape of slide.shapes) {
    renderShape(shape, blocks)
  }
  if (blocks.length === 0 && slide.name) {
    blocks.push(`# ${slide.name}`)
  }
  const notesText = slide.notes?.text?.replace(/\r\n/g, "\n").trim()
  if (notesText) {
    blocks.push(`### Speaker Notes\n\n${notesText}`)
  }
  return blocks.join("\n\n").trim()
}

export async function extractPptxDocument(buffer: Buffer): Promise<{
  pages: ExtractedPage[]
  extractor: string
  warnings: string[]
}> {
  await checkZipArchiveLimits(buffer)
  const warnings: string[] = []

  try {
    const { exportPptxStructured, initWasm } = await import("@betteroffice/pptx")
    await initWasm()
    const structured = await exportPptxStructured(new Uint8Array(buffer), {
      includeNotes: true,
      maxBytes: 8 * 1024 * 1024,
    })

    const pages: ExtractedPage[] = []
    for (let idx = 0; idx < structured.slides.length; idx++) {
      const slide = structured.slides[idx]!
      const markdown = renderSlide(slide)
      if (markdown) {
        pages.push({
          page: idx + 1,
          kind: "slide",
          markdown,
        })
      }
    }

    return {
      pages,
      extractor: "betteroffice-pptx",
      warnings,
    }
  } catch (err) {
    if (err instanceof DocumentExtractionError) throw err
    warnings.push("Fell back to XML package extraction for PPTX presentation.")
    const fallback = await packagePages(".pptx", buffer)
    return {
      pages: fallback.map((p) => ({
        page: p.page,
        kind: "slide" as const,
        markdown: p.text,
      })),
      extractor: "package-xml",
      warnings,
    }
  }
}
