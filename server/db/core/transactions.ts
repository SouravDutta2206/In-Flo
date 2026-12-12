import { DatabaseSync } from "node:sqlite"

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
