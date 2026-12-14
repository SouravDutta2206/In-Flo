// ---------------------------------------------------------------------------
// Delimited tables (CSV / TSV)
// ---------------------------------------------------------------------------

export function serializeDelimited(
  rows: readonly (readonly string[])[],
  delimiter: string,
  originalContent = ""
): string {
  const eol = originalContent.includes("\r\n") ? "\r\n" : "\n"
  const trailing = originalContent.endsWith("\n") || originalContent.endsWith("\r")
  const escapeCell = (cell: string) =>
    cell.includes(delimiter) || cell.includes('"') || cell.includes("\n") || cell.includes("\r")
      ? `"${cell.replaceAll('"', '""')}"`
      : cell
  const body = rows.map((row) => row.map(escapeCell).join(delimiter)).join(eol)
  return trailing ? body + eol : body
}

export function parseDelimited(text: string, delimiter: string): string[][] {
  const rows: string[][] = []
  let row: string[] = []
  let cell = ""
  let inQuotes = false

  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          cell += '"'
          i++
        } else {
          inQuotes = false
        }
      } else {
        cell += ch
      }
    } else if (ch === '"') {
      inQuotes = true
    } else if (ch === delimiter) {
      if (row.length >= 1024) throw new Error("Table exceeds 1,024 columns.")
      row.push(cell)
      cell = ""
    } else if (ch === "\r" || ch === "\n") {
      if (ch === "\r" && text[i + 1] === "\n") i++
      row.push(cell)
      if (row.some((c) => c.length > 0)) rows.push(row)
      row = []
      cell = ""
      if (rows.length > 250_001)
        throw new Error("Table exceeds 250,000 rows. Open the original file to see all rows.")
    } else {
      cell += ch
    }
  }

  if (cell.length > 0 || row.length > 0) {
    row.push(cell)
    if (row.some((c) => c.length > 0)) rows.push(row)
  }
  return rows
}

// ---------------------------------------------------------------------------
// Jupyter Notebooks (.ipynb)
// ---------------------------------------------------------------------------

export type Data = Record<string, unknown>
type CellType = "code" | "markdown" | "raw"

export interface NotebookCell {
  type: CellType
  source: string
  executionCount: number | null
  outputs: Data[]
}

export function object(value: unknown): Data {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Data) : {}
}

export function text(value: unknown): string {
  if (typeof value === "string") return value
  return Array.isArray(value) ? value.filter((entry) => typeof entry === "string").join("") : ""
}

export function parseNotebookJson(content: string) {
  let notebook: Data
  try {
    notebook = object(JSON.parse(content.replace(/^\uFEFF/, "")))
  } catch {
    throw new Error("The file does not contain valid notebook JSON.")
  }
  if (!Array.isArray(notebook.cells)) throw new Error("The notebook has no cells array.")

  const metadata = object(notebook.metadata)
  const kernel = object(metadata.kernelspec)
  const language = text(object(metadata.language_info).name) || text(kernel.language)
  const cells = notebook.cells.map((value): NotebookCell => {
    const cell = object(value)
    return {
      type: cell.cell_type === "markdown" || cell.cell_type === "code" ? cell.cell_type : "raw",
      source: text(cell.source),
      executionCount: typeof cell.execution_count === "number" ? cell.execution_count : null,
      outputs: Array.isArray(cell.outputs) ? cell.outputs.map(object) : [],
    }
  })
  return { cells, kernel: text(kernel.display_name) || text(kernel.name), language }
}

// ---------------------------------------------------------------------------
// Logs
// ---------------------------------------------------------------------------

export type LogSeverity = "error" | "warn" | "info" | "debug" | "other"

export type LogEntry = {
  line: number
  text: string
  severity: LogSeverity
  timestamp?: string
}

const LINE_BREAK = /\r\n|\n|\r/
const LOG_TIMESTAMP =
  /^\[?((?:\d{4}-\d{2}-\d{2}[T ])?\d{2}:\d{2}:\d{2}(?:[.,]\d+)?(?:Z|[+-]\d{2}:?\d{2})?)\]?/i
const LOG_LEVEL = /^(?:\[[^\]]+\]\s*)*?\[?(FATAL|ERROR|ERR|WARNING|WARN|INFO|DEBUG|TRACE)\b/i
const LOG_SEVERITIES: Record<string, LogSeverity> = {
  FATAL: "error",
  ERROR: "error",
  ERR: "error",
  WARNING: "warn",
  WARN: "warn",
  INFO: "info",
  DEBUG: "debug",
  TRACE: "debug",
}

export function parseLogLines(content: string): { lines: LogEntry[]; counts: Record<LogSeverity, number> } {
  const counts = { error: 0, warn: 0, info: 0, debug: 0, other: 0 }
  const rawLines = content.split(LINE_BREAK)
  if (rawLines.at(-1) === "") rawLines.pop()

  const lines = rawLines.map((lineText, index): LogEntry => {
    const prefix = lineText.trimStart()
    const timestamp = LOG_TIMESTAMP.exec(prefix)
    const levelText = timestamp ? prefix.slice(timestamp[0].length).replace(/^[\s|\-]+/, "") : prefix
    const level = LOG_LEVEL.exec(levelText)?.[1].toUpperCase()
    const severity = level ? (LOG_SEVERITIES[level] ?? "other") : "other"
    counts[severity]++
    return { line: index + 1, text: lineText, severity, ...(timestamp && { timestamp: timestamp[1] }) }
  })

  return { lines, counts }
}
