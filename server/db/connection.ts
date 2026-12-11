import fs from "node:fs"
import path from "node:path"
import { DatabaseSync, type SQLInputValue, type StatementSync } from "node:sqlite"
import { initializeDatabase } from "./schema"

export type SqlParam = SQLInputValue
export type ColSpec<V = unknown> = string | [col: string, transform: (val: V) => SqlParam]

const DATA_DIR = process.env.INFLO_DATA_DIR
  ? path.resolve(process.env.INFLO_DATA_DIR)
  : path.join(process.cwd(), "data")
const DB_PATH = path.join(DATA_DIR, "inflo.db")

const PROVIDER_ALIASES: Record<string, string> = {
  "google gemini": "gemini",
  google: "gemini",
  "hugging face": "huggingface",
  "nvidia nim": "nvidia",
  nim: "nvidia",
}

export const getDataDir = (): string => DATA_DIR
export const nowIso = (): string => new Date().toISOString()
export const toInt = (v: unknown): number => (v ? 1 : 0)
export const toJson = (v: unknown): string => JSON.stringify(v)
export const toOptJson = (v: unknown): string | null => (v ? JSON.stringify(v) : null)

export function getDefaultWorkspaceFallback(): string {
  return process.env.INFLO_DEFAULT_WORKSPACE
    ? path.resolve(process.env.INFLO_DEFAULT_WORKSPACE)
    : process.cwd()
}

export function safeJsonParse<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback
  try {
    return JSON.parse(raw) as T
  } catch {
    return fallback
  }
}

export function normalizeProviderId(raw: string): string {
  const lower = raw.trim().toLowerCase()
  return PROVIDER_ALIASES[lower] ?? lower
}

const stmtCache = new WeakMap<DatabaseSync, Map<string, StatementSync>>()

export function stmt(db: DatabaseSync, sql: string): StatementSync {
  let cache = stmtCache.get(db)
  if (!cache) {
    cache = new Map()
    stmtCache.set(db, cache)
  }
  let prepared = cache.get(sql)
  if (!prepared) {
    prepared = db.prepare(sql)
    cache.set(sql, prepared)
  }
  return prepared
}

const txDepth = new WeakMap<DatabaseSync, number>()

export function runInTransaction<T>(db: DatabaseSync, fn: () => T): T {
  const depth = txDepth.get(db) ?? 0
  db.exec(depth === 0 ? "BEGIN IMMEDIATE;" : `SAVEPOINT sp_${depth};`)
  txDepth.set(db, depth + 1)
  try {
    const result = fn()
    db.exec(depth === 0 ? "COMMIT;" : `RELEASE SAVEPOINT sp_${depth};`)
    return result
  } catch (err) {
    try {
      db.exec(depth === 0 ? "ROLLBACK;" : `ROLLBACK TO SAVEPOINT sp_${depth}; RELEASE SAVEPOINT sp_${depth};`)
    } catch {}
    throw err
  } finally {
    if (depth === 0) txDepth.delete(db)
    else txDepth.set(db, depth)
  }
}

export function dynamicUpdate<P extends object, R = Record<string, unknown>>(
  db: DatabaseSync,
  table: string,
  idCol: string,
  idVal: SqlParam,
  patch: P,
  colMap: { [K in keyof P]?: ColSpec<P[K]> },
  opts?: { touchUpdatedAt?: boolean; returning?: string }
): R | undefined {
  const sets: string[] = []
  const params: SqlParam[] = []
  for (const key of Object.keys(colMap) as Array<keyof P>) {
    const val = patch[key]
    if (val === undefined) continue
    const spec = colMap[key]!
    if (typeof spec === "string") {
      sets.push(`${spec} = ?`)
      params.push(val as SqlParam)
    } else {
      sets.push(`${spec[0]} = ?`)
      params.push(spec[1](val))
    }
  }
  if (opts?.touchUpdatedAt) {
    sets.push("updated_at = ?")
    params.push(nowIso())
  }
  const ret = opts?.returning
  if (sets.length === 0) {
    return ret
      ? (stmt(db, `SELECT ${ret} FROM ${table} WHERE ${idCol} = ?`).get(idVal) as R | undefined)
      : undefined
  }
  params.push(idVal)
  const sql = `UPDATE ${table} SET ${sets.join(", ")} WHERE ${idCol} = ?${ret ? ` RETURNING ${ret}` : ""}`
  if (ret) return db.prepare(sql).get(...params) as R | undefined
  db.prepare(sql).run(...params)
  return undefined
}

const globalForDb = globalThis as unknown as { __infloDb?: DatabaseSync }

export function getDb(): DatabaseSync {
  if (globalForDb.__infloDb) return globalForDb.__infloDb
  fs.mkdirSync(DATA_DIR, { recursive: true })
  const db = new DatabaseSync(DB_PATH)
  try {
    db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA foreign_keys = ON;
      PRAGMA synchronous = NORMAL;
      PRAGMA busy_timeout = 5000;
      PRAGMA temp_store = MEMORY;
      PRAGMA cache_size = -16000;
    `)
    initializeDatabase(db)
    return (globalForDb.__infloDb = db)
  } catch (error) {
    db.close()
    throw error
  }
}
