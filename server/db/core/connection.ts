import fs from "node:fs"
import { DatabaseSync } from "node:sqlite"
import { initializeDatabase } from "@/server/db/schema/initialize"
import { DATA_DIR, DB_PATH } from "@/server/db/core/database-paths"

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
