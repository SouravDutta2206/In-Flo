"use client"
import { isPreviewError, readBoundedDocument } from "../runtime/preview-utils"

import { useEffect, useId, useMemo, useRef, useState } from "react"
import { ArrowDown, ArrowUp, ArrowUpDown, Database, Table2, View } from "lucide-react"
import { highlightCodeToHtml } from "@/components/files/prism-highlighter"
import { formatFileSize } from "@/features/workspace/explorer/explorer-model"
import {
  ViewerEmpty,
  ViewerError,
  ViewerLoading,
  ViewerNotice,
  ViewerSearchInput,
  ViewerSubheader,
} from "@/features/workspace/preview/viewer-chrome"
import { cn } from "@/lib/utils"
import type {
  SqliteQueryResult,
  SqliteTable,
  SqliteWorkerRequest,
  SqliteWorkerResponse,
} from "../runtime/sqlite-preview.worker"

const SQLITE_PAGE_SIZE = 100

const SQLITE_SIZE_LIMIT = 50 * 1024 * 1024
const buttonClass =
  "rounded border border-border/70 px-2.5 py-1 text-xs hover:bg-accent hover:text-foreground disabled:opacity-40"
const headerCellClass = "border-b border-border/70 px-3 py-2 text-left font-medium whitespace-nowrap"
const bodyCellClass = "border-b border-border/50 px-3 py-1.5"
const valueBadgeClass = "rounded bg-muted px-1.5 py-0.5 text-2xs text-muted-foreground"

interface SqliteFileViewerProps {
  src: string
  name: string
  size?: number
  downloadUrl?: string
}

type PreviewState =
  | { type: "loading" }
  | { type: "large" }
  | { type: "error"; message: string }
  | { type: "ready"; worker: Worker; tables: SqliteTable[] }

export function SqliteFileViewer(props: SqliteFileViewerProps) {
  return <SqlitePreview key={JSON.stringify([props.src, props.size])} {...props} />
}

function SqlitePreview({ src, name, size, downloadUrl }: SqliteFileViewerProps) {
  const [allowLarge, setAllowLarge] = useState(false)
  const [state, setState] = useState<PreviewState>({ type: "loading" })
  const exceedsLimit = !allowLarge && size !== undefined && size > SQLITE_SIZE_LIMIT

  useEffect(() => {
    if (exceedsLimit) return
    const controller = new AbortController()
    let worker: Worker | undefined
    const watchdog = window.setTimeout(() => {
      controller.abort()
      worker?.terminate()
      setState({ type: "error", message: "Opening this database took too long." })
    }, 30000)

    async function openDatabase() {
      const bytes = await readBoundedDocument(
        src,
        controller.signal,
        allowLarge ? 256 * 1024 * 1024 : SQLITE_SIZE_LIMIT
      )
      if (controller.signal.aborted) return
      const instance = new Worker(new URL("../runtime/sqlite-preview.worker.ts", import.meta.url))
      worker = instance
      instance.onmessage = ({ data }: MessageEvent<SqliteWorkerResponse>) => {
        if (controller.signal.aborted || data.id !== "open") return
        window.clearTimeout(watchdog)
        if (data.type === "opened") setState({ type: "ready", worker: instance, tables: data.tables })
        if (data.type === "error") setState({ type: "error", message: data.message })
      }
      instance.onerror = () => {
        window.clearTimeout(watchdog)
        if (!controller.signal.aborted)
          setState({ type: "error", message: "The database preview worker failed." })
      }
      instance.postMessage({ id: "open", type: "open", bytes } satisfies SqliteWorkerRequest, [bytes])
    }

    void openDatabase().catch((error: unknown) => {
      window.clearTimeout(watchdog)
      if (isPreviewError(error) && error.code === "document-too-large" && !controller.signal.aborted) {
        setState(
          allowLarge
            ? { type: "error", message: "Database exceeds the 256 MiB preview limit." }
            : { type: "large" }
        )
        return
      }
      if (!controller.signal.aborted) {
        setState({
          type: "error",
          message: error instanceof Error ? error.message : "Could not load the database.",
        })
      }
    })

    return () => {
      window.clearTimeout(watchdog)
      controller.abort()
      worker?.terminate()
    }
  }, [allowLarge, exceedsLimit, src])

  if (exceedsLimit || state.type === "large") {
    return (
      <ViewerError
        title="Large SQLite database"
        message={`This database exceeds the ${formatFileSize(SQLITE_SIZE_LIMIT)} preview limit.`}
        downloadUrl={downloadUrl}
        fileName={name}
        action={
          <button
            type="button"
            className={buttonClass}
            onClick={() => {
              setState({ type: "loading" })
              setAllowLarge(true)
            }}
          >
            Load anyway
          </button>
        }
      />
    )
  }

  if (state.type === "loading") return <ViewerLoading label="Opening SQLite database…" />
  if (state.type === "error") {
    return (
      <ViewerError
        title="Unable to preview this database"
        message={state.message}
        downloadUrl={downloadUrl}
        fileName={name}
      />
    )
  }

  return <SqliteBrowser worker={state.worker} tables={state.tables} />
}

