"use client"

import { memo, useState, useEffect, useCallback, useMemo, useRef } from "react"
import {
  RefreshCw,
  ChevronDown,
  ChevronRight,
  Columns2,
  Rows3,
  ExternalLink,
  Loader2,
  FileDiff,
  ChevronsDownUp,
  ChevronsUpDown,
  WrapText,
  Pilcrow,
  FolderTree,
  Plus,
  Minus,
  ArrowRight,
} from "lucide-react"
import { useRightPanelStore } from "@/lib/right-panel-store"
import { useWorkspaceGitStore } from "@/lib/workspace-git-store"
import { DiffFileTree } from "@/components/right-panel/surfaces/diff-file-tree"
import { cn } from "@/lib/utils"

interface DiffFileSummary {
  path: string
  status: "modified" | "added" | "deleted" | "renamed" | "untracked"
  added: number
  removed: number
  binary?: boolean
}

interface DiffSummaryResponse {
  isGitRepo: boolean
  branch: string | null
  files: DiffFileSummary[]
  totalAdded: number
  totalRemoved: number
}

interface ParsedDiffLine {
  type: "hunk" | "add" | "del" | "context"
  oldLine?: number
  newLine?: number
  text: string
}

interface SplitRow {
  left?: ParsedDiffLine
  right?: ParsedDiffLine
  hunk?: string
}

interface CachedFileDiff {
  lines: ParsedDiffLine[]
  splitRows: SplitRow[] | null
  truncated: boolean
  binary: boolean
  fullLoaded: boolean
}

const DIFF_FILE_TREE_STORAGE_KEY = "inflo:diff-file-tree-open"
const INITIAL_RENDER_LINES = 250
const LOAD_MORE_STEP = 500

/** Mirrors T3 Code's DiffStatLabel compact count formatting (+21k -16k). */
function formatCompactDiffCount(value: number): string {
  if (value < 1000) return String(value)
  if (value < 999_500) {
    const k = value / 1000
    return `${k < 10 ? k.toFixed(1).replace(/\.0$/, "") : Math.round(k)}k`
  }
  if (value < 999_500_000) {
    const m = value / 1_000_000
    return `${m < 10 ? m.toFixed(1).replace(/\.0$/, "") : Math.round(m)}m`
  }
  const b = value / 1_000_000_000
  return `${b < 10 ? b.toFixed(1).replace(/\.0$/, "") : Math.round(b)}b`
}

const DiffStatLabel = memo(function DiffStatLabel({
  additions,
  deletions,
  layout = "aligned",
  className,
}: {
  additions: number
  deletions: number
  layout?: "aligned" | "inline"
  className?: string
}) {
  return (
    <span
      aria-label={`${additions} additions, ${deletions} deletions`}
      className={cn(
        layout === "inline"
          ? "inline-flex items-center gap-1 tabular-nums align-middle"
          : "inline-grid grid-cols-[4.5ch_4.5ch] gap-2 text-right tabular-nums align-middle",
        className
      )}
    >
      <span aria-hidden="true" className="font-mono text-diff-addition">
        +{formatCompactDiffCount(additions)}
      </span>
      <span aria-hidden="true" className="font-mono text-diff-deletion">
        -{formatCompactDiffCount(deletions)}
      </span>
    </span>
  )
})

/** T3 Code / Pierre-style rounded-square status icon per file row. */
function FileStatusGlyph({ status }: { status: DiffFileSummary["status"] }) {
  if (status === "added" || status === "untracked") {
    return (
      <span
        title={status === "untracked" ? "Untracked" : "Added"}
        className="inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-[4px] border border-diff-addition/70 text-diff-addition"
      >
        <Plus className="h-2.5 w-2.5 stroke-[2.5]" />
      </span>
    )
  }
  if (status === "deleted") {
    return (
      <span
        title="Deleted"
        className="inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-[4px] border border-diff-deletion/70 text-diff-deletion"
      >
        <Minus className="h-2.5 w-2.5 stroke-[2.5]" />
      </span>
    )
  }
  if (status === "renamed") {
    return (
      <span
        title="Renamed"
        className="inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-[4px] border border-info/70 text-info"
      >
        <ArrowRight className="h-2.5 w-2.5 stroke-[2.5]" />
      </span>
    )
  }
  return (
    <span
      title="Modified"
      className="inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-[4px] border border-info/70 text-info"
    >
      <span className="h-1.5 w-1.5 rounded-full bg-info" />
    </span>
  )
}

