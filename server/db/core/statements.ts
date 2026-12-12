import { DatabaseSync, type SQLInputValue, type StatementSync } from "node:sqlite"
import { nowIso } from "@/server/db/core/serialization"

export type SqlParam = SQLInputValue
export type ColSpec<V = unknown> = string | [col: string, transform: (val: V) => SqlParam]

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