function SqliteBrowser({ worker, tables }: { worker: Worker; tables: SqliteTable[] }) {
  const [selected, setSelected] = useState(tables[0]?.name)
  const table = tables.find(({ name }) => name === selected)

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-background [container-type:inline-size]">
      <ViewerNotice>Read-only SQLite snapshot</ViewerNotice>
      {table ? (
        <div className="flex min-h-0 flex-1 flex-col [@container_(min-width:640px)]:flex-row">
          <div className="shrink-0 border-b border-border/60 p-2 [@container_(min-width:640px)]:hidden">
            <select
              aria-label="Table or view"
              value={selected}
              onChange={(event) => setSelected(event.target.value)}
              className="w-full truncate rounded border border-border/70 bg-background px-2 py-1 text-xs"
            >
              {tables.map(({ name, type, rowCount }) => (
                <option key={name} value={name}>
                  {name} ({type}
                  {rowCount !== null && `, ${rowCount.toLocaleString()} rows`})
                </option>
              ))}
            </select>
          </div>
          <nav
            aria-label="SQLite tables and views"
            className="hidden w-44 shrink-0 flex-col overflow-auto border-r border-border/60 bg-muted/20 p-1.5 [@container_(min-width:640px)]:flex"
          >
            {tables.map(({ name, type, rowCount }) => {
              const Icon = type === "view" ? View : Table2
              return (
                <button
                  key={name}
                  type="button"
                  aria-pressed={selected === name}
                  onClick={() => setSelected(name)}
                  title={`${name} (${type})`}
                  className={cn(
                    "flex min-w-0 items-center gap-1.5 rounded px-2 py-1.5 text-left text-xs hover:bg-accent",
                    selected === name && "bg-accent text-accent-foreground"
                  )}
                >
                  <Icon aria-hidden="true" className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                  <span className="flex-1 truncate">{name}</span>
                  <span className="text-2xs tabular-nums text-muted-foreground">
                    {rowCount?.toLocaleString() ?? "—"}
                  </span>
                </button>
              )
            })}
          </nav>
          <SqliteTablePreview key={table.name} worker={worker} table={table} />
        </div>
      ) : (
        <ViewerEmpty title="No tables or views found" />
      )}
    </div>
  )
}

type Sort = { column: string; dir: "asc" | "desc" }
type TableRequest = Omit<Extract<SqliteWorkerRequest, { type: "query" }>, "id">
type TableResponse = Extract<SqliteWorkerResponse, { type: "rows" | "error" }>

