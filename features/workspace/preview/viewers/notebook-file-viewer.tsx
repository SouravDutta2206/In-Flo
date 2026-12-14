"use client"

import { lazy, Suspense, useMemo, useState, type ComponentProps } from "react"
import ReactMarkdown from "react-markdown"
import remarkGfm from "remark-gfm"
import remarkMath from "remark-math"
import rehypeKatex from "rehype-katex"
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
import { object, text, type Data, type NotebookCell } from "../runtime/text-parsers"
export { parseNotebookJson } from "../runtime/text-parsers"
const CELL_PAGE_SIZE = 30
const CELL_TYPES = ["code", "markdown", "raw"] as const
const IMAGE_TYPES = ["image/png", "image/jpeg", "image/gif", "image/svg+xml"] as const
const MarkdownPre = /* @__PURE__ */ lazy(() =>
  import("@/components/files/code-block").then((module) => ({
    default: module.MarkdownPre,
  }))
)
const HighlightedCode = /* @__PURE__ */ lazy(async () => {
  const { highlightCodeToHtml } = await import("@/components/files/prism-highlighter")
  return {
    default: function HighlightedCode({ source, language }: { source: string; language: string }) {
      const html = useMemo(() => highlightCodeToHtml(source, language), [source, language])
      return <code dangerouslySetInnerHTML={{ __html: html }} />
    },
  }
})
const MARKDOWN_COMPONENTS = {
  pre: function NotebookPre({ children }: ComponentProps<"pre">) {
    return (
      <Suspense fallback={<pre>{children}</pre>}>
        <MarkdownPre>{children}</MarkdownPre>
      </Suspense>
    )
  },
}
const ANSI_ESCAPE =
  /\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\u001b\[[0-?]*[ -/]*[@-~]|\u009b[0-?]*[ -/]*[@-~]/g
const OUTPUT_CLASS = "overflow-auto whitespace-pre-wrap break-words px-3 py-2 font-mono text-xs"

function renderMimeBundle(data: Data) {
  for (const type of IMAGE_TYPES) {
    const value = text(data[type]).trim()
    if (!value) continue
    const base64 = value.replace(/\s/g, "")
    let src: string
    if (type === "image/svg+xml" && value.startsWith("<")) {
      src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(value)}`
    } else if (/^[A-Za-z0-9+/]+={0,2}$/.test(base64)) {
      src = `data:${type};base64,${base64}`
    } else {
      continue
    }
    return (
      <img
        src={src}
        alt="Saved notebook output"
        className="m-3 max-h-[32rem] max-w-[calc(100%-1.5rem)] object-contain"
      />
    )
  }

  const html = text(data["text/html"])
  if (html) {
    const srcDoc = `<!doctype html><html><head><meta charset="utf-8"><meta name="color-scheme" content="light dark"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:"><style>body{font:13px system-ui;margin:12px}table{border-collapse:collapse}td,th{border:1px solid GrayText;padding:4px 8px}</style></head><body>${html}</body></html>`
    return (
      <iframe
        loading="lazy"
        title="Saved notebook HTML output"
        sandbox=""
        srcDoc={srcDoc}
        className="h-60 w-full border-0"
      />
    )
  }
  const plainText = text(data["text/plain"])
  if (plainText) return <pre className={OUTPUT_CLASS}>{plainText}</pre>
  if ("application/json" in data) {
    return <pre className={OUTPUT_CLASS}>{JSON.stringify(data["application/json"], null, 2)}</pre>
  }
  return <p className="px-3 py-2 text-xs text-muted-foreground">Unsupported saved output</p>
}

function NotebookOutput({ output }: { output: Data }) {
  switch (output.output_type) {
    case "stream":
      return (
        <pre className={cn(OUTPUT_CLASS, output.name === "stderr" && "bg-destructive/5 text-destructive")}>
          {text(output.text).replace(ANSI_ESCAPE, "")}
        </pre>
      )
    case "display_data":
    case "execute_result":
      return renderMimeBundle(object(output.data))
    case "error": {
      const description = [text(output.ename), text(output.evalue)].filter(Boolean).join(": ")
      const traceback = Array.isArray(output.traceback)
        ? output.traceback.filter((line) => typeof line === "string").join("\n")
        : text(output.traceback)
      return (
        <div className={cn(OUTPUT_CLASS, "bg-destructive/5 text-destructive")}>
          {description && <p className="font-semibold">{description}</p>}
          {traceback && (
            <pre className="whitespace-pre-wrap break-words">{traceback.replace(ANSI_ESCAPE, "")}</pre>
          )}
        </div>
      )
    }
    default:
      return null
  }
}

function Cell({ cell, language, index }: { cell: NotebookCell; language: string; index: number }) {
  return (
    <section
      className="overflow-hidden rounded-lg border border-border/70"
      aria-label={`Cell ${index + 1}, ${cell.type}`}
    >
      {cell.type === "markdown" ? (
        <div className="prose prose-sm max-w-none px-4 py-3 dark:prose-invert prose-pre:bg-transparent prose-pre:p-0">
          <ReactMarkdown
            remarkPlugins={[remarkGfm, remarkMath]}
            rehypePlugins={[rehypeKatex]}
            components={MARKDOWN_COMPONENTS}
          >
            {cell.source}
          </ReactMarkdown>
        </div>
      ) : cell.type === "raw" ? (
        <pre className={OUTPUT_CLASS}>{cell.source}</pre>
      ) : (
        <>
          <div className="flex items-start bg-secondary/50 dark:bg-code">
            <span
              title={cell.executionCount === null ? "Unexecuted cell" : `Execution ${cell.executionCount}`}
              className="ml-2 mt-2 shrink-0 rounded bg-muted px-1.5 py-0.5 font-mono text-xs text-muted-foreground"
            >
              [{cell.executionCount ?? " "}]
            </span>
            <pre className="inflo-code-view min-w-0 flex-1 overflow-x-auto">
              <Suspense fallback={<code>{cell.source}</code>}>
                <HighlightedCode source={cell.source} language={language} />
              </Suspense>
            </pre>
          </div>
          {cell.outputs.length > 0 && (
            <div className="divide-y divide-border/60 border-t border-border/70">
              {cell.outputs.map((output, outIdx) => (
                <NotebookOutput key={outIdx} output={output} />
              ))}
            </div>
          )}
        </>
      )}
    </section>
  )
}

export function NotebookFileViewer({
  name,
  content,
  truncated,
}: {
  name: string
  content: string
  size?: number
  truncated?: boolean
}) {
  const [query, setQuery] = useState("")
  const [filter, setFilter] = useState("all")
  const [visible, setVisible] = useState(CELL_PAGE_SIZE)
  const parsed = useParsedFile("ipynb", truncated ? "" : content)
  const cells = useMemo(() => {
    const term = query.trim().toLowerCase()
    return (parsed.value?.cells ?? [])
      .map((cell, index) => ({ cell, index }))
      .filter(
        ({ cell }) => (filter === "all" || cell.type === filter) && cell.source.toLowerCase().includes(term)
      )
  }, [parsed, query, filter])

  if (truncated)
    return (
      <ViewerNotice>
        This notebook exceeds the 8 MiB preview limit. Download it to view the complete notebook.
      </ViewerNotice>
    )
  if (!parsed.value && !parsed.error) return <ViewerLoading />
  const notebook = parsed.value
  return (
    <div className="flex h-full min-h-0 flex-1 flex-col bg-background">
      <ViewerNotice>Saved outputs only — notebook code is never executed.</ViewerNotice>
      {truncated && <ViewerNotice>This preview contains only part of the file.</ViewerNotice>}
      {notebook ? (
        <>
          <ViewerSubheader
            left={
              <>
                <span className="truncate font-medium text-foreground" title={name}>
                  {name}
                </span>
                <span className="shrink-0">
                  {notebook.cells.length} {notebook.cells.length === 1 ? "cell" : "cells"}
                </span>
                {(notebook.kernel || notebook.language) && (
                  <span className="truncate">
                    {[notebook.kernel, notebook.language].filter(Boolean).join(" · ")}
                  </span>
                )}
              </>
            }
            right={
              <>
                <select
                  aria-label="Filter cell type"
                  value={filter}
                  onChange={(event) => {
                    setFilter(event.target.value)
                    setVisible(CELL_PAGE_SIZE)
                  }}
                  className="h-6 rounded border border-border/60 bg-background px-1.5 text-xs text-foreground"
                >
                  <option value="all">All cells</option>
                  {CELL_TYPES.map((type) => (
                    <option key={type} value={type}>
                      {type[0].toUpperCase() + type.slice(1)}
                    </option>
                  ))}
                </select>
                <ViewerSearchInput
                  value={query}
                  onChange={(value) => {
                    setQuery(value)
                    setVisible(CELL_PAGE_SIZE)
                  }}
                  placeholder="Search cells…"
                />
              </>
            }
          />
          {cells.length === 0 ? (
            <ViewerEmpty title={notebook.cells.length ? "No matching cells" : "This notebook is empty"} />
          ) : (
            <div className="min-h-0 flex-1 overflow-auto">
              <div className="mx-auto max-w-4xl space-y-3 p-3">
                {cells.slice(0, visible).map(({ cell, index }) => (
                  <Cell key={index} cell={cell} language={notebook.language} index={index} />
                ))}
                {visible < cells.length && (
                  <button
                    type="button"
                    onClick={() => setVisible((value) => value + CELL_PAGE_SIZE)}
                    className="rounded-md border border-border bg-background px-3 py-1.5 text-xs hover:bg-accent"
                  >
                    Show more cells
                  </button>
                )}
              </div>
            </div>
          )}
        </>
      ) : (
        <ViewerError message={parsed.error ?? "Invalid notebook."} />
      )}
    </div>
  )
}

export default NotebookFileViewer
