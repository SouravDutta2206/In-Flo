import initSqlJs, { type Database, type SqlJsStatic } from "sql.js"

export const SQLITE_PAGE_SIZE = 100

interface TableRowsOptions {
  table: string
  columns: string[]
  search?: string
  sortColumn?: string | null
  sortDir?: "asc" | "desc"
  limit: number
  offset: number
}

export function quoteSqlIdentifier(name: string): string {
  return `"${name.replaceAll('"', '""')}"`
}

function buildTableRowsFilter(columns: string[], search?: string): { where: string; params: string[] } {
  const term = search?.trim()
  if (!term || !columns.length) return { where: "", params: [] }

  const pattern = `%${term.replace(/[\\%_]/g, "\\$&")}%`
  const predicates = columns.map((name) => {
    const column = `src.${quoteSqlIdentifier(name)}`
    return `(typeof(${column}) <> 'blob' AND CAST(${column} AS TEXT) LIKE ? ESCAPE '\\')`
  })
  return { where: ` WHERE ${predicates.join(" OR ")}`, params: columns.map(() => pattern) }
}

function normalizePageValue(value: number): number {
  return Number.isSafeInteger(value) && value >= 0 ? value : 0
}

export function buildTableRowsQuery(opts: TableRowsOptions): { sql: string; params: string[] } {
  const { table, columns, search, sortColumn, sortDir, limit, offset } = opts
  const { where, params } = buildTableRowsFilter(columns, search)
  const projection = columns.map((name) => {
    const identifier = quoteSqlIdentifier(name)
    const column = `src.${identifier}`
    // Keep the short summary in SQLite's BLOB type so identical text cells remain distinguishable.
    return `CASE WHEN typeof(${column}) = 'blob' THEN CAST('[blob: ' || length(${column}) || ' bytes]' AS BLOB) WHEN typeof(${column}) = 'integer' AND ${column} NOT BETWEEN -9007199254740991 AND 9007199254740991 THEN CAST(${column} AS TEXT) WHEN typeof(${column}) = 'text' AND length(${column}) > 4096 THEN substr(${column},1,4096) || ' … [shortened]' ELSE ${column} END AS ${identifier}`
  })
  const orderBy =
    sortColumn != null && columns.includes(sortColumn)
      ? ` ORDER BY src.${quoteSqlIdentifier(sortColumn)} ${sortDir === "desc" ? "DESC" : "ASC"}`
      : ""

  return {
    sql: `SELECT ${projection.join(", ") || "src.*"} FROM main.${quoteSqlIdentifier(table)} AS src${where}${orderBy} LIMIT ? OFFSET ?`,
    params: [...params, String(normalizePageValue(limit)), String(normalizePageValue(offset))],
  }
}

export interface SqliteTable {
  name: string
  type: "table" | "view"
  sql: string
  rowCount: number | null
}

interface SqliteColumn {
  name: string
  type: string
  notNull: boolean
  defaultValue: string | null
  primaryKey: number
}

type SqliteCell = string | number | null | { blob: string }

export interface SqliteQueryResult {
  columns: SqliteColumn[]
  rows: SqliteCell[][]
  total: number
}

export type SqliteWorkerRequest = { id: string } & (
  | { type: "open"; bytes: ArrayBuffer }
  | {
      type: "query"
      table: string
      page: number
      search?: string
      sortColumn?: string
      sortDir?: "asc" | "desc"
    }
  | { type: "close" }
)

export type SqliteWorkerResponse = { id: string } & (
  | { type: "opened"; tables: SqliteTable[] }
  | { type: "rows"; result: SqliteQueryResult }
  | { type: "closed" }
  | { type: "error"; message: string }
)

const decoder = new TextDecoder()
let sqlite: Promise<SqlJsStatic> | undefined
let database: Database | undefined
let tables: SqliteTable[] = []
let pending = Promise.resolve()

function closeDatabase() {
  database?.close()
  database = undefined
  tables = []
}