function SqliteTablePreview({ worker, table }: { worker: Worker; table: SqliteTable }) {
  const [tab, setTab] = useState<"Data" | "Schema">("Data")
  const [search, setSearch] = useState("")
  const [page, setPage] = useState(0)
  const [sort, setSort] = useState<Sort>()
  const [reply, setReply] = useState<{ request: TableRequest; response: TableResponse }>()
  const requestPrefix = useId()
  const requestSequence = useRef(0)
  const request = useMemo<TableRequest>(
    () => ({ type: "query", table: table.name, page, search, sortColumn: sort?.column, sortDir: sort?.dir }),
    [table.name, page, search, sort]
  )

  useEffect(() => {
    const id = `${requestPrefix}-${++requestSequence.current}`
    function handleMessage({ data }: MessageEvent<SqliteWorkerResponse>) {
      if (data.id === id && (data.type === "rows" || data.type === "error")) {
        setReply({ request, response: data })
      }
    }
    worker.addEventListener("message", handleMessage)
    const timer = window.setTimeout(() => worker.postMessage({ ...request, id }), request.search ? 150 : 0)

    return () => {
      window.clearTimeout(timer)
      worker.removeEventListener("message", handleMessage)
    }
  }, [request, requestPrefix, worker])

  const result = reply?.response.type === "rows" ? reply.response.result : undefined
  const displayedRequest = reply?.request ?? request
  const busy = reply?.request !== request
  const rowCount = result?.total ?? table.rowCount

  function changeSort(column: string) {
    setSort((previous) => ({
      column,
      dir: previous?.column === column && previous.dir === "asc" ? "desc" : "asc",
    }))
    setPage(0)
  }

  return (
    <section className="flex min-h-0 min-w-0 flex-1 flex-col" aria-label={table.name}>
      <ViewerSubheader
        left={
          <>
            <Database aria-hidden="true" className="h-3.5 w-3.5 shrink-0" />
            <span className="truncate font-medium text-foreground" title={table.name}>
              {table.name}
            </span>
            {rowCount !== null && (
              <span className="shrink-0 tabular-nums">
                {rowCount.toLocaleString()}
                {result && table.rowCount !== null && result.total !== table.rowCount
                  ? ` of ${table.rowCount.toLocaleString()}`
                  : ""}{" "}
                {rowCount === 1 ? "row" : "rows"}
              </span>
            )}
          </>
        }
        right={
          <>
            <div
              role="group"
              aria-label="Table display"
              className="flex rounded border border-border/70 p-0.5"
            >
              {(["Data", "Schema"] as const).map((label) => (
                <button
                  key={label}
                  type="button"
                  aria-pressed={tab === label}
                  onClick={() => setTab(label)}
                  className={cn(
                    "rounded-sm px-2 py-0.5 hover:text-foreground",
                    tab === label && "bg-accent text-foreground"
                  )}
                >
                  {label}
                </button>
              ))}
            </div>
            {tab === "Data" && (
              <ViewerSearchInput
                className="w-32 sm:w-44"
                value={search}
                placeholder="Search rows…"
                onChange={(value) => {
                  setSearch(value)
                  setPage(0)
                }}
              />
            )}
          </>
        }
      />
      {result ? (
        tab === "Data" ? (
          <SqliteData
            name={table.name}
            result={result}
            busy={busy}
            page={displayedRequest.page}
            sort={
              displayedRequest.sortColumn == null
                ? undefined
                : { column: displayedRequest.sortColumn, dir: displayedRequest.sortDir ?? "asc" }
            }
            onSort={changeSort}
            onPage={setPage}
          />
        ) : (
          <SqliteSchema table={table} columns={result.columns} />
        )
      ) : !busy && reply?.response.type === "error" ? (
        <ViewerError title="Unable to read this table or view" message={reply.response.message} />
      ) : (
        <ViewerLoading label="Reading table…" />
      )}
    </section>
  )
}

