"use client"

import {
  Fragment,
  memo,
  useCallback,
  useDeferredValue,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
} from "react"
import { CaseSensitive, ChevronDown, ChevronUp, Search, X } from "lucide-react"
import { toast } from "sonner"
import { highlightCodeToLines } from "@/components/files/prism-highlighter"
import { cn } from "@/lib/utils"

const READONLY_INITIAL_LINE_CAP = 1200
const READONLY_LOAD_MORE_STEP = 1500
const HIGHLIGHT_SYNC_MAX_CHARS = 180_000

function normalizeLF(text: string): string {
  return text.replace(/\r\n/g, "\n").replace(/\r/g, "\n")
}

function detectCRLF(text: string): boolean {
  return text.includes("\r\n")
}

function restoreLineEndings(lfText: string, useCRLF: boolean): string {
  return useCRLF ? lfText.replace(/\n/g, "\r\n") : lfText
}

function insertTextPreservingUndo(
  el: HTMLTextAreaElement,
  text: string,
  fallbackUpdate: (nextValue: string, nextCursor: number) => void
) {
  el.focus()
  const ok =
    typeof document !== "undefined" &&
    typeof document.execCommand === "function" &&
    document.execCommand("insertText", false, text)
  if (!ok) {
    const start = el.selectionStart
    const end = el.selectionEnd
    const next = `${el.value.slice(0, start)}${text}${el.value.slice(end)}`
    fallbackUpdate(next, start + text.length)
  }
}

interface CodeFileViewerProps {
  relativePath: string
  content: string
  language?: string
  wordWrap: boolean
  editable?: boolean
  revealLine?: number | null
  revealRequestId?: number
  findOpen: boolean
  onFindOpenChange: (open: boolean) => void
  /** Fires on every user edit with full file contents (preserving original EOL). */
  onChange?: (nextContents: string) => void
  /** Fires on Ctrl/Cmd+S to flush debounced autosave immediately. */
  onFlushSave?: () => void
  truncated?: boolean
  byteLength?: number
  canLoadFull?: boolean
  loadingFull?: boolean
  onLoadFull?: () => void
}

