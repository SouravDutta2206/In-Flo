"use client"

import { memo, useDeferredValue, useMemo, useState } from "react"
import { ArrowDown, ArrowUp, Search, X } from "lucide-react"
import { cn } from "@/lib/utils"

const INITIAL_ROW_CAP = 300
const LOAD_MORE_STEP = 500
const TABLE_COLLATOR = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" })

function parseDelimited(text: string, delimiter: string): string[][] {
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
      row.push(cell)
      cell = ""
    } else if (ch === "\r" || ch === "\n") {
      if (ch === "\r" && text[i + 1] === "\n") i++
      row.push(cell)
      if (row.some((c) => c.length > 0)) rows.push(row)
      row = []
      cell = ""
      if (rows.length >= 10_000) break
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

interface TableFileViewerProps {
  name: string
  content: string
  delimiter: "," | "\t"
  truncated?: boolean
}

export const TableFileViewer = memo(function TableFileViewer({
  name,
  content,
  delimiter,
  truncated = false,
}: TableFileViewerProps) {
  const [filter, setFilter] = useState("")
  const deferredFilter = useDeferredValue(filter)
  const [sort, setSort] = useState<{ col: number; dir: "asc" | "desc" } | null>(null)
  const [rowCap, setRowCap] = useState(INITIAL_ROW_CAP)

  const parsed = useMemo(() => parseDelimited(content, delimiter), [content, delimiter])
  const header = useMemo(() => parsed[0] ?? [], [parsed])
  const dataRows = useMemo(() => parsed.slice(1), [parsed])
  const colCount = useMemo(
    () => Math.max(header.length, ...dataRows.slice(0, 50).map((r) => r.length), 0),
    [header, dataRows]
  )
  const colIndices = useMemo(() => Array.from({ length: colCount }, (_, i) => i), [colCount])

  const filteredRows = useMemo(() => {
    const q = deferredFilter.trim().toLowerCase()
    const base = dataRows.map((cells, i) => ({ rowNum: i + 1, cells }))
    const matching = q ? base.filter((r) => r.cells.some((c) => c.toLowerCase().includes(q))) : base

    if (!sort) return matching
    const { col, dir } = sort
    const mult = dir === "asc" ? 1 : -1
    return [...matching].sort((a, b) => {
      const av = a.cells[col] ?? ""
      const bv = b.cells[col] ?? ""
      const an = Number(av)
      const bn = Number(bv)
      if (av !== "" && bv !== "" && Number.isFinite(an) && Number.isFinite(bn)) {
        return (an - bn) * mult
      }
      return TABLE_COLLATOR.compare(av, bv) * mult
    })
  }, [dataRows, deferredFilter, sort])

  const toggleSort = (colIdx: number) => {
    setSort((prev) => {
      if (!prev || prev.col !== colIdx) return { col: colIdx, dir: "asc" }
      if (prev.dir === "asc") return { col: colIdx, dir: "desc" }
      return null
    })
  }

  const visibleRows = filteredRows.slice(0, rowCap)
  const hasMore = filteredRows.length > rowCap

  if (parsed.length === 0) {
    return (
      <div className="flex min-h-0 flex-1 items-center justify-center p-6 text-xs text-muted-foreground">
        Empty table file.
      </div>
    )
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden bg-background">
      {/* Compact filter & count bar */}
      <div className="flex h-9 shrink-0 items-center justify-between gap-2 border-b border-border/60 bg-background px-3 text-2xs">
        <div className="relative flex-1 max-w-xs">
          <Search className="h-3 w-3 text-muted-foreground/70 absolute left-2 top-1/2 -translate-y-1/2 pointer-events-none" />
          <input
            type="text"
            value={filter}
            onChange={(e) => {
              setFilter(e.target.value)
              setRowCap(INITIAL_ROW_CAP)
            }}
            placeholder="Filter rows…"
            className="w-full h-6 pl-6 pr-6 rounded bg-muted/40 border border-border/60 text-xs text-foreground placeholder:text-muted-foreground/70 outline-none focus:ring-1 focus:ring-ring"
          />
          {filter && (
            <button
              type="button"
              onClick={() => setFilter("")}
              className="absolute right-1.5 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
            >
              <X className="h-3 w-3" />
            </button>
          )}
        </div>

        <div className="flex items-center gap-2 text-muted-foreground font-mono tabular-nums shrink-0">
          <span>
            {filteredRows.length.toLocaleString()}
            {filter ? ` / ${dataRows.length.toLocaleString()}` : ""} rows
          </span>
          <span>·</span>
          <span>{colCount} cols</span>
          {truncated && <span className="text-warning">(preview)</span>}
        </div>
      </div>

      {/* Scrollable table */}
      <div className="min-h-0 flex-1 overflow-auto">
        <table aria-label={name} className="w-full border-separate border-spacing-0 text-xs">
          <thead className="sticky top-0 z-10 bg-muted/90 backdrop-blur-xs">
            <tr>
              <th className="sticky left-0 z-20 w-12 border-b border-r border-border bg-muted/95 px-2 py-1.5 text-right font-mono font-normal text-muted-foreground select-none">
                #
              </th>
              {Array.from({ length: colCount }, (_, colIdx) => {
                const label = header[colIdx] || `Col ${colIdx + 1}`
                const isSorted = sort?.col === colIdx
                return (
                  <th
                    key={colIdx}
                    className="border-b border-r border-border/70 px-3 py-1.5 text-left font-medium text-foreground whitespace-nowrap max-w-80"
                  >
                    <button
                      type="button"
                      onClick={() => toggleSort(colIdx)}
                      title={`Sort by ${label}`}
                      className="inline-flex items-center gap-1 hover:text-primary transition-colors max-w-full"
                    >
                      <span className="truncate">{label}</span>
                      {isSorted &&
                        (sort.dir === "asc" ? (
                          <ArrowUp className="h-3 w-3 shrink-0 text-primary" />
                        ) : (
                          <ArrowDown className="h-3 w-3 shrink-0 text-primary" />
                        ))}
                    </button>
                  </th>
                )
              })}
            </tr>
          </thead>
          <tbody>
            {visibleRows.map((item, rIdx) => (
              <tr
                key={item.rowNum}
                className={cn("hover:bg-accent/40 transition-colors", rIdx % 2 === 1 && "bg-muted/25")}
              >
                <td className="sticky left-0 z-1 border-b border-r border-border/60 bg-background px-2 py-1.5 text-right font-mono text-2xs text-muted-foreground/70 tabular-nums select-none">
                  {item.rowNum}
                </td>
                {colIndices.map((colIdx) => {
                  const val = item.cells[colIdx] ?? ""
                  return (
                    <td
                      key={colIdx}
                      title={val.length > 48 ? val : undefined}
                      className="border-b border-r border-border/40 px-3 py-1.5 text-foreground/90 max-w-80 truncate tabular-nums"
                    >
                      {val}
                    </td>
                  )
                })}
              </tr>
            ))}
          </tbody>
        </table>

        {hasMore && (
          <div className="sticky left-0 flex items-center justify-between gap-2 px-3 py-2 border-t border-border/60 bg-background text-2xs">
            <span className="text-muted-foreground tabular-nums">
              Showing {visibleRows.length.toLocaleString()} of {filteredRows.length.toLocaleString()} rows
            </span>
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={() => setRowCap((c) => c + LOAD_MORE_STEP)}
                className="px-2 py-0.5 rounded border border-border bg-background hover:bg-accent text-foreground transition-colors"
              >
                +{Math.min(LOAD_MORE_STEP, filteredRows.length - rowCap).toLocaleString()} rows
              </button>
              <button
                type="button"
                onClick={() => setRowCap(filteredRows.length)}
                className="px-2 py-0.5 rounded text-muted-foreground hover:text-foreground hover:bg-accent transition-colors"
              >
                Show all
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  )
})