function parsePatchLines(patch: string): ParsedDiffLine[] {
  const out: ParsedDiffLine[] = []
  let oldLine = 0
  let newLine = 0
  let inHunk = false

  const rawLines = patch.split(/\r?\n/)
  for (let i = 0; i < rawLines.length; i++) {
    const line = rawLines[i]
    if (line.startsWith("@@")) {
      const m = line.match(/@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/)
      if (m) {
        oldLine = Number.parseInt(m[1], 10)
        newLine = Number.parseInt(m[2], 10)
      }
      inHunk = true
      out.push({ type: "hunk", text: line })
      continue
    }
    if (!inHunk) continue
    const ch = line.charCodeAt(0)
    if (ch === 43) {
      out.push({ type: "add", newLine: newLine++, text: line.slice(1) })
    } else if (ch === 45) {
      out.push({ type: "del", oldLine: oldLine++, text: line.slice(1) })
    } else if (ch === 92) {
      continue
    } else {
      out.push({
        type: "context",
        oldLine: oldLine++,
        newLine: newLine++,
        text: ch === 32 ? line.slice(1) : line,
      })
    }
  }
  return out
}

function buildSplitRows(lines: ParsedDiffLine[]): SplitRow[] {
  const rows: SplitRow[] = []
  let i = 0
  while (i < lines.length) {
    const cur = lines[i]
    if (cur.type === "hunk") {
      rows.push({ hunk: cur.text })
      i++
    } else if (cur.type === "context") {
      rows.push({ left: cur, right: cur })
      i++
    } else {
      const dels: ParsedDiffLine[] = []
      const adds: ParsedDiffLine[] = []
      while (i < lines.length && lines[i].type === "del") {
        dels.push(lines[i++])
      }
      while (i < lines.length && lines[i].type === "add") {
        adds.push(lines[i++])
      }
      const maxLen = Math.max(dels.length, adds.length)
      for (let j = 0; j < maxLen; j++) {
        rows.push({ left: dels[j], right: adds[j] })
      }
    }
  }
  return rows
}

interface DiffFileRowProps {
  file: DiffFileSummary
  workspaceRoot: string
  cacheVersion: number
  isCollapsed: boolean
  isSelected: boolean
  layout: "unified" | "split"
  wordWrap: boolean
  ignoreWhitespace: boolean
  patchCache: Map<string, CachedFileDiff>
  registerRowEl: (filePath: string, el: HTMLDivElement | null) => void
  onToggleCollapse: (filePath: string) => void
  onOpenFile: (filePath: string) => void
}