export const CodeFileViewer = memo(function CodeFileViewer({
  relativePath,
  content,
  language,
  wordWrap,
  editable = false,
  revealLine,
  revealRequestId = 0,
  findOpen,
  onFindOpenChange,
  onChange,
  onFlushSave,
  truncated = false,
  byteLength,
  canLoadFull = false,
  loadingFull = false,
  onLoadFull,
}: CodeFileViewerProps) {
  const prefersCRLFRef = useRef<boolean>(detectCRLF(content))
  const lastEmittedRef = useRef<string | null>(null)

  // Normalized LF draft used by the editor & syntax overlay
  const [draft, setDraft] = useState<string>(() => normalizeLF(content))
  const [activeLine, setActiveLine] = useState<number | null>(revealLine ?? null)
  const [editorFocused, setEditorFocused] = useState(false)
  const [visibleLineCap, setVisibleLineCap] = useState(READONLY_INITIAL_LINE_CAP)
  const [findQuery, setFindQuery] = useState("")
  const [caseSensitive, setCaseSensitive] = useState(false)
  const [activeMatchIdx, setActiveMatchIdx] = useState(0)

  const rootRef = useRef<HTMLDivElement>(null)
  const scrollRef = useRef<HTMLDivElement>(null)
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const findInputRef = useRef<HTMLInputElement>(null)
  const lineRefs = useRef<Map<number, HTMLDivElement>>(new Map())

  // Sync external content changes (e.g. file switch, reload, or agent edit), ignoring echoed autosaves
  useEffect(() => {
    const incomingLF = normalizeLF(content)
    if (lastEmittedRef.current !== null && incomingLF === lastEmittedRef.current) {
      return
    }
    prefersCRLFRef.current = detectCRLF(content)
    lastEmittedRef.current = null
    setDraft(incomingLF)
  }, [content, relativePath])

  // Reset per-file reveal / line cap when path or reveal request changes
  useEffect(() => {
    setVisibleLineCap(READONLY_INITIAL_LINE_CAP)
    setActiveLine(revealLine ?? null)
  }, [relativePath, revealLine, revealRequestId])

  useEffect(() => {
    if (findOpen) {
      requestAnimationFrame(() => {
        findInputRef.current?.focus()
        findInputRef.current?.select()
      })
    }
  }, [findOpen])

  // T3 Code fileEditorDismissal: clicking outside clears focus cleanly
  useEffect(() => {
    if (!editable) return
    const onPointerDown = (e: PointerEvent) => {
      const root = rootRef.current
      if (!root) return
      if (e.target instanceof Node && !root.contains(e.target)) {
        if (document.activeElement === textareaRef.current) {
          textareaRef.current?.blur()
        }
      }
    }
    document.addEventListener("pointerdown", onPointerDown, true)
    return () => document.removeEventListener("pointerdown", onPointerDown, true)
  }, [editable])

  const deferredDraft = useDeferredValue(draft)
  const rawLines = useMemo(() => draft.split("\n"), [draft])
  const highlightedLines = useMemo(() => {
    const lang = deferredDraft.length > HIGHLIGHT_SYNC_MAX_CHARS ? "text" : language
    return highlightCodeToLines(deferredDraft, lang)
  }, [deferredDraft, language])

  // Compute matching 1-based line numbers for Find bar
  const matchedLines = useMemo(() => {
    if (!findOpen || !findQuery) return []
    const needle = caseSensitive ? findQuery : findQuery.toLowerCase()
    const hits: number[] = []
    for (let i = 0; i < rawLines.length; i++) {
      const hay = caseSensitive ? rawLines[i] : rawLines[i].toLowerCase()
      if (hay.includes(needle)) hits.push(i + 1)
    }
    return hits
  }, [findOpen, findQuery, caseSensitive, rawLines])

  const matchedLineSet = useMemo(() => new Set(matchedLines), [matchedLines])

  useEffect(() => {
    setActiveMatchIdx(0)
  }, [findQuery, caseSensitive, relativePath])

  const activeMatchLine = matchedLines.length > 0 ? matchedLines[activeMatchIdx % matchedLines.length] : null

  const ensureLineVisible = useCallback(
    (targetLine: number | null | undefined) => {
      if (!targetLine || editable) return
      setVisibleLineCap((cap) => (targetLine > cap ? targetLine + 300 : cap))
    },
    [editable]
  )

  // Scroll to revealLine
  useEffect(() => {
    if (!revealLine) return
    ensureLineVisible(revealLine)
    const raf = requestAnimationFrame(() => {
      const targetEl = lineRefs.current.get(revealLine)
      targetEl?.scrollIntoView({ behavior: "smooth", block: "center" })
    })
    return () => cancelAnimationFrame(raf)
  }, [revealLine, revealRequestId, ensureLineVisible])

  // Scroll to active find match
  useEffect(() => {
    if (!activeMatchLine) return
    ensureLineVisible(activeMatchLine)
    const raf = requestAnimationFrame(() => {
      lineRefs.current.get(activeMatchLine)?.scrollIntoView({ behavior: "smooth", block: "center" })
    })
    return () => cancelAnimationFrame(raf)
  }, [activeMatchLine, activeMatchIdx, ensureLineVisible])

  const stepMatch = (delta: number) => {
    if (matchedLines.length === 0) return
    setActiveMatchIdx((idx) => (idx + delta + matchedLines.length) % matchedLines.length)
  }

  const emitChange = useCallback(
    (nextLF: string) => {
      setDraft(nextLF)
      lastEmittedRef.current = nextLF
      onChange?.(restoreLineEndings(nextLF, prefersCRLFRef.current))
    },
    [onChange]
  )

  const syncCaretLine = useCallback((el: HTMLTextAreaElement) => {
    const pos = el.selectionStart
    let line = 1
    const val = el.value
    for (let i = 0; i < pos && i < val.length; i++) {
      if (val.charCodeAt(i) === 10) line++
    }
    setActiveLine((prev) => (prev === line ? prev : line))
  }, [])

  const handleContainerKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const mod = e.ctrlKey || e.metaKey
    if (mod && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "f") {
      e.preventDefault()
      onFindOpenChange(true)
      requestAnimationFrame(() => {
        findInputRef.current?.focus()
        findInputRef.current?.select()
      })
      return
    }
    if (mod && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "s" && editable) {
      e.preventDefault()
      onFlushSave?.()
      return
    }
    if (!editable && mod && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "a") {
      const target = e.target
      if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) return
      e.preventDefault()
      if (scrollRef.current) {
        window.getSelection()?.selectAllChildren(scrollRef.current)
      }
    }
  }

  const handleTextareaKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    const el = e.currentTarget
    const mod = e.ctrlKey || e.metaKey

    if (mod && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "s") {
      e.preventDefault()
      onFlushSave?.()
      return
    }

    if (e.key === "Escape" && !e.nativeEvent.isComposing) {
      e.preventDefault()
      e.stopPropagation()
      el.blur()
      return
    }

    // Tab / Shift+Tab indentation
    if (e.key === "Tab" && !mod && !e.altKey) {
      e.preventDefault()
      if (!e.shiftKey) {
        insertTextPreservingUndo(el, "  ", (next, cursor) => {
          emitChange(next)
          requestAnimationFrame(() => {
            el.setSelectionRange(cursor, cursor)
            syncCaretLine(el)
          })
        })
      } else {
        // Outdent current line by up to 2 spaces or 1 tab
        const start = el.selectionStart
        const end = el.selectionEnd
        const lineStart = el.value.lastIndexOf("\n", start - 1) + 1
        const linePrefix = el.value.slice(lineStart, lineStart + 2)
        let removeCount = 0
        if (linePrefix.startsWith("\t")) removeCount = 1
        else if (linePrefix === "  ") removeCount = 2
        else if (linePrefix.startsWith(" ")) removeCount = 1
        if (removeCount > 0) {
          const next = el.value.slice(0, lineStart) + el.value.slice(lineStart + removeCount)
          emitChange(next)
          const nextStart = Math.max(lineStart, start - removeCount)
          const nextEnd = Math.max(lineStart, end - removeCount)
          requestAnimationFrame(() => {
            el.setSelectionRange(nextStart, nextEnd)
            syncCaretLine(el)
          })
        }
      }
      return
    }

    // Enter preserves current line's leading whitespace
    if (e.key === "Enter" && !mod && !e.altKey && !e.shiftKey && !e.nativeEvent.isComposing) {
      const start = el.selectionStart
      const lineStart = el.value.lastIndexOf("\n", start - 1) + 1
      const beforeCaret = el.value.slice(lineStart, start)
      const indentMatch = beforeCaret.match(/^[ \t]+/)
      if (indentMatch) {
        e.preventDefault()
        const insertion = `\n${indentMatch[0]}`
        insertTextPreservingUndo(el, insertion, (next, cursor) => {
          emitChange(next)
          requestAnimationFrame(() => {
            el.setSelectionRange(cursor, cursor)
            syncCaretLine(el)
          })
        })
      }
    }
  }

  const handleLineNumberClick = (lineNum: number) => {
    setActiveLine(lineNum)
    const refText = `${relativePath}:${lineNum}`
    void navigator.clipboard
      .writeText(refText)
      .then(() => toast.success(`Copied ${refText}`))
      .catch(() => undefined)
  }

  const totalLines = highlightedLines.length
  const visibleCount = editable ? totalLines : Math.min(visibleLineCap, totalLines)
  const hasMoreLines = !editable && totalLines > visibleCount
  const gutterDigits = Math.max(2, String(totalLines).length)
  const gutterWidthCh = gutterDigits + 2.5

  return (
    <div
      ref={rootRef}
      tabIndex={-1}
      onKeyDown={handleContainerKeyDown}
      className="relative flex min-h-0 flex-1 flex-col bg-[hsl(var(--code-background))] outline-none"
    >
      {/* Large file truncation notice */}
      {truncated && (
        <div className="flex items-center justify-between gap-2 px-3 py-1.5 border-b border-warning/25 bg-warning/10 text-2xs text-foreground shrink-0">
          <span>
            Read-only preview (first 1 MB
            {byteLength ? ` of ${(byteLength / (1024 * 1024)).toFixed(2)} MB` : ""}). Load full file to edit.
          </span>
          {canLoadFull && onLoadFull && (
            <button
              type="button"
              disabled={loadingFull}
              onClick={onLoadFull}
              className="px-2 py-0.5 rounded border border-border bg-background hover:bg-accent text-foreground font-medium transition-colors disabled:opacity-50"
            >
              {loadingFull ? "Loading…" : "Load full file"}
            </button>
          )}
        </div>
      )}

      {/* Docked In-File Find bar */}
      {findOpen && (
        <div className="flex items-center gap-1.5 px-3 py-1.5 border-b border-border/70 bg-background shrink-0">
          <Search className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
          <input
            ref={findInputRef}
            type="text"
            value={findQuery}
            onChange={(e) => setFindQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault()
                stepMatch(e.shiftKey ? -1 : 1)
              } else if (e.key === "Escape") {
                e.preventDefault()
                onFindOpenChange(false)
              }
            }}
            placeholder="Find in file…"
            className="flex-1 min-w-0 h-6 bg-transparent text-xs text-foreground placeholder:text-muted-foreground outline-none"
          />
          <span className="text-2xs font-mono tabular-nums text-muted-foreground shrink-0">
            {findQuery
              ? matchedLines.length > 0
                ? `${(activeMatchIdx % matchedLines.length) + 1}/${matchedLines.length}`
                : "0/0"
              : ""}
          </span>
          <button
            type="button"
            onClick={() => setCaseSensitive((v) => !v)}
            title="Match case"
            aria-pressed={caseSensitive}
            className={cn(
              "h-6 w-6 inline-flex items-center justify-center rounded text-muted-foreground hover:text-foreground hover:bg-accent transition-colors",
              caseSensitive && "bg-accent text-foreground"
            )}
          >
            <CaseSensitive className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            disabled={matchedLines.length === 0}
            onClick={() => stepMatch(-1)}
            title="Previous match (Shift+Enter)"
            className="h-6 w-6 inline-flex items-center justify-center rounded text-muted-foreground hover:text-foreground hover:bg-accent disabled:opacity-35 transition-colors"
          >
            <ChevronUp className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            disabled={matchedLines.length === 0}
            onClick={() => stepMatch(1)}
            title="Next match (Enter)"
            className="h-6 w-6 inline-flex items-center justify-center rounded text-muted-foreground hover:text-foreground hover:bg-accent disabled:opacity-35 transition-colors"
          >
            <ChevronDown className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            onClick={() => onFindOpenChange(false)}
            title="Close find (Esc)"
            className="h-6 w-6 inline-flex items-center justify-center rounded text-muted-foreground hover:text-foreground hover:bg-accent transition-colors"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      {/* Single Shared Scroll Container for Gutter + Syntax Layer + Transparent Always-Editable Textarea */}
      <div
        ref={scrollRef}
        onClick={(e) => {
          // Clicking empty space below the last line focuses editor and places caret at end of file
          if (editable && e.target === scrollRef.current && textareaRef.current) {
            const el = textareaRef.current
            el.focus()
            const end = el.value.length
            el.setSelectionRange(end, end)
            syncCaretLine(el)
          }
        }}
        className={cn("flex-1 min-h-0 overflow-auto", editable && "cursor-text")}
      >
        <div className={cn("py-2", wordWrap ? "w-full" : "min-w-full w-max")}>
          <div
            className="inflo-code-view relative grid font-mono text-[12px] leading-[20px]"
            style={{
              gridTemplateColumns: `${gutterWidthCh}ch minmax(0, 1fr)`,
            }}
          >
            {highlightedLines.slice(0, visibleCount).map((lineHtml, idx) => {
              const lineNum = idx + 1
              const isRevealed = revealLine === lineNum && !editorFocused
              const isActiveCaretLine = editorFocused && activeLine === lineNum
              const isSelectedGutterLine = !editorFocused && activeLine === lineNum
              const isActiveMatch = activeMatchLine === lineNum
              const isMatched = matchedLineSet.has(lineNum)

              const rowBg =
                isRevealed || isSelectedGutterLine
                  ? "bg-primary/15"
                  : isActiveMatch
                    ? "bg-warning/25"
                    : isMatched
                      ? "bg-warning/10"
                      : isActiveCaretLine
                        ? "bg-accent/45"
                        : ""

              return (
                <Fragment key={lineNum}>
                  {/* Column 1: Sticky line-number gutter aligned to top of each (possibly wrapped) line */}
                  <button
                    type="button"
                    tabIndex={-1}
                    onClick={(e) => {
                      e.stopPropagation()
                      handleLineNumberClick(lineNum)
                    }}
                    title={`Copy ${relativePath}:${lineNum}`}
                    style={{ gridColumn: 1, gridRow: lineNum }}
                    className={cn(
                      "sticky left-0 z-20 flex items-start justify-end pr-3 pl-2 select-none tabular-nums bg-[hsl(var(--code-background))] text-muted-foreground/45 hover:text-foreground cursor-pointer",
                      (isRevealed || isSelectedGutterLine) && "bg-primary/20 text-primary font-medium",
                      isActiveCaretLine && "text-foreground/85"
                    )}
                  >
                    {lineNum}
                  </button>

                  {/* Column 2: Syntax-highlighted line */}
                  <div
                    ref={(el) => {
                      if (el) lineRefs.current.set(lineNum, el)
                      else lineRefs.current.delete(lineNum)
                    }}
                    data-line={lineNum}
                    style={{ gridColumn: 2, gridRow: lineNum }}
                    className={cn(
                      "min-h-[20px] pl-3 pr-4 text-foreground/95",
                      wordWrap ? "whitespace-pre-wrap break-words" : "whitespace-pre",
                      editable && "pointer-events-none select-none",
                      rowBg
                    )}
                    dangerouslySetInnerHTML={{ __html: lineHtml || "\u00A0" }}
                  />
                </Fragment>
              )
            })}

            {/* Always-active transparent textarea overlay spanning Column 2 across all rows */}
            {editable && (
              <textarea
                ref={textareaRef}
                aria-label={`Edit ${relativePath}`}
                value={draft}
                spellCheck={false}
                autoCapitalize="off"
                autoComplete="off"
                autoCorrect="off"
                wrap={wordWrap ? "soft" : "off"}
                onFocus={(e) => {
                  setEditorFocused(true)
                  syncCaretLine(e.currentTarget)
                }}
                onBlur={() => setEditorFocused(false)}
                onClick={(e) => syncCaretLine(e.currentTarget)}
                onKeyUp={(e) => syncCaretLine(e.currentTarget)}
                onSelect={(e) => syncCaretLine(e.currentTarget)}
                onKeyDown={handleTextareaKeyDown}
                onChange={(e) => {
                  emitChange(e.target.value)
                  syncCaretLine(e.currentTarget)
                }}
                style={{
                  gridColumn: 2,
                  gridRow: `1 / ${visibleCount + 1}`,
                }}
                className={cn(
                  "inflo-editor-textarea z-10 m-0 h-full w-full resize-none overflow-hidden border-0 bg-transparent pl-3 pr-4 py-0 font-mono text-[12px] leading-[20px] outline-none",
                  wordWrap ? "whitespace-pre-wrap break-words" : "whitespace-pre"
                )}
              />
            )}
          </div>
        </div>

        {hasMoreLines && (
          <div className="sticky left-0 flex items-center justify-between gap-2 px-3 py-2 border-t border-border/60 bg-background/95 text-2xs">
            <span className="text-muted-foreground tabular-nums">
              Showing {visibleCount.toLocaleString()} of {totalLines.toLocaleString()} lines
            </span>
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={() => setVisibleLineCap((c) => c + READONLY_LOAD_MORE_STEP)}
                className="px-2 py-0.5 rounded border border-border bg-background hover:bg-accent text-foreground transition-colors"
              >
                +{Math.min(READONLY_LOAD_MORE_STEP, totalLines - visibleCount).toLocaleString()} lines
              </button>
              <button
                type="button"
                onClick={() => setVisibleLineCap(totalLines)}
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
