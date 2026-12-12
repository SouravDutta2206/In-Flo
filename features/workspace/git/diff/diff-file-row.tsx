import { memo, useState, useEffect, useCallback, useMemo, useRef } from "react"
import { ChevronDown, ChevronRight, ExternalLink, Loader2 } from "lucide-react"
import { cn } from "@/lib/utils"
import { type DiffFileSummary } from "@/features/workspace/git/diff/diff-summary"
import {
  type CachedFileDiff,
  parsePatchLines,
  buildSplitRows,
} from "@/features/workspace/git/diff/diff-parser"
import { DiffStatLabel, FileStatusGlyph } from "@/features/workspace/git/diff/diff-labels"
export const INITIAL_RENDER_LINES = 250
export const LOAD_MORE_STEP = 500

export interface DiffFileRowProps {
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

export const DiffFileRow = memo(function DiffFileRow({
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

  const totalLines = layout === "split" ? (splitRows?.length ?? 0) : (cached?.lines.length ?? 0)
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
          <span className="text-xs font-medium text-foreground/95 truncate" title={file.path}>
            {file.path}
          </span>
          {file.binary && <span className="text-3xs font-mono text-muted-foreground shrink-0">binary</span>}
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
                  <div key={idx} className="px-3 py-0.5 bg-info/10 text-info whitespace-pre">
                    {row.hunk}
                  </div>
                ) : (
                  <div key={idx} className="grid grid-cols-2 divide-x divide-border/60">
                    <div
                      className={cn("flex px-2 min-w-0", row.left?.type === "del" && "bg-diff-deletion/15")}
                    >
                      <span className="w-8 pr-2 text-right select-none text-muted-foreground/45 shrink-0">
                        {row.left?.oldLine ?? ""}
                      </span>
                      <span
                        className={cn(
                          "flex-1",
                          wordWrap ? "whitespace-pre-wrap break-all" : "whitespace-pre overflow-x-hidden"
                        )}
                      >
                        {row.left?.text ?? ""}
                      </span>
                    </div>
                    <div
                      className={cn("flex px-2 min-w-0", row.right?.type === "add" && "bg-diff-addition/15")}
                    >
                      <span className="w-8 pr-2 text-right select-none text-muted-foreground/45 shrink-0">
                        {row.right?.newLine ?? ""}
                      </span>
                      <span
                        className={cn(
                          "flex-1",
                          wordWrap ? "whitespace-pre-wrap break-all" : "whitespace-pre overflow-x-hidden"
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