const DiffFileRow = memo(function DiffFileRow({
  file,
  workspaceRoot,
  cacheVersion,
  isCollapsed,
  isSelected,
  layout,
  wordWrap,
  ignoreWhitespace,
  patchCache,
  registerRowEl,
  onToggleCollapse,
  onOpenFile,
}: DiffFileRowProps) {
  const rowRef = useRef<HTMLDivElement>(null)
  const [inView, setInView] = useState(false)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [cached, setCached] = useState<CachedFileDiff | null>(null)
  const [visibleLineCap, setVisibleLineCap] = useState(INITIAL_RENDER_LINES)

  const cacheKey = `${workspaceRoot}::${cacheVersion}::${ignoreWhitespace ? "w1" : "w0"}::${file.path}`

  const setCombinedRef = useCallback(
    (el: HTMLDivElement | null) => {
      rowRef.current = el
      registerRowEl(file.path, el)
    },
    [file.path, registerRowEl]
  )

  useEffect(() => {
    if (isCollapsed) return
    const el = rowRef.current
    if (!el) return
    if (typeof IntersectionObserver === "undefined") {
      setInView(true)
      return
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries[0]?.isIntersecting) {
          setInView(true)
          observer.disconnect()
        }
      },
      { rootMargin: "280px 0px" }
    )
    observer.observe(el)
    return () => observer.disconnect()
  }, [isCollapsed])

  useEffect(() => {
    const existing = patchCache.get(cacheKey) || null
    setCached(existing)
    setVisibleLineCap(INITIAL_RENDER_LINES)
  }, [cacheKey, patchCache])

  const fetchFilePatch = useCallback(
    async (full = false) => {
      setLoading(true)
      setError(null)
      try {
        const params = new URLSearchParams({
          root: workspaceRoot,
          file: file.path,
          status: file.status,
        })
        if (full) params.set("full", "1")
        params.set("ignoreWhitespace", ignoreWhitespace ? "1" : "0")
        const res = await fetch(`/api/workspace/diff?${params.toString()}`)
        const json = await res.json()
        if (!res.ok) {
          setError(json.error || "Failed to load file diff")
          return
        }
        const parsedLines = json.binary ? [] : parsePatchLines(json.patch || "")
        const entry: CachedFileDiff = {
          lines: parsedLines,
          splitRows: null,
          truncated: Boolean(json.truncated),
          binary: Boolean(json.binary),
          fullLoaded: full,
        }
        patchCache.set(cacheKey, entry)
        setCached(entry)
      } catch (err) {
        setError(err instanceof Error ? err.message : "Failed to load file diff")
      } finally {
        setLoading(false)
      }
    },
    [cacheKey, file.path, file.status, ignoreWhitespace, patchCache, workspaceRoot]
  )

  useEffect(() => {
    if (isCollapsed || !inView || file.binary) return
    const existing = patchCache.get(cacheKey)
    if (existing) {
      if (cached !== existing) setCached(existing)
      return
    }
    void fetchFilePatch(false)
  }, [isCollapsed, inView, file.binary, cacheKey, patchCache, cached, fetchFilePatch])

  const splitRows = useMemo(() => {
    if (layout !== "split" || !cached) return null
    if (!cached.splitRows) {
      cached.splitRows = buildSplitRows(cached.lines)
    }
    return cached.splitRows
  }, [layout, cached])

  const totalLines = layout === "split" ? splitRows?.length ?? 0 : cached?.lines.length ?? 0
  const hasMoreLines = totalLines > visibleLineCap

  return (
    <div
      ref={setCombinedRef}
      style={{
        contentVisibility: isCollapsed ? "visible" : "auto",
        containIntrinsicSize: isCollapsed ? "auto" : "auto 200px",
      }}
      className="[contain:layout_style]"
    >
      {/* Flat, flush T3 Code file row */}
      <div
        className={cn(
          "group flex items-center justify-between gap-2 h-8 px-3 transition-colors select-none",
          !isCollapsed && "sticky top-0 z-10 bg-background/95 backdrop-blur-xs border-y border-border/60",
          isSelected && "bg-accent/50",
          isCollapsed && "hover:bg-accent/40"
        )}
      >
        <button
          type="button"
          onClick={() => onToggleCollapse(file.path)}
          className="flex items-center gap-2 min-w-0 flex-1 h-full text-left"
        >
          {isCollapsed ? (
            <ChevronRight className="h-3.5 w-3.5 shrink-0 text-muted-foreground/70" />
          ) : (
            <ChevronDown className="h-3.5 w-3.5 shrink-0 text-muted-foreground/70" />
          )}
          <FileStatusGlyph status={file.status} />
          <span
            className="text-xs font-medium text-foreground/95 truncate"
            title={file.path}
          >
            {file.path}
          </span>
          {file.binary && (
            <span className="text-3xs font-mono text-muted-foreground shrink-0">binary</span>
          )}
        </button>

        <div className="flex items-center gap-2 shrink-0">
          {file.status !== "deleted" && (
            <button
              type="button"
              onClick={() => onOpenFile(file.path)}
              title="Open file in tab"
              className="opacity-0 group-hover:opacity-100 p-1 rounded text-muted-foreground hover:text-foreground hover:bg-accent transition-opacity"
            >
              <ExternalLink className="h-3 w-3" />
            </button>
          )}
          <DiffStatLabel
            additions={file.added}
            deletions={file.removed}
            layout="aligned"
            className="text-2xs"
          />
        </div>
      </div>

      {/* Expanded Diff Code View */}
      {!isCollapsed && (
        <div className="border-b border-border/60 bg-card/30 overflow-x-auto font-mono text-[11px] leading-5">
          {file.binary || cached?.binary ? (
            <div className="px-4 py-3 text-muted-foreground">Binary file changed</div>
          ) : error ? (
            <div className="px-4 py-3 text-destructive">{error}</div>
          ) : loading || !cached ? (
            <div className="flex items-center gap-2 px-4 py-3.5 text-muted-foreground">
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
              <span>Loading diff...</span>
            </div>
          ) : totalLines === 0 ? (
            <div className="px-4 py-3 text-muted-foreground">No textual diff</div>
          ) : layout === "unified" ? (
            <div>
              {cached.lines.slice(0, visibleLineCap).map((line, idx) => (
                <div
                  key={idx}
                  className={cn(
                    "flex px-3",
                    line.type === "hunk" && "bg-info/10 text-info py-0.5",
                    line.type === "add" && "bg-diff-addition/15 text-foreground",
                    line.type === "del" && "bg-diff-deletion/15 text-foreground"
                  )}
                >
                  {line.type === "hunk" ? (
                    <span className={wordWrap ? "whitespace-pre-wrap break-all" : "whitespace-pre"}>
                      {line.text}
                    </span>
                  ) : (
                    <>
                      <span className="w-9 pr-2 text-right select-none text-muted-foreground/45 shrink-0">
                        {line.oldLine ?? ""}
                      </span>
                      <span className="w-9 pr-2 text-right select-none text-muted-foreground/45 shrink-0">
                        {line.newLine ?? ""}
                      </span>
                      <span
                        className={cn(
                          "w-4 select-none shrink-0 font-semibold",
                          line.type === "add" && "text-diff-addition",
                          line.type === "del" && "text-diff-deletion"
                        )}
                      >
                        {line.type === "add" ? "+" : line.type === "del" ? "-" : " "}
                      </span>
                      <span
                        className={cn(
                          "flex-1",
                          wordWrap ? "whitespace-pre-wrap break-all" : "whitespace-pre"
                        )}
                      >
                        {line.text}
                      </span>
                    </>
                  )}
                </div>
              ))}
            </div>
          ) : (
            <div className={cn(!wordWrap && "min-w-[540px]")}>
              {(splitRows || []).slice(0, visibleLineCap).map((row, idx) =>
                row.hunk ? (
                  <div
                    key={idx}
                    className="px-3 py-0.5 bg-info/10 text-info whitespace-pre"
                  >
                    {row.hunk}
                  </div>
                ) : (
                  <div key={idx} className="grid grid-cols-2 divide-x divide-border/60">
                    <div
                      className={cn(
                        "flex px-2 min-w-0",
                        row.left?.type === "del" && "bg-diff-deletion/15"
                      )}
                    >
                      <span className="w-8 pr-2 text-right select-none text-muted-foreground/45 shrink-0">
                        {row.left?.oldLine ?? ""}
                      </span>
                      <span
                        className={cn(
                          "flex-1",
                          wordWrap
                            ? "whitespace-pre-wrap break-all"
                            : "whitespace-pre overflow-x-hidden"
                        )}
                      >
                        {row.left?.text ?? ""}
                      </span>
                    </div>
                    <div
                      className={cn(
                        "flex px-2 min-w-0",
                        row.right?.type === "add" && "bg-diff-addition/15"
                      )}
                    >
                      <span className="w-8 pr-2 text-right select-none text-muted-foreground/45 shrink-0">
                        {row.right?.newLine ?? ""}
                      </span>
                      <span
                        className={cn(
                          "flex-1",
                          wordWrap
                            ? "whitespace-pre-wrap break-all"
                            : "whitespace-pre overflow-x-hidden"
                        )}
                      >
                        {row.right?.text ?? ""}
                      </span>
                    </div>
                  </div>
                )
              )}
            </div>
          )}

          {!file.binary && cached && (hasMoreLines || cached.truncated) && (
            <div className="flex items-center justify-between gap-2 px-3 py-1.5 border-t border-border/60 bg-muted/20 font-sans text-2xs">
              <span className="text-muted-foreground">
                Showing {Math.min(visibleLineCap, totalLines).toLocaleString()} of{" "}
                {totalLines.toLocaleString()}
                {cached.truncated ? "+" : ""} lines
              </span>
              <div className="flex items-center gap-1.5">
                {hasMoreLines && (
                  <>
                    <button
                      type="button"
                      onClick={() => setVisibleLineCap((c) => c + LOAD_MORE_STEP)}
                      className="px-2 py-0.5 rounded border border-border bg-background hover:bg-accent text-foreground transition-colors"
                    >
                      +{Math.min(LOAD_MORE_STEP, totalLines - visibleLineCap)} lines
                    </button>
                    <button
                      type="button"
                      onClick={() => setVisibleLineCap(totalLines)}
                      className="px-2 py-0.5 rounded text-muted-foreground hover:text-foreground hover:bg-accent transition-colors"
                    >
                      Show all
                    </button>
                  </>
                )}
                {cached.truncated && !cached.fullLoaded && (
                  <button
                    type="button"
                    onClick={() => void fetchFilePatch(true)}
                    className="px-2 py-0.5 rounded border border-primary/40 bg-primary/10 text-primary hover:bg-primary/20 transition-colors"
                  >
                    Load full patch
                  </button>
                )}
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  )
})

interface DiffSurfaceProps {
  workspaceRoot: string | null
  onOpenFile: (relativePath: string) => void
}

export const DiffSurface = memo(function DiffSurface({
  workspaceRoot,
  onOpenFile,
}: DiffSurfaceProps) {
  const refreshTick = useRightPanelStore((s) => s.refreshTick)
  const [data, setData] = useState<DiffSummaryResponse | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [layout, setLayout] = useState<"unified" | "split">("unified")
  const [wordWrap, setWordWrap] = useState(false)
  const [ignoreWhitespace, setIgnoreWhitespace] = useState(true)
  const [fileTreeOpen, setFileTreeOpen] = useState(false)
  const [selectedPath, setSelectedPath] = useState<string | null>(null)
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({})
  const [cacheVersion, setCacheVersion] = useState(0)

  const patchCacheRef = useRef<Map<string, CachedFileDiff>>(new Map())
  const rowElsRef = useRef<Map<string, HTMLDivElement>>(new Map())

  useEffect(() => {
    try {
      setFileTreeOpen(window.localStorage.getItem(DIFF_FILE_TREE_STORAGE_KEY) === "1")
    } catch {
      // ignore
    }
  }, [])

  const toggleFileTree = useCallback(() => {
    setFileTreeOpen((prev) => {
      const next = !prev
      try {
        window.localStorage.setItem(DIFF_FILE_TREE_STORAGE_KEY, next ? "1" : "0")
      } catch {
        // ignore
      }
      return next
    })
  }, [])

  const registerRowEl = useCallback((filePath: string, el: HTMLDivElement | null) => {
    if (el) rowElsRef.current.set(filePath, el)
    else rowElsRef.current.delete(filePath)
  }, [])

  const loadSummary = useCallback(async () => {
    if (!workspaceRoot) return
    setLoading(true)
    setError(null)
    try {
      const res = await fetch(
        `/api/workspace/diff?root=${encodeURIComponent(workspaceRoot)}&ignoreWhitespace=${ignoreWhitespace ? "1" : "0"}`
      )
      const json = await res.json()
      if (!res.ok) {
        setError(json.error || "Failed to load diff")
        setData(null)
      } else {
        const next = json as DiffSummaryResponse
        patchCacheRef.current.clear()
        setCacheVersion((v) => v + 1)
        setData(next)

        // Start collapsed when there are many files (matching T3 Code screenshot & keeping load instant)
        const initialCollapsed: Record<string, boolean> = {}
        const startAllCollapsed = next.files.length > 8
        for (const f of next.files) {
          initialCollapsed[f.path] = startAllCollapsed || Boolean(f.binary) || f.status === "deleted"
        }
        setCollapsed(initialCollapsed)
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to load diff")
    } finally {
      setLoading(false)
    }
  }, [workspaceRoot, ignoreWhitespace])

  useEffect(() => {
    void loadSummary()
  }, [loadSummary, refreshTick])

  const files = useMemo(() => data?.files ?? [], [data?.files])

  const allCollapsed = useMemo(() => {
    if (files.length === 0) return true
    return files.every((f) => collapsed[f.path] !== false)
  }, [files, collapsed])

  const handleToggleCollapse = useCallback((filePath: string) => {
    setCollapsed((prev) => ({ ...prev, [filePath]: !prev[filePath] }))
    setSelectedPath(filePath)
  }, [])

  const handleToggleAll = useCallback(() => {
    const nextCollapsedState = !allCollapsed
    setCollapsed((prev) => {
      const next = { ...prev }
      for (const f of files) {
        next[f.path] = nextCollapsedState
      }
      return next
    })
  }, [allCollapsed, files])

  const handleRevealFileFromTree = useCallback((filePath: string) => {
    setSelectedPath(filePath)
    setCollapsed((prev) => ({ ...prev, [filePath]: false }))
    requestAnimationFrame(() => {
      const el = rowElsRef.current.get(filePath)
      el?.scrollIntoView({ behavior: "smooth", block: "start" })
    })
  }, [])

  if (!workspaceRoot) {
    return (
      <div className="flex items-center justify-center h-full px-6 text-xs text-muted-foreground">
        Select a project folder in Code space to inspect diffs.
      </div>
    )
  }

  return (
    <div className="flex flex-col h-full bg-background">
      {/* T3 Code single-row Diff toolbar */}
      <div className="flex items-center justify-between gap-2 h-10 px-3 border-b border-border/70 bg-background shrink-0 select-none">
        {/* Left: Changes + branch */}
        <div className="flex items-center gap-2 min-w-0">
          <span className="text-xs font-semibold text-foreground shrink-0">Changes</span>
          {data?.branch && (
            <span className="text-xs text-muted-foreground truncate font-mono">
              {data.branch}
            </span>
          )}
        </div>

        {/* Right: Compact stats + icon-only controls (exact T3 Code order) */}
        <div className="flex items-center gap-0.5 shrink-0">
          {data && files.length > 0 && (
            <DiffStatLabel
              additions={data.totalAdded}
              deletions={data.totalRemoved}
              layout="inline"
              className="mr-1.5 text-2xs"
            />
          )}

          <button
            type="button"
            onClick={() => {
              void loadSummary()
              if (workspaceRoot) {
                void useWorkspaceGitStore.getState().fetchSummary(workspaceRoot, true)
              }
            }}
            title={loading ? "Refreshing diff…" : "Refresh diff"}
            aria-label="Refresh diff"
            className="h-7 w-7 inline-flex items-center justify-center rounded-md text-muted-foreground hover:text-foreground hover:bg-accent transition-colors"
          >
            <RefreshCw className={cn("h-3.5 w-3.5", loading && "animate-spin")} />
          </button>

          {files.length > 0 && (
            <button
              type="button"
              onClick={handleToggleAll}
              title={allCollapsed ? "Expand all files" : "Collapse all files"}
              aria-label={allCollapsed ? "Expand all files" : "Collapse all files"}
              className="h-7 w-7 inline-flex items-center justify-center rounded-md text-muted-foreground hover:text-foreground hover:bg-accent transition-colors"
            >
              {allCollapsed ? (
                <ChevronsUpDown className="h-3.5 w-3.5" />
              ) : (
                <ChevronsDownUp className="h-3.5 w-3.5" />
              )}
            </button>
          )}

          {/* Icon-only segmented Unified / Split toggle */}
          <div
            role="group"
            aria-label="Diff layout"
            className="inline-flex items-center rounded-md border border-border/80 bg-muted/40 p-0.5 mx-0.5"
          >
            <button
              type="button"
              onClick={() => setLayout("unified")}
              title="Stacked diff view"
              aria-label="Stacked diff view"
              aria-pressed={layout === "unified"}
              className={cn(
                "h-6 w-6 inline-flex items-center justify-center rounded-[5px] transition-colors",
                layout === "unified"
                  ? "bg-accent text-foreground shadow-xs"
                  : "text-muted-foreground hover:text-foreground"
              )}
            >
              <Rows3 className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              onClick={() => setLayout("split")}
              title="Split diff view"
              aria-label="Split diff view"
              aria-pressed={layout === "split"}
              className={cn(
                "h-6 w-6 inline-flex items-center justify-center rounded-[5px] transition-colors",
                layout === "split"
                  ? "bg-accent text-foreground shadow-xs"
                  : "text-muted-foreground hover:text-foreground"
              )}
            >
              <Columns2 className="h-3.5 w-3.5" />
            </button>
          </div>

          <button
            type="button"
            onClick={() => setWordWrap((v) => !v)}
            title={wordWrap ? "Disable line wrapping" : "Enable line wrapping"}
            aria-label={wordWrap ? "Disable line wrapping" : "Enable line wrapping"}
            aria-pressed={wordWrap}
            className={cn(
              "h-7 w-7 inline-flex items-center justify-center rounded-md transition-colors",
              wordWrap
                ? "bg-accent text-foreground"
                : "text-muted-foreground hover:text-foreground hover:bg-accent"
            )}
          >
            <WrapText className="h-3.5 w-3.5" />
          </button>

          <button
            type="button"
            onClick={() => setIgnoreWhitespace((v) => !v)}
            title={ignoreWhitespace ? "Show whitespace changes" : "Hide whitespace changes"}
            aria-label={ignoreWhitespace ? "Show whitespace changes" : "Hide whitespace changes"}
            aria-pressed={ignoreWhitespace}
            className={cn(
              "h-7 w-7 inline-flex items-center justify-center rounded-md transition-colors",
              ignoreWhitespace
                ? "bg-accent text-foreground"
                : "text-muted-foreground hover:text-foreground hover:bg-accent"
            )}
          >
            <Pilcrow className="h-3.5 w-3.5" />
          </button>

          {files.length > 0 && (
            <button
              type="button"
              onClick={toggleFileTree}
              title={fileTreeOpen ? "Hide file tree" : "Show file tree"}
              aria-label={fileTreeOpen ? "Hide file tree" : "Show file tree"}
              aria-pressed={fileTreeOpen}
              className={cn(
                "h-7 w-7 inline-flex items-center justify-center rounded-md transition-colors",
                fileTreeOpen
                  ? "bg-accent text-foreground"
                  : "text-muted-foreground hover:text-foreground hover:bg-accent"
              )}
            >
              <FolderTree className="h-3.5 w-3.5" />
            </button>
          )}
        </div>
      </div>

      {/* Main split: Diff file list + optional right-side File Tree */}
      <div className="flex flex-1 min-h-0 overflow-hidden">
        <div className="flex-1 min-w-0 overflow-y-auto py-1">
          {loading && !data ? (
            <div className="flex items-center justify-center py-12">
              <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" />
            </div>
          ) : error ? (
            <div className="text-xs text-destructive text-center py-10">{error}</div>
          ) : data && !data.isGitRepo ? (
            <div className="flex flex-col items-center justify-center py-14 gap-2 text-center text-xs text-muted-foreground">
              <FileDiff className="h-6 w-6 opacity-50" />
              <p>This folder is not a Git repository.</p>
            </div>
          ) : files.length === 0 ? (
            <div className="flex flex-col items-center justify-center py-14 gap-2 text-center text-xs text-muted-foreground">
              <FileDiff className="h-6 w-6 opacity-50" />
              <p>Working tree is clean — no uncommitted changes.</p>
            </div>
          ) : (
            files.map((file) => (
              <DiffFileRow
                key={file.path}
                file={file}
                workspaceRoot={workspaceRoot}
                cacheVersion={cacheVersion}
                isCollapsed={collapsed[file.path] !== false}
                isSelected={selectedPath === file.path}
                layout={layout}
                wordWrap={wordWrap}
                ignoreWhitespace={ignoreWhitespace}
                patchCache={patchCacheRef.current}
                registerRowEl={registerRowEl}
                onToggleCollapse={handleToggleCollapse}
                onOpenFile={onOpenFile}
              />
            ))
          )}
        </div>

        {fileTreeOpen && files.length > 0 && (
          <DiffFileTree
            files={files}
            selectedPath={selectedPath}
            onSelectFile={handleRevealFileFromTree}
          />
        )}
      </div>
    </div>
  )
})
