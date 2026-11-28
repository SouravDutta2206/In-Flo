"use client"

import { useEffect, useMemo, useRef, useState } from "react"
import { CornerDownLeft, Loader2, Search } from "lucide-react"
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog"
import { FileEntryIcon } from "@/components/right-panel/files/file-entry-icon"
import { computeFuzzyMatchIndices } from "@/components/right-panel/files/file-path"
import { cn } from "@/lib/utils"

interface PickerEntry {
  name: string
  relativePath: string
  type: "dir" | "file"
}

function HighlightedFuzzyText({
  value,
  query,
  mutedClass = "text-muted-foreground",
}: {
  value: string
  query: string
  mutedClass?: string
}) {
  const indices = useMemo(() => computeFuzzyMatchIndices(value, query), [value, query])
  if (!query.trim() || indices.length === 0) return <>{value}</>
  const hitSet = new Set(indices)
  return (
    <span className={mutedClass}>
      {Array.from(value).map((ch, i) =>
        hitSet.has(i) ? (
          <strong key={i} className="font-semibold text-foreground">
            {ch}
          </strong>
        ) : (
          <span key={i}>{ch}</span>
        )
      )}
    </span>
  )
}

interface ProjectFilePickerProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  workspaceRoot: string | null
  projectName: string
  onOpenFile: (relativePath: string) => void
}

export function ProjectFilePicker({
  open,
  onOpenChange,
  workspaceRoot,
  projectName,
  onOpenFile,
}: ProjectFilePickerProps) {
  const [query, setQuery] = useState("")
  const [entries, setEntries] = useState<PickerEntry[]>([])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [selectedIndex, setSelectedIndex] = useState(0)
  const inputRef = useRef<HTMLInputElement>(null)
  const listRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (open) {
      setQuery("")
      setSelectedIndex(0)
      requestAnimationFrame(() => inputRef.current?.focus())
    }
  }, [open])

  useEffect(() => {
    if (!open || !workspaceRoot) {
      setEntries([])
      setLoading(false)
      return
    }

    const controller = new AbortController()
    setLoading(true)
    setError(null)
    const delay = query.trim() ? 120 : 0

    const timer = setTimeout(async () => {
      try {
        const params = new URLSearchParams({
          root: workspaceRoot,
          mode: "index",
          limit: "120",
        })
        if (query.trim()) params.set("q", query.trim())

        const res = await fetch(`/api/workspace/tree?${params.toString()}`, {
          signal: controller.signal,
        })
        const data = await res.json()
        if (!res.ok) {
          setError(data.error || "Failed to search files")
          setEntries([])
        } else {
          setEntries((data.entries || []) as PickerEntry[])
        }
      } catch (err) {
        if ((err as Error).name !== "AbortError") {
          setError(err instanceof Error ? err.message : "Failed to search files")
        }
      } finally {
        if (!controller.signal.aborted) setLoading(false)
      }
    }, delay)

    return () => {
      clearTimeout(timer)
      controller.abort()
    }
  }, [open, workspaceRoot, query])

  useEffect(() => {
    setSelectedIndex(0)
  }, [entries.length, query])

  useEffect(() => {
    const row = listRef.current?.querySelector<HTMLElement>(`[data-picker-idx="${selectedIndex}"]`)
    row?.scrollIntoView({ block: "nearest" })
  }, [selectedIndex])

  const selectItem = (entry: PickerEntry) => {
    onOpenChange(false)
    onOpenFile(entry.relativePath)
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-lg p-0 gap-0 bg-popover border-border rounded-xl shadow-2xl overflow-hidden [&>button:last-of-type]:hidden">
        <DialogTitle className="sr-only">Quick Open File</DialogTitle>

        {/* Search input */}
        <div className="flex items-center gap-2 px-3.5 h-11 border-b border-border/80">
          {loading ? (
            <Loader2 className="h-4 w-4 animate-spin text-muted-foreground shrink-0" />
          ) : (
            <Search className="h-4 w-4 text-muted-foreground shrink-0" />
          )}
          <input
            ref={inputRef}
            value={query}
            disabled={!workspaceRoot}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "ArrowDown") {
                e.preventDefault()
                setSelectedIndex((i) => (entries.length ? (i + 1) % entries.length : 0))
              } else if (e.key === "ArrowUp") {
                e.preventDefault()
                setSelectedIndex((i) =>
                  entries.length ? (i - 1 + entries.length) % entries.length : 0
                )
              } else if (e.key === "Enter" && entries[selectedIndex]) {
                e.preventDefault()
                selectItem(entries[selectedIndex])
              }
            }}
            placeholder={workspaceRoot ? `Search files in ${projectName}…` : "Open a project to search files"}
            className="flex-1 bg-transparent text-sm text-foreground placeholder:text-muted-foreground outline-none disabled:opacity-50"
          />
          <kbd className="px-1.5 py-0.5 rounded bg-muted text-3xs font-mono text-muted-foreground border border-border/60">
            ESC
          </kbd>
        </div>

        {/* File list */}
        <div ref={listRef} className="max-h-[60vh] overflow-y-auto p-1.5">
          {!workspaceRoot ? (
            <div className="py-10 text-center text-xs text-muted-foreground">
              Open a project in Code space to search its files.
            </div>
          ) : error ? (
            <div className="py-10 text-center text-xs text-destructive">{error}</div>
          ) : entries.length === 0 ? (
            <div className="py-10 text-center text-xs text-muted-foreground">
              {loading
                ? query.trim()
                  ? "Searching workspace files…"
                  : "Indexing workspace files…"
                : query.trim()
                  ? "No matching files."
                  : "No files found."}
            </div>
          ) : (
            <>
              <div className="px-2.5 pt-1.5 pb-1 text-3xs font-medium uppercase tracking-wider text-muted-foreground">
                {projectName}
              </div>
              {entries.map((entry, idx) => {
                const selected = idx === selectedIndex
                return (
                  <button
                    key={entry.relativePath}
                    data-picker-idx={idx}
                    type="button"
                    onMouseEnter={() => setSelectedIndex(idx)}
                    onClick={() => selectItem(entry)}
                    className={cn(
                      "w-full flex items-center justify-between gap-2.5 px-2.5 py-1.5 rounded-lg text-left transition-colors",
                      selected
                        ? "bg-accent text-foreground"
                        : "text-foreground/85 hover:bg-accent/50"
                    )}
                  >
                    <div className="flex items-center gap-2.5 min-w-0 flex-1">
                      <FileEntryIcon pathValue={entry.relativePath} kind="file" />
                      <div className="min-w-0 flex-1">
                        <div className="text-xs font-medium truncate">
                          <HighlightedFuzzyText
                            value={entry.name}
                            query={query}
                            mutedClass="text-foreground/80"
                          />
                        </div>
                        <div className="text-2xs text-muted-foreground truncate">
                          <HighlightedFuzzyText
                            value={entry.relativePath}
                            query={query}
                            mutedClass="text-muted-foreground/75"
                          />
                        </div>
                      </div>
                    </div>

                    {selected && (
                      <CornerDownLeft className="h-3 w-3 text-muted-foreground shrink-0" />
                    )}
                  </button>
                )
              })}
            </>
          )}
        </div>

        {/* Footer hint matching T3 Code */}
        <div className="flex items-center justify-between px-3.5 py-2 border-t border-border/60 bg-muted/20 text-3xs text-muted-foreground">
          <span>↑↓ Navigate · ↵ Open file</span>
          <span className="font-mono">Ctrl+P</span>
        </div>
      </DialogContent>
    </Dialog>
  )
}