function SqliteData({
  name,
  result,
  busy,
  page,
  sort,
  onSort,
  onPage,
}: {
  name: string
  result: SqliteQueryResult
  busy: boolean
  page: number
  sort?: Sort
  onSort: (column: string) => void
  onPage: (page: number) => void
}) {
  const pageCount = Math.max(1, Math.ceil(result.total / SQLITE_PAGE_SIZE))

  return (
    <div aria-busy={busy} className="flex min-h-0 flex-1 flex-col">
      <div className="min-h-0 flex-1 overflow-auto">
        <table aria-label={`${name} data`} className="w-full border-separate border-spacing-0 text-xs">
          <thead className="sticky top-0 z-10 bg-muted">
            <tr>
              {result.columns.map(({ name }) => {
                const direction = sort?.column === name ? sort.dir : undefined
                const Icon = direction === "asc" ? ArrowUp : direction === "desc" ? ArrowDown : ArrowUpDown
                return (
                  <th
                    key={name}
                    scope="col"
                    aria-sort={
                      direction === "asc" ? "ascending" : direction === "desc" ? "descending" : undefined
                    }
                    className={headerCellClass}
                  >
                    <button
                      type="button"
                      onClick={() => onSort(name)}
                      className="flex items-center gap-1.5 hover:text-primary"
                    >
                      {name}
                      <Icon
                        aria-hidden="true"
                        className={cn(
                          "h-3 w-3 shrink-0",
                          direction ? "text-primary" : "text-muted-foreground"
                        )}
                      />
                    </button>
                  </th>
                )
              })}
            </tr>
          </thead>
          <tbody>
            {result.rows.map((row, index) => (
              <tr key={page * SQLITE_PAGE_SIZE + index} className="even:bg-muted/20 hover:bg-accent/40">
                {row.map((value, column) => (
                  <td
                    key={column}
                    className={cn(bodyCellClass, "max-w-80 truncate whitespace-nowrap font-mono")}
                  >
                    {value === null ? (
                      <span className={valueBadgeClass}>NULL</span>
                    ) : typeof value === "object" ? (
                      <span className={valueBadgeClass}>{value.blob}</span>
                    ) : (
                      value
                    )}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
        {result.rows.length === 0 && (
          <p className="p-5 text-center text-xs text-muted-foreground">No rows to display.</p>
        )}
      </div>
      <div className="flex shrink-0 items-center justify-between gap-2 border-t border-border/60 px-3 py-1.5 text-xs text-muted-foreground">
        <span className="tabular-nums">
          Page {page + 1} of {pageCount}
        </span>
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            className={buttonClass}
            onClick={() => onPage(page - 1)}
            disabled={busy || page === 0}
          >
            Prev
          </button>
          <button
            type="button"
            className={buttonClass}
            onClick={() => onPage(page + 1)}
            disabled={busy || page + 1 >= pageCount}
          >
            Next
          </button>
        </div>
      </div>
    </div>
  )
}

function SqliteSchema({ table, columns }: { table: SqliteTable; columns: SqliteQueryResult["columns"] }) {
  const ddl = useMemo(() => highlightCodeToHtml(table.sql, "sql"), [table.sql])
  return (
    <div className="min-h-0 flex-1 space-y-4 overflow-auto p-3">
      <div className="overflow-auto rounded border border-border/70">
        <table aria-label={`${table.name} columns`} className="w-full border-collapse text-xs">
          <thead className="bg-muted">
            <tr>
              {["Name", "Type", "Not Null", "Default", "Primary Key"].map((label) => (
                <th key={label} scope="col" className={headerCellClass}>
                  {label}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {columns.map((column) => (
              <tr key={column.name} className="even:bg-muted/20">
                <td className={cn(bodyCellClass, "font-mono")}>{column.name}</td>
                <td className={cn(bodyCellClass, "font-mono")}>{column.type || "—"}</td>
                <td className={bodyCellClass}>{column.notNull ? "Yes" : "No"}</td>
                <td className={cn(bodyCellClass, "font-mono")}>{column.defaultValue ?? "—"}</td>
                <td className={bodyCellClass}>{column.primaryKey || "—"}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {table.sql && (
        <pre className="inflo-code-view overflow-auto rounded border border-border/70 bg-muted/30 p-3 text-xs leading-relaxed">
          <code dangerouslySetInnerHTML={{ __html: ddl }} />
        </pre>
      )}
    </div>
  )
}

export default SqliteFileViewer