function listTables(db: Database): SqliteTable[] {
  const entries = db.exec(`
    SELECT name, type, sql
    FROM main.sqlite_schema
    WHERE type IN ('table', 'view') AND name NOT GLOB 'sqlite_*'
    ORDER BY type, name COLLATE NOCASE
  `)[0]?.values

  return (entries ?? []).map(([name, type, ddl]) => {
    const table = String(name)
    let rowCount: number | null = null
    try {
      if (type === "table" && entries && entries.length <= 32)
        rowCount = Number(db.exec(`SELECT COUNT(*) FROM main.${quoteSqlIdentifier(table)}`)[0].values[0][0])
    } catch {
      // A view can depend on a missing table or an unavailable SQLite extension.
    }
    return { name: table, type: type === "view" ? "view" : "table", sql: String(ddl ?? ""), rowCount }
  })
}

function queryTable(
  db: Database,
  request: Extract<SqliteWorkerRequest, { type: "query" }>
): SqliteQueryResult {
  const table = tables.find(({ name }) => name === request.table)
  if (!table) throw new Error("This table or view is unavailable.")

  const tableName = quoteSqlIdentifier(table.name)
  const info = db.exec(`PRAGMA main.table_xinfo(${tableName})`)[0]?.values ?? []
  const columns = info
    .filter((row) => row[6] !== 1)
    .map(([, name, type, notNull, defaultValue, primaryKey]) => ({
      name: String(name),
      type: String(type),
      notNull: Boolean(notNull),
      defaultValue: defaultValue === null ? null : String(defaultValue),
      primaryKey: Number(primaryKey),
    }))
  if (columns.length > 256) throw new Error("Preview supports up to 256 columns per table.")
  const columnNames = columns.map(({ name }) => name)
  const { where, params: filterParams } = buildTableRowsFilter(columnNames, request.search)
  const total =
    (!where ? table.rowCount : null) ??
    Number(db.exec(`SELECT COUNT(*) FROM main.${tableName} AS src${where}`, filterParams)[0].values[0][0])
  const { sql, params } = buildTableRowsQuery({
    ...request,
    columns: columnNames,
    limit: SQLITE_PAGE_SIZE,
    offset: request.page * SQLITE_PAGE_SIZE,
  })
  const rows = db.exec(sql, params)[0]?.values ?? []

  return {
    columns,
    rows: rows.map((row) =>
      row.map((value) => (value instanceof Uint8Array ? { blob: decoder.decode(value) } : value))
    ),
    total,
  }
}

async function handleMessage(
  worker: { postMessage: (message: SqliteWorkerResponse) => void },
  request: SqliteWorkerRequest
) {
  const { id, type } = request
  try {
    switch (type) {
      case "open": {
        closeDatabase()
        const bytes = new Uint8Array(request.bytes)
        if (decoder.decode(bytes.subarray(0, 16)) !== "SQLite format 3\0") {
          throw new Error("This file does not have a SQLite database header.")
        }
        const SQL = await (sqlite ??= initSqlJs({ locateFile: () => "/wasm/sql-wasm.wasm" }))
        database = new SQL.Database(bytes)
        database.run("PRAGMA query_only=ON; PRAGMA trusted_schema=OFF;")
        tables = listTables(database)
        worker.postMessage({ id, type: "opened", tables })
        break
      }
      case "query":
        if (!database) throw new Error("The database is not open.")
        worker.postMessage({ id, type: "rows", result: queryTable(database, request) })
        break
      case "close":
        closeDatabase()
        worker.postMessage({ id, type: "closed" })
        break
    }
  } catch (error) {
    if (type === "open") closeDatabase()
    worker.postMessage({
      id,
      type: "error",
      message: error instanceof Error ? error.message : "Unable to read this SQLite database.",
    })
  }
}

if (typeof self !== "undefined") {
  const worker = self as unknown as {
    onmessage: (event: MessageEvent<SqliteWorkerRequest>) => void
    postMessage: (message: SqliteWorkerResponse) => void
  }
  worker.onmessage = ({ data }) => {
    pending = pending.then(() => handleMessage(worker, data))
  }
}
