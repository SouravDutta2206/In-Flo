"use client"

import { memo, useDeferredValue, useMemo, useState } from "react"
import { ArrowDown, ArrowUp, Search, X } from "lucide-react"
import { cn } from "@/lib/utils"

import { useRef } from "react"
import { useVirtualizer } from "@tanstack/react-virtual"
import { serializeDelimited } from "../runtime/text-parsers"
import { useParsedFile, ViewerError, ViewerLoading } from "../viewer-chrome"
const TABLE_COLLATOR = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" })

interface TableFileViewerProps {
  name: string
  content: string
  delimiter: "," | "\t"
  truncated?: boolean
  editable?: boolean
  onUpdateContent?: (nextContent: string) => void
}

export const TableFileViewer = memo(function TableFileViewer({
  name,
  content,
  delimiter,
  truncated = false,
  editable = false,
  onUpdateContent,
}: TableFileViewerProps) {
  const [filter, setFilter] = useState("")
  const deferredFilter = useDeferredValue(filter)
  const [sort, setSort] = useState<{ col: number; dir: "asc" | "desc" } | null>(null)
  const [editing, setEditing] = useState<{ row: number; col: number; value: string } | null>(null)
  const scroll = useRef<HTMLDivElement>(null)

  const { value, error } = useParsedFile(delimiter === "," ? "csv" : "tsv", content)
  const parsed = useMemo(() => value ?? [], [value])
  const header = useMemo(() => parsed[0] ?? [], [parsed])
  const dataRows = useMemo(() => parsed.slice(1), [parsed])
  const colCount = useMemo(
    () => dataRows.reduce((count, row) => Math.max(count, row.length), header.length),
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

  const canEdit = Boolean(editable && onUpdateContent && !truncated)

  const commitCellEdit = (rowIndex: number, colIndex: number, nextValue: string) => {
    setEditing(null)
    if (!canEdit || !onUpdateContent) return
    const currentRow = parsed[rowIndex]
    if (!currentRow) return
    if ((currentRow[colIndex] ?? "") === nextValue) return
    const nextRows = parsed.map((row, idx) => {
      if (idx !== rowIndex) return row
      const copy = [...row]
      while (copy.length <= colIndex) copy.push("")
      copy[colIndex] = nextValue
      return copy
    })
    onUpdateContent(serializeDelimited(nextRows, delimiter, content))
  }

  const virtual = useVirtualizer({
    count: filteredRows.length,
    getScrollElement: () => scroll.current,
    estimateSize: () => 30,
    overscan: 6,
  })
  const visible = virtual.getVirtualItems()
  if (error) return <ViewerError message={error} />
  if (!value) return <ViewerLoading />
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
              scroll.current?.scrollTo(0, 0)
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
      <div ref={scroll} className="min-h-0 flex-1 overflow-auto">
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
            <tr aria-hidden="true">
              <td colSpan={colCount + 1} style={{ height: visible[0]?.start ?? 0 }} />
            </tr>
            {visible.map(({ index: rIdx }) => {
              const item = filteredRows[rIdx]
              return (
                <tr
                  key={item.rowNum}
                  data-index={rIdx}
                  ref={virtual.measureElement}
                  className={cn("hover:bg-accent/40 transition-colors", rIdx % 2 === 1 && "bg-muted/25")}
                >
                  <td className="sticky left-0 z-1 border-b border-r border-border/60 bg-background px-2 py-1.5 text-right font-mono text-2xs text-muted-foreground/70 tabular-nums select-none">
                    {item.rowNum}
                  </td>
                  {colIndices.map((colIdx) => {
                    const val = item.cells[colIdx] ?? ""
                    const isEditingCell = editing?.row === item.rowNum && editing.col === colIdx
                    return (
                      <td
                        key={colIdx}
                        title={
                          isEditingCell
                            ? undefined
                            : val.length > 48
                              ? val
                              : canEdit
                                ? "Double-click to edit"
                                : undefined
                        }
                        onDoubleClick={
                          canEdit
                            ? () => setEditing({ row: item.rowNum, col: colIdx, value: val })
                            : undefined
                        }
                        className={cn(
                          "border-b border-r border-border/40 px-3 py-1.5 text-foreground/90 max-w-80 truncate tabular-nums",
                          canEdit && "cursor-text",
                          isEditingCell && "p-0.5"
                        )}
                      >
                        {isEditingCell ? (
                          <input
                            autoFocus
                            type="text"
                            aria-label={`Edit row ${item.rowNum} column ${colIdx + 1}`}
                            value={editing.value}
                            onChange={(e) => setEditing({ ...editing, value: e.target.value })}
                            onBlur={() => commitCellEdit(item.rowNum, colIdx, editing.value)}
                            onKeyDown={(e) => {
                              if (e.key === "Enter") {
                                e.preventDefault()
                                commitCellEdit(item.rowNum, colIdx, editing.value)
                              } else if (e.key === "Escape") {
                                e.preventDefault()
                                setEditing(null)
                              }
                            }}
                            className="h-6 w-full min-w-20 rounded border border-primary bg-background px-2 text-xs text-foreground outline-none"
                          />
                        ) : (
                          val
                        )}
                      </td>
                    )
                  })}
                </tr>
              )
            })}
            <tr aria-hidden="true">
              <td
                colSpan={colCount + 1}
                style={{ height: virtual.getTotalSize() - (visible.at(-1)?.end ?? 0) }}
              />
            </tr>
          </tbody>
        </table>
      </div>
    </div>
  )
})
