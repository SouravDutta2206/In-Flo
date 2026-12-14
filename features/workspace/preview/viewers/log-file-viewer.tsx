"use client"

import { useDeferredValue, useMemo, useState } from "react"
import { WrapText } from "lucide-react"
import {
  useParsedFile,
  ViewerEmpty,
  ViewerError,
  ViewerLoading,
  ViewerNotice,
  ViewerSearchInput,
  ViewerSubheader,
} from "@/features/workspace/preview/viewer-chrome"
import { cn } from "@/lib/utils"
import { parseLogLines, type LogSeverity } from "../runtime/text-parsers"

type LogFileViewerProps = { name: string; content: string; truncated?: boolean }

const emptyLog = parseLogLines("")
const INITIAL_ROW_CAP = 300
const LOAD_MORE_STEP = 500
const SEVERITY_STYLE: Record<LogSeverity, { label: string; row: string; badge: string }> = {
  error: {
    label: "Error",
    row: "bg-red-500/[0.07]",
    badge: "bg-red-500/15 text-red-800 dark:text-red-300",
  },
  warn: {
    label: "Warn",
    row: "bg-amber-500/[0.08]",
    badge: "bg-amber-500/15 text-amber-900 dark:text-amber-300",
  },
  info: {
    label: "Info",
    row: "bg-sky-500/5",
    badge: "bg-sky-500/15 text-sky-800 dark:text-sky-300",
  },
  debug: {
    label: "Debug",
    row: "bg-violet-500/5",
    badge: "bg-violet-500/15 text-violet-800 dark:text-violet-300",
  },
  other: {
    label: "Other",
    row: "bg-background",
    badge: "bg-muted text-muted-foreground",
  },
}

function HighlightedLine({ text, matcher }: { text: string; matcher: RegExp | null }) {
  if (!matcher) return text
  return text.split(matcher).map((part, index) =>
    index % 2 === 1 ? (
      <mark key={index} className="rounded-sm bg-yellow-400/40 text-inherit dark:bg-yellow-400/25">
        {part}
      </mark>
    ) : (
      part
    )
  )
}

function LogDocument({ content, truncated }: Omit<LogFileViewerProps, "name">) {
  const [query, setQuery] = useState("")
  const [severity, setSeverity] = useState<LogSeverity | null>(null)
  const [wrapped, setWrapped] = useState(false)
  const [rowCap, setRowCap] = useState(INITIAL_ROW_CAP)
  const search = useDeferredValue(query.trim())
  const matcher = useMemo(
    () => (search ? new RegExp(`(${search.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")})`, "i") : null),
    [search]
  )
  const { value, error } = useParsedFile("log", content)
  const { lines, counts } = value ?? emptyLog
  const filtered = useMemo(
    () =>
      severity || matcher
        ? lines.filter(
            (line) => (!severity || line.severity === severity) && (!matcher || matcher.test(line.text))
          )
        : lines,
    [lines, matcher, severity]
  )
  const visible = filtered.slice(0, rowCap)
  const filters = [null, ...(Object.keys(SEVERITY_STYLE) as LogSeverity[])]

  if (error) return <ViewerError message={error} />
  if (!value) return <ViewerLoading />
  return (
    <>
      {truncated && <ViewerNotice>Preview truncated. Only the available lines are shown.</ViewerNotice>}
      <ViewerSubheader
        left={
          <ViewerSearchInput
            value={query}
            onChange={(value) => {
              setQuery(value)
              setRowCap(INITIAL_ROW_CAP)
            }}
            placeholder="Search log lines…"
          />
        }
        right={
          <button
            type="button"
            aria-pressed={wrapped}
            onClick={() => setWrapped((previous) => !previous)}
            className="inline-flex items-center gap-1.5 rounded-md px-2 py-1 hover:bg-accent hover:text-foreground aria-pressed:bg-accent aria-pressed:text-foreground"
          >
            <WrapText className="h-3.5 w-3.5" /> Wrap lines
          </button>
        }
      />
      <div
        role="group"
        aria-label="Log severity"
        className="flex shrink-0 flex-wrap gap-1.5 border-b border-border/60 px-3 py-1.5 text-2xs"
      >
        {filters.map((filter) => (
          <button
            key={filter ?? "all"}
            type="button"
            aria-pressed={severity === filter}
            onClick={() => {
              setSeverity(filter)
              setRowCap(INITIAL_ROW_CAP)
            }}
            className="inline-flex items-center gap-1.5 rounded-full border border-border/60 bg-muted/40 px-2 py-0.5 text-muted-foreground hover:border-border hover:text-foreground aria-pressed:border-foreground/40 aria-pressed:bg-accent aria-pressed:text-foreground"
          >
            {filter ? SEVERITY_STYLE[filter].label : "All"}
            <span className="font-mono tabular-nums">
              {(filter ? counts[filter] : lines.length).toLocaleString()}
            </span>
          </button>
        ))}
      </div>
      {visible.length ? (
        <div className="min-h-0 flex-1 overflow-auto">
          <table
            aria-label="Log lines"
            className={cn(
              "w-full border-collapse font-mono text-xs",
              wrapped ? "table-fixed" : "w-max min-w-full"
            )}
          >
            <thead className="sr-only">
              <tr>
                <th scope="col">Line</th>
                <th scope="col">Severity</th>
                <th scope="col">Text</th>
              </tr>
            </thead>
            <tbody>
              {visible.map(({ line, text, severity: level }) => {
                const style = SEVERITY_STYLE[level]
                return (
                  <tr key={line} className={cn("border-b border-border/30 align-top", style.row)}>
                    <th
                      scope="row"
                      className="w-16 select-none px-2 py-1.5 text-right font-normal tabular-nums text-muted-foreground"
                    >
                      {line}
                    </th>
                    <td className="w-16 px-1.5 py-1.5">
                      <span
                        className={cn(
                          "inline-block rounded px-1.5 text-2xs font-medium leading-4",
                          style.badge
                        )}
                      >
                        {style.label}
                      </span>
                    </td>
                    <td
                      className={cn(
                        "px-2 py-1.5",
                        wrapped ? "whitespace-pre-wrap break-words" : "whitespace-pre"
                      )}
                    >
                      <HighlightedLine text={text} matcher={matcher} />
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
          {visible.length < filtered.length && (
            <div className="flex flex-wrap items-center gap-2 px-3 py-2 text-xs">
              <button
                type="button"
                onClick={() => setRowCap((previous) => previous + LOAD_MORE_STEP)}
                className="rounded-md border border-border/60 bg-muted/40 px-2 py-1 hover:bg-accent"
              >
                Show more lines
              </button>
              <span className="text-muted-foreground">
                {visible.length.toLocaleString()} of {filtered.length.toLocaleString()} lines shown
              </span>
            </div>
          )}
        </div>
      ) : (
        <ViewerEmpty title={lines.length ? "No matching log lines" : "Empty log file"} />
      )}
    </>
  )
}

export function LogFileViewer({ name, content, truncated = false }: LogFileViewerProps) {
  return (
    <div
      role="region"
      aria-label={`${name} preview`}
      className="flex min-h-0 flex-1 flex-col overflow-hidden bg-background"
    >
      <LogDocument key={name} content={content} truncated={truncated} />
    </div>
  )
}

export default LogFileViewer
