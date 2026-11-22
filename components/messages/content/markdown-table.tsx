"use client"

import React, { useCallback, useEffect, useRef, useState } from "react"
import { Check, ChevronDown, Copy, FileCode2, FileSpreadsheet, FileText } from "lucide-react"
import { cn } from "@/lib/utils"

type TableCopyFormat = "markdown" | "csv" | "html"

function extractTableMatrix(table: HTMLTableElement): { headers: string[]; rows: string[][] } {
  const headers: string[] = []
  const rows: string[][] = []

  const headerRow = table.querySelector("thead tr")
  if (headerRow) {
    headerRow.querySelectorAll("th, td").forEach((cell) => {
      headers.push((cell.textContent ?? "").replace(/\s+/g, " ").trim())
    })
  }

  const bodyRows = table.querySelectorAll("tbody tr")
  bodyRows.forEach((tr) => {
    const row: string[] = []
    tr.querySelectorAll("th, td").forEach((cell) => {
      row.push((cell.textContent ?? "").replace(/\s+/g, " ").trim())
    })
    if (row.length > 0) rows.push(row)
  })

  if (headers.length === 0 && rows.length > 0) {
    const first = rows.shift()!
    headers.push(...first)
  }

  return { headers, rows }
}

function escapeMarkdownCell(cell: string): string {
  return cell.replace(/\|/g, "\\|").replace(/\r?\n/g, " ")
}

function serializeAsMarkdown(table: HTMLTableElement): string {
  const { headers, rows } = extractTableMatrix(table)
  const colCount = Math.max(headers.length, ...rows.map((r) => r.length), 0)
  if (colCount === 0) return ""

  const padRow = (cells: string[]) =>
    Array.from({ length: colCount }, (_, i) => escapeMarkdownCell(cells[i] ?? ""))

  const lines: string[] = []
  const head = padRow(headers)
  lines.push(`| ${head.join(" | ")} |`)
  lines.push(`| ${head.map(() => "---").join(" | ")} |`)
  for (const row of rows) {
    lines.push(`| ${padRow(row).join(" | ")} |`)
  }
  return lines.join("\n")
}

function escapeCsvCell(cell: string): string {
  if (/[",\r\n]/.test(cell)) {
    return `"${cell.replace(/"/g, '""')}"`
  }
  return cell
}

function serializeAsCsv(table: HTMLTableElement): string {
  const { headers, rows } = extractTableMatrix(table)
  const allRows = headers.length > 0 ? [headers, ...rows] : rows
  return allRows.map((row) => row.map(escapeCsvCell).join(",")).join("\n")
}

interface MarkdownTableProps extends React.TableHTMLAttributes<HTMLTableElement> {
  children?: React.ReactNode
}

export function MarkdownTable({ children, className, ...props }: MarkdownTableProps) {
  const tableRef = useRef<HTMLTableElement>(null)
  const menuRef = useRef<HTMLDivElement>(null)
  const [menuOpen, setMenuOpen] = useState(false)
  const [copiedFormat, setCopiedFormat] = useState<TableCopyFormat | null>(null)

  useEffect(() => {
    if (!menuOpen) return
    const handleOutside = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        setMenuOpen(false)
      }
    }
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setMenuOpen(false)
    }
    document.addEventListener("mousedown", handleOutside)
    document.addEventListener("keydown", handleKey)
    return () => {
      document.removeEventListener("mousedown", handleOutside)
      document.removeEventListener("keydown", handleKey)
    }
  }, [menuOpen])

  const handleCopy = useCallback(async (format: TableCopyFormat) => {
    const table = tableRef.current
    if (!table || typeof navigator === "undefined" || !navigator.clipboard) return
    let text = ""
    if (format === "markdown") {
      text = serializeAsMarkdown(table)
    } else if (format === "csv") {
      text = serializeAsCsv(table)
    } else {
      text = table.outerHTML
    }
    try {
      await navigator.clipboard.writeText(text)
      setCopiedFormat(format)
      setMenuOpen(false)
      setTimeout(() => setCopiedFormat(null), 1600)
    } catch {
      // Ignore clipboard write errors
    }
  }, [])

  return (
    <div className="chat-markdown-table-container group/table relative">
      {/* Floating top-right Copy Table menu matching T3 Code */}
      <div
        ref={menuRef}
        className={cn(
          "absolute right-0 top-0 z-10 flex items-center transition-opacity duration-150",
          menuOpen || copiedFormat
            ? "opacity-100"
            : "opacity-0 group-hover/table:opacity-100 focus-within:opacity-100"
        )}
      >
        <button
          type="button"
          onClick={() => setMenuOpen((v) => !v)}
          aria-haspopup="menu"
          aria-expanded={menuOpen}
          title="Copy table"
          className="inline-flex h-6 items-center gap-1 rounded-md border border-border/70 bg-popover/95 px-1.5 text-2xs font-medium text-muted-foreground shadow-xs backdrop-blur-sm transition-colors hover:bg-accent hover:text-foreground"
        >
          {copiedFormat ? (
            <Check className="h-3 w-3 text-primary" />
          ) : (
            <Copy className="h-3 w-3" />
          )}
          <ChevronDown className="h-2.5 w-2.5 opacity-70" />
        </button>

        {menuOpen && (
          <div
            role="menu"
            className="absolute right-0 top-7 z-20 min-w-[10.5rem] rounded-lg border border-border bg-popover p-1 text-popover-foreground shadow-md"
          >
            <button
              type="button"
              role="menuitem"
              onClick={() => void handleCopy("markdown")}
              className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs text-foreground hover:bg-accent transition-colors"
            >
              <FileText className="h-3.5 w-3.5 text-muted-foreground" />
              <span>Copy as Markdown</span>
            </button>
            <button
              type="button"
              role="menuitem"
              onClick={() => void handleCopy("csv")}
              className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs text-foreground hover:bg-accent transition-colors"
            >
              <FileSpreadsheet className="h-3.5 w-3.5 text-muted-foreground" />
              <span>Copy as CSV</span>
            </button>
            <button
              type="button"
              role="menuitem"
              onClick={() => void handleCopy("html")}
              className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs text-foreground hover:bg-accent transition-colors"
            >
              <FileCode2 className="h-3.5 w-3.5 text-muted-foreground" />
              <span>Copy as HTML</span>
            </button>
          </div>
        )}
      </div>

      <div className="w-full overflow-x-auto pb-1">
        <table ref={tableRef} className={cn("w-full", className)} {...props}>
          {children}
        </table>
      </div>
    </div>
  )
}
